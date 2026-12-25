import { resolveRequestUrl } from "../config.ts";
import { JevWireResponseSchema } from "../schemas.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  isPlainRecord,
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

function ensureSpecificBacktickRef(prompt: string, refKey: string): string {
  if (prompt.includes(`\`${refKey}\``)) {
    return prompt;
  }
  return `${prompt} in \`${refKey}\``;
}

function chooseUnusedAssetStateKey(state: Record<string, unknown>): string {
  if (!("photo" in state)) return "photo";
  let suffix = 1;
  while (`_asset_photo_${suffix}` in state) {
    suffix += 1;
  }
  return `_asset_photo_${suffix}`;
}

function encodeStateParts(state: StateInput, files: readonly MediaFile[]): readonly unknown[] {
  const parts: unknown[] = [];
  if (state.kind === "text") {
    if (state.value.trim().length > 0) {
      parts.push({ type: "text", text: state.value });
    }
  } else {
    parts.push({ type: "text", text: JSON.stringify(state.value) });
  }
  for (const file of files) {
    parts.push({
      type: "image",
      mime_type: file.mimeType,
      data: file.rawBase64,
    });
  }
  return parts;
}

function buildQuestionsPayload(args: {
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly config: ResolvedConfig;
  readonly boxRefKey?: string;
}): Readonly<Record<string, unknown>> {
  const questions: Record<string, unknown> = {};
  const { noul_criteria } = args.config.compat;

  for (const [id, spec] of Object.entries(args.decisions)) {
    switch (spec.type) {
      case "yesno": {
        const hasCriteria = spec.yes !== undefined || spec.no !== undefined;
        if (!hasCriteria) {
          questions[id] = {
            type: "noul",
            instructions: spec.prompt,
          };
          break;
        }
        switch (noul_criteria) {
          case "inline_instructions": {
            questions[id] = {
              type: "noul",
              instructions: buildInlineNoulInstructions({
                prompt: spec.prompt,
                ...(spec.yes !== undefined ? { yes: spec.yes } : {}),
                ...(spec.no !== undefined ? { no: spec.no } : {}),
              }),
            };
            break;
          }
          case "criteria_object": {
            const criteria: Record<string, string> = {};
            if (spec.yes !== undefined) criteria["true"] = spec.yes;
            if (spec.no !== undefined) criteria["false"] = spec.no;
            questions[id] = {
              type: "noul",
              instructions: spec.prompt,
              criteria,
            };
            break;
          }
          default:
            assertNever(noul_criteria, "Unhandled noul_criteria mode");
        }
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
        const instructions =
          args.boxRefKey !== undefined
            ? ensureSpecificBacktickRef(spec.prompt, args.boxRefKey)
            : spec.prompt;
        questions[id] = {
          type: "box",
          instructions,
        };
        break;
      }
      default:
        assertNever(spec, "Unhandled decision spec type in JevAdapter");
    }
  }
  return questions;
}

export class JevAdapter implements ProviderAdapter {
  readonly id = "jev" as const;

  prepareRequest(request: CanonicalRequest, config: ResolvedConfig): PreparedHttpRequest {
    assertNoForbiddenExtraBody(config);

    const url = resolveRequestUrl(config);
    const hasBox = Object.values(request.decisions).some((d) => d.type === "box");
    const hasFiles = request.files.length > 0;
    const { compat } = config;

    // Layer precedence (lowest -> highest): Content-Type < compat.image_headers < auth < user headers
    const headers = mergeHeadersCaseInsensitive(
      { "Content-Type": "application/json" },
      hasFiles || hasBox ? compat.image_headers : {},
      buildAuthHeaders(config),
      config.headers,
    );

    let statePayload: unknown = request.state.value;
    let imagesPayload: readonly string[] | undefined;
    let assetsPayload: Readonly<Record<string, unknown>> | undefined;
    let boxRefKey: string | undefined;

    if (hasFiles) {
      if (hasBox) {
        switch (compat.box_encoding) {
          case "assets_ref": {
            const primary = request.files[0];
            if (primary) {
              const format = primary.imageFormat ?? "jpeg";
              assetsPayload = {
                asset_0: {
                  type: "image",
                  format,
                  data_base64: primary.rawBase64,
                },
              };
              if (request.state.kind === "json") {
                if (isPlainRecord(request.state.value)) {
                  boxRefKey = chooseUnusedAssetStateKey(request.state.value);
                  statePayload = { ...request.state.value, [boxRefKey]: "asset_0" };
                } else {
                  boxRefKey = "photo";
                  statePayload = { input: request.state.value, photo: "asset_0" };
                }
              } else if (request.state.value.trim().length > 0) {
                boxRefKey = "photo";
                statePayload = { text: request.state.value, photo: "asset_0" };
              } else {
                boxRefKey = "photo";
                statePayload = { photo: "asset_0" };
              }
            }
            break;
          }
          case "state_parts": {
            statePayload = encodeStateParts(request.state, request.files);
            break;
          }
          default:
            assertNever(compat.box_encoding, "Unhandled box_encoding");
        }
      } else {
        switch (compat.image_encoding) {
          case "data_url_array": {
            imagesPayload = request.files.map(
              (file) => `data:${file.mimeType};base64,${file.rawBase64}`,
            );
            break;
          }
          case "state_parts": {
            statePayload = encodeStateParts(request.state, request.files);
            break;
          }
          default:
            assertNever(compat.image_encoding, "Unhandled image_encoding");
        }
      }
    }

    const questions = buildQuestionsPayload({
      decisions: request.decisions,
      config,
      ...(boxRefKey !== undefined ? { boxRefKey } : {}),
    });

    const body: Record<string, unknown> = {
      ...config.extraBody,
      model: config.model,
      state: statePayload,
      questions,
      ...(imagesPayload !== undefined ? { images: imagesPayload } : {}),
      ...(assetsPayload !== undefined ? { assets: assetsPayload } : {}),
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

    const wireParsed = JevWireResponseSchema.safeParse(rawJson);
    if (!wireParsed.success) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "INVALID_PROVIDER_RESPONSE",
          detail: `Unexpected response shape: ${wireParsed.error.issues[0]?.message ?? "schema error"}`,
        },
      });
    }

    const answers = normalizeAnswers({
      decisions: request.decisions,
      rawAnswers: wireParsed.data.answers,
      config,
    });

    const inputTokens =
      wireParsed.data.usage?.input_tokens ?? wireParsed.data.usage?.prompt_tokens ?? 0;
    const outputTokens =
      wireParsed.data.usage?.output_tokens ?? wireParsed.data.usage?.completion_tokens ?? 0;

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
