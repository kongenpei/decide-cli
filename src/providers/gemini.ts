import { resolveRequestUrl } from "../config.ts";
import { GeminiWireResponseSchema } from "../schemas.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  type CanonicalRequest,
  type DecisionSpec,
  type MediaFile,
  type ProviderCallResult,
  type ResolvedConfig,
  type StateInput,
} from "../types.ts";
import type { PreparedHttpRequest, ProviderAdapter } from "./adapter.ts";
import {
  assertNoForbiddenExtraBody,
  buildAuthHeaders,
  buildInlineNoulInstructions,
  mergeHeadersCaseInsensitive,
  normalizeAnswers,
  postDecisionJson,
} from "./shared.ts";

type GeminiContentPartType = "image" | "document" | "audio" | "video";

function resolveGeminiPartType(
  file: MediaFile,
  config: ResolvedConfig,
): GeminiContentPartType {
  if (file.mimeType.startsWith("image/")) return "image";
  if (file.mimeType === "application/pdf") return "document";
  if (file.mimeType.startsWith("audio/")) return "audio";
  if (file.mimeType.startsWith("video/")) return "video";
  throw new CliError({
    exitCode: EXIT_CODE.PROVIDER_ERROR,
    payload: {
      provider: config.provider,
      ...(config.profile !== undefined ? { profile: config.profile } : {}),
      code: "UNSUPPORTED_MODALITY",
      detail: `Unsupported media MIME type for Gemini Decisions API: '${file.mimeType}' (${file.path}).`,
      hint: "Attach an image (png/jpeg/webp), PDF, audio, or video file.",
    },
  });
}

function encodeGeminiInput(
  state: StateInput,
  files: readonly MediaFile[],
  config: ResolvedConfig,
): string | readonly Record<string, unknown>[] {
  const textValue = state.kind === "text" ? state.value : JSON.stringify(state.value);
  if (files.length === 0) {
    return textValue;
  }

  const parts: Record<string, unknown>[] = [];
  if (textValue.trim().length > 0) {
    parts.push({ type: "text", text: textValue });
  }
  for (const file of files) {
    parts.push({
      type: resolveGeminiPartType(file, config),
      data: file.rawBase64,
      mime_type: file.mimeType,
    });
  }
  return parts;
}

function buildGeminiQuestionsPayload(
  decisions: Readonly<Record<string, DecisionSpec>>,
  config: ResolvedConfig,
): Readonly<Record<string, unknown>> {
  const questions: Record<string, unknown> = {};

  for (const [id, spec] of Object.entries(decisions)) {
    switch (spec.type) {
      case "yesno": {
        const hasCriteria = spec.yes !== undefined || spec.no !== undefined;
        // Gemini Decisions v1beta noul rejects unknown keys under `criteria`,
        // so optional --yes/--no boundary hints are inlined into `instructions`.
        const instructions = hasCriteria
          ? buildInlineNoulInstructions({
              prompt: spec.prompt,
              ...(spec.yes !== undefined ? { yes: spec.yes } : {}),
              ...(spec.no !== undefined ? { no: spec.no } : {}),
            })
          : spec.prompt;
        questions[id] = {
          type: "noul",
          instructions,
        };
        break;
      }
      case "choice": {
        questions[id] = {
          type: "choice",
          instructions: spec.prompt,
          criteria: spec.options,
        };
        break;
      }
      case "score": {
        questions[id] = {
          type: "score",
          instructions: spec.prompt,
          criteria: [...spec.levels],
        };
        break;
      }
      case "box": {
        throw new CliError({
          exitCode: EXIT_CODE.PROVIDER_ERROR,
          payload: {
            provider: config.provider,
            ...(config.profile !== undefined ? { profile: config.profile } : {}),
            code: "UNSUPPORTED_PRIMITIVE",
            detail: `Provider 'gemini' does not support the 'box' primitive (decision '${id}').`,
            supported: ["noul", "choice", "score"],
            hint: "Switch to a provider/profile with 'box' support (e.g. --provider jev).",
          },
        });
      }
      default:
        assertNever(spec, "Unhandled decision spec type in GeminiAdapter");
    }
  }

  return questions;
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = "gemini" as const;

  prepareRequest(request: CanonicalRequest, config: ResolvedConfig): PreparedHttpRequest {
    assertNoForbiddenExtraBody(config);

    const url = resolveRequestUrl(config);
    const headers = mergeHeadersCaseInsensitive(
      { "Content-Type": "application/json" },
      buildAuthHeaders(config),
      config.headers,
    );

    const input = encodeGeminiInput(request.state, request.files, config);
    const questions = buildGeminiQuestionsPayload(request.decisions, config);

    const body: Record<string, unknown> = {
      ...config.extraBody,
      model: config.model,
      input,
      questions,
    };

    return { url, headers, body };
  }

  async execute(request: CanonicalRequest, config: ResolvedConfig): Promise<ProviderCallResult> {
    const errorBase = {
      provider: config.provider,
      ...(config.profile !== undefined ? { profile: config.profile } : {}),
    };

    const prepared = this.prepareRequest(request, config);
    const { rawJson, clientLatencyMs } = await postDecisionJson({ prepared, config });

    const wireParsed = GeminiWireResponseSchema.safeParse(rawJson);
    if (!wireParsed.success) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "INVALID_PROVIDER_RESPONSE",
          detail: `Unexpected Gemini Decisions response shape: ${wireParsed.error.issues[0]?.message ?? "schema error"}`,
        },
      });
    }

    const answers = normalizeAnswers({
      decisions: request.decisions,
      rawAnswers: wireParsed.data.answers,
      config,
    });

    const usage = wireParsed.data.usage;
    const inputTokens = usage?.total_input_tokens ?? usage?.input_tokens ?? 0;
    const outputTokens = usage?.total_output_tokens ?? usage?.output_tokens ?? 0;

    return {
      answers,
      meta: {
        provider: config.provider,
        ...(config.profile !== undefined ? { profile: config.profile } : {}),
        model: wireParsed.data.model ?? config.model,
        latency_ms: wireParsed.data.latency_ms ?? Math.round(clientLatencyMs),
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
        },
      },
      raw: rawJson,
    };
  }
}
