import { WireAnswerSchemas } from "../schemas.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  isNormalizedCoord,
  isPlainRecord,
  isProbability,
  type DecisionResult,
  type DecisionSpec,
  type NormalizedBox,
  type ResolvedConfig,
} from "../types.ts";
import type { PreparedHttpRequest } from "./adapter.ts";

export function buildInlineNoulInstructions(args: {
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

export function mergeHeadersCaseInsensitive(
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

export function buildAuthHeaders(config: ResolvedConfig): Readonly<Record<string, string>> {
  if (config.apiKey === undefined) {
    return {};
  }
  switch (config.authHeader) {
    case "x-goog-api-key":
      return { "x-goog-api-key": config.apiKey };
    case "bearer":
      return { Authorization: `Bearer ${config.apiKey}` };
    default:
      return assertNever(config.authHeader, "Unhandled authHeader style");
  }
}

export function assertNoForbiddenExtraBody(config: ResolvedConfig): void {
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

export async function postDecisionJson(args: {
  readonly prepared: PreparedHttpRequest;
  readonly config: ResolvedConfig;
}): Promise<{ readonly rawJson: unknown; readonly clientLatencyMs: number }> {
  const { prepared, config } = args;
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

    let upstreamCode: string | undefined;
    if (isPlainRecord(parsedErrBody)) {
      if (typeof parsedErrBody["code"] === "string") {
        upstreamCode = parsedErrBody["code"];
      } else if (isPlainRecord(parsedErrBody["error"])) {
        const errObj = parsedErrBody["error"];
        if (typeof errObj["code"] === "string") {
          upstreamCode = errObj["code"];
        } else if (typeof errObj["status"] === "string") {
          upstreamCode = errObj["status"];
        }
      }
    }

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
          : response.status === 422 || response.status === 400
            ? {
                hint: `Request rejected (HTTP ${response.status}). Check input format, model name, or limits.`,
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

  return { rawJson, clientLatencyMs };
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

export function normalizeAnswers(args: {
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
