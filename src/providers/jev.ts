import { resolveRequestUrl } from "../config.ts";
import { JevWireResponseSchema, WireAnswerSchemas } from "../schemas.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  isNormalizedCoord,
  isPlainRecord,
  isProbability,
  type CanonicalRequest,
  type DecisionResult,
  type DecisionSpec,
  type MediaFile,
  type NormalizedBox,
  type ProviderCallResult,
  type ResolvedConfig,
  type StateInput,
} from "../types.ts";
import type { PreparedHttpRequest, ProviderAdapter } from "./adapter.ts";

function buildInlineNoulInstructions(args: {
  readonly prompt: string;
  readonly yes?: string;
  readonly no?: string;
}): string {
  const lines: string[] = [args.prompt];
  if (args.yes !== undefined) {
    lines.push(`- Yes: ${args.yes}`);
  }
  if (args.no !== undefined) {
    lines.push(`- No: ${args.no}`);
  }
  return lines.join("\n");
}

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

function mergeHeadersCaseInsensitive(
  ...layers: ReadonlyArray<Readonly<Record<string, string>>>
): Readonly<Record<string, string>> {
  const map = new Map<string, { readonly name: string; readonly value: string }>();
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) {
      map.set(name.toLowerCase(), { name, value });
    }
  }
  const out: Record<string, string> = {};
  for (const { name, value } of map.values()) {
    out[name] = value;
  }
  return out;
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

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return asNum;
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    const delta = Math.ceil((asDate - Date.now()) / 1000);
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

function normalizeBoxCoords(
  raw: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly confidence?: number | null | undefined;
  },
  errorBase: Pick<ResolvedConfig, "provider" | "profile">,
): NormalizedBox {
  if (
    !isNormalizedCoord(raw.left) ||
    !isNormalizedCoord(raw.top) ||
    !isNormalizedCoord(raw.right) ||
    !isNormalizedCoord(raw.bottom)
  ) {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        provider: errorBase.provider,
        ...(errorBase.profile !== undefined ? { profile: errorBase.profile } : {}),
        code: "INVALID_PROVIDER_RESPONSE",
        detail: "Upstream box coordinates out of normalized [0, 1] range.",
      },
    });
  }
  return {
    x_min: raw.left,
    y_min: raw.top,
    x_max: raw.right,
    y_max: raw.bottom,
    ...(typeof raw.confidence === "number" ? { confidence: raw.confidence } : {}),
  };
}

function normalizeAnswers(args: {
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly rawAnswers: Readonly<Record<string, unknown>>;
  readonly config: ResolvedConfig;
}): Readonly<Record<string, DecisionResult>> {
  const result: Record<string, DecisionResult> = {};
  const errorBase = {
    provider: args.config.provider,
    ...(args.config.profile !== undefined ? { profile: args.config.profile } : {}),
  };

  for (const [id, spec] of Object.entries(args.decisions)) {
    const rawItem = args.rawAnswers[id];
    if (rawItem === undefined) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "MISSING_ANSWER",
          detail: `Upstream response did not include answer for decision '${id}'.`,
        },
      });
    }

    switch (spec.type) {
      case "yesno": {
        const parsed = WireAnswerSchemas.noul.safeParse(rawItem);
        if (!parsed.success || !isProbability(parsed.data.noul)) {
          throw new CliError({
            exitCode: EXIT_CODE.PROVIDER_ERROR,
            payload: {
              ...errorBase,
              code: "INVALID_PROVIDER_RESPONSE",
              detail: `Malformed noul answer for '${id}': ${parsed.success ? "out of [0,1] range" : (parsed.error.issues[0]?.message ?? "schema mismatch")}`,
            },
          });
        }
        result[id] = {
          type: "noul",
          probability: parsed.data.noul,
          ...(typeof parsed.data.confidence === "number"
            ? { confidence: parsed.data.confidence }
            : {}),
        };
        break;
      }
      case "choice": {
        const parsed = WireAnswerSchemas.choice.safeParse(rawItem);
        if (!parsed.success) {
          throw new CliError({
            exitCode: EXIT_CODE.PROVIDER_ERROR,
            payload: {
              ...errorBase,
              code: "INVALID_PROVIDER_RESPONSE",
              detail: `Malformed choice answer for '${id}': ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            },
          });
        }
        result[id] = {
          type: "choice",
          winner: parsed.data.choice,
          distribution: parsed.data.probabilities,
          confidence: parsed.data.confidence,
        };
        break;
      }
      case "score": {
        const parsed = WireAnswerSchemas.score.safeParse(rawItem);
        if (!parsed.success) {
          throw new CliError({
            exitCode: EXIT_CODE.PROVIDER_ERROR,
            payload: {
              ...errorBase,
              code: "INVALID_PROVIDER_RESPONSE",
              detail: `Malformed score answer for '${id}': ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            },
          });
        }
        const legend: Record<string, string> = {};
        if (parsed.data.legend) {
          for (const [k, v] of Object.entries(parsed.data.legend)) {
            legend[k] = v;
          }
        } else {
          for (let i = 0; i < spec.levels.length; i += 1) {
            const label = spec.levels[i];
            if (label !== undefined) {
              legend[String(i)] = label;
            }
          }
        }
        result[id] = {
          type: "score",
          score: parsed.data.score,
          max: spec.levels.length - 1,
          distribution: parsed.data.probabilities,
          legend,
          confidence: parsed.data.confidence,
        };
        break;
      }
      case "box": {
        const parsed = WireAnswerSchemas.box.safeParse(rawItem);
        if (!parsed.success) {
          throw new CliError({
            exitCode: EXIT_CODE.PROVIDER_ERROR,
            payload: {
              ...errorBase,
              code: "INVALID_PROVIDER_RESPONSE",
              detail: `Malformed box answer for '${id}': ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            },
          });
        }
        const boxes: NormalizedBox[] = [];
        if (parsed.data.boxes != null) {
          for (const b of parsed.data.boxes) {
            boxes.push(normalizeBoxCoords(b, errorBase));
          }
        } else if (parsed.data.box != null) {
          boxes.push(
            normalizeBoxCoords(
              {
                ...parsed.data.box,
                confidence: parsed.data.box.confidence ?? parsed.data.confidence,
              },
              errorBase,
            ),
          );
        }
        result[id] = {
          type: "box",
          boxes,
        };
        break;
      }
      default:
        assertNever(spec, "Unhandled decision spec type in response normalizer");
    }
  }

  return result;
}

export class JevAdapter implements ProviderAdapter {
  readonly id = "jev" as const;

  prepareRequest(request: CanonicalRequest, config: ResolvedConfig): PreparedHttpRequest {
    if ("max_tokens" in config.extraBody) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "INVALID_EXTRA_BODY",
          detail: "'max_tokens' is not supported by System One APIs and must not be set.",
          hint: "Remove 'max_tokens' from --extra-body or profile.extra_body.",
        },
      });
    }

    const url = resolveRequestUrl(config);
    const hasBox = Object.values(request.decisions).some((d) => d.type === "box");
    const hasFiles = request.files.length > 0;
    const { compat } = config;

    const authHeaders: Record<string, string> = {};
    if (config.apiKey !== undefined) {
      switch (config.authHeader) {
        case "x-goog-api-key":
          authHeaders["x-goog-api-key"] = config.apiKey;
          break;
        case "bearer":
          authHeaders["Authorization"] = `Bearer ${config.apiKey}`;
          break;
        default:
          assertNever(config.authHeader, "Unhandled authHeader style");
      }
    }

    // Layer precedence (lowest -> highest): Content-Type < compat.image_headers < auth < user headers
    const headers = mergeHeadersCaseInsensitive(
      { "Content-Type": "application/json" },
      hasFiles || hasBox ? compat.image_headers : {},
      authHeaders,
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

    if (config.apiKey === undefined) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "MISSING_API_KEY",
          detail: `API key not found (checked ${config.apiKeySource}).`,
          hint: `Export ${config.apiKeySource.replace(/^env:/, "")}, pass --api-key-env <VAR>, or configure a profile in ~/.config/decide-cli/config.yaml.`,
        },
      });
    }

    const prepared = this.prepareRequest(request, config);
    const startedAt = performance.now();

    let response: Response;
    let rawText: string;
    try {
      response = await fetch(prepared.url, {
        method: "POST",
        headers: prepared.headers,
        body: JSON.stringify(prepared.body),
        signal: AbortSignal.timeout(config.timeoutSec * 1000),
      });
      rawText = await response.text();
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
          detail: isTimeout
            ? `Request to ${prepared.url} timed out after ${config.timeoutSec}s.`
            : `Failed to reach ${prepared.url}: ${message}`,
          hint: isTimeout
            ? "Increase --timeout or reduce input/batch size."
            : "Check network connectivity or --base-url.",
        },
      });
    }

    const clientLatencyMs = performance.now() - startedAt;

    if (!response.ok) {
      let parsedErrBody: unknown;
      try {
        parsedErrBody = JSON.parse(rawText);
      } catch {
        parsedErrBody = undefined;
      }
      const upstreamCode =
        isPlainRecord(parsedErrBody) && typeof parsedErrBody["code"] === "string"
          ? parsedErrBody["code"]
          : isPlainRecord(parsedErrBody) &&
              isPlainRecord(parsedErrBody["error"]) &&
              typeof parsedErrBody["error"]["code"] === "string"
            ? parsedErrBody["error"]["code"]
            : undefined;

      const retryAfter =
        response.status === 429
          ? parseRetryAfterSeconds(response.headers.get("retry-after"))
          : undefined;

      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code:
            response.status === 429
              ? "RATE_LIMITED"
              : upstreamCode ?? `HTTP_${response.status}`,
          detail: `Upstream HTTP ${response.status}: ${rawText.slice(0, 500)}`,
          ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}),
          ...(response.status === 429
            ? {
                hint:
                  retryAfter !== undefined
                    ? `Rate limited. Retry after ${retryAfter}s.`
                    : "Rate limited. Slow down or lower --concurrency.",
              }
            : response.status === 422
              ? {
                  hint: "Request rejected (HTTP 422). Shorten input, reduce questions, or check image limits.",
                }
              : {}),
        },
      });
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "INVALID_JSON_RESPONSE",
          detail: `Upstream returned non-JSON response: ${rawText.slice(0, 300)}`,
        },
      });
    }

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
