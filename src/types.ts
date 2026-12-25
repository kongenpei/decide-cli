export const EXIT_CODE = {
  OK: 0,
  GATE_FAIL: 1,
  USAGE_ERROR: 2,
  GATE_UNCERTAIN: 3,
  PROVIDER_ERROR: 4,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export type ProviderId = "jev" | "gemini";
export type AuthHeaderStyle = "auto" | "bearer" | "x-goog-api-key";
export type ImageEncoding = "state_parts" | "data_url_array";
export type BoxEncoding = "state_parts" | "assets_ref";
export type NoulCriteriaMode = "criteria_object" | "inline_instructions";
export type PrimitiveType = "noul" | "choice" | "score" | "box";
export type SpecDecisionType = "yesno" | "choice" | "score" | "box";

export type ApiKey = string & { readonly __brand: "ApiKey" };
export type EnvVarName = string & { readonly __brand: "EnvVarName" };
export type ProfileName = string & { readonly __brand: "ProfileName" };
export type Probability = number & { readonly __brand: "Probability" };
export type NormalizedCoord = number & { readonly __brand: "NormalizedCoord" };

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isEnvVarName(value: string): value is EnvVarName {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

export function isProfileName(value: string): value is ProfileName {
  return value.trim().length > 0;
}

export function isNonEmptyApiKey(value: string): value is ApiKey {
  return value.trim().length > 0;
}

export function isProbability(value: number): value is Probability {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

export function isNormalizedCoord(value: number): value is NormalizedCoord {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

export type ScoreLevels = readonly [string, string, ...string[]];
export type ChoiceOptions = Readonly<Record<string, string>>;

export type ThresholdGateRule =
  | {
      readonly kind: "forward";
      readonly pass?: number;
      readonly fail?: number;
      readonly min_confidence?: number;
    }
  | {
      readonly kind: "reverse";
      readonly pass_below?: number;
      readonly fail_above?: number;
      readonly min_confidence?: number;
    };

export interface ChoiceGateRule {
  readonly allow?: readonly [string, ...string[]];
  readonly deny?: readonly [string, ...string[]];
  readonly min_confidence?: number;
}

export interface BoxGateRule {
  readonly min_boxes?: number;
  readonly min_confidence?: number;
}

export type DecisionSpec =
  | {
      readonly type: "yesno";
      readonly prompt: string;
      readonly yes?: string;
      readonly no?: string;
      readonly gate?: ThresholdGateRule;
    }
  | {
      readonly type: "choice";
      readonly prompt: string;
      readonly options: ChoiceOptions;
      readonly gate?: ChoiceGateRule;
    }
  | {
      readonly type: "score";
      readonly prompt: string;
      readonly levels: ScoreLevels;
      readonly gate?: ThresholdGateRule;
    }
  | {
      readonly type: "box";
      readonly prompt: string;
      readonly gate?: BoxGateRule;
    };

export interface SpecDocument {
  readonly version: number;
  readonly provider?: ProviderId;
  readonly profile?: ProfileName;
  readonly model?: string;
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
}

export type GateVerdict = "pass" | "fail" | "uncertain";

export interface GateOutcome {
  readonly verdict: GateVerdict;
  readonly reason?: string;
}

export interface NormalizedBox {
  readonly x_min: NormalizedCoord;
  readonly y_min: NormalizedCoord;
  readonly x_max: NormalizedCoord;
  readonly y_max: NormalizedCoord;
  readonly confidence?: number;
}

export type DecisionResult =
  | {
      readonly type: "noul";
      readonly probability: Probability;
      readonly confidence?: number;
      readonly gate?: GateOutcome;
    }
  | {
      readonly type: "choice";
      readonly winner: string;
      readonly distribution: Readonly<Record<string, number>>;
      readonly confidence: number;
      readonly gate?: GateOutcome;
    }
  | {
      readonly type: "score";
      readonly score: number;
      readonly max: number;
      readonly distribution: Readonly<Record<string, number>>;
      readonly legend: Readonly<Record<string, string>>;
      readonly confidence: number;
      readonly gate?: GateOutcome;
    }
  | {
      readonly type: "box";
      readonly boxes: readonly NormalizedBox[];
      readonly gate?: GateOutcome;
    };

export interface UsageInfo {
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export interface ExecutionMeta {
  readonly provider: ProviderId;
  readonly profile?: ProfileName;
  readonly model: string;
  readonly latency_ms: number;
  readonly usage: UsageInfo;
}

export interface JevCompat {
  readonly image_encoding: ImageEncoding;
  readonly box_encoding: BoxEncoding;
  readonly image_headers: Readonly<Record<string, string>>;
  readonly noul_criteria: NoulCriteriaMode;
}

export interface ProviderLimits {
  readonly max_questions?: number;
  readonly max_images?: number;
  readonly max_image_base64_mb?: number;
  readonly allowed_modalities?: readonly string[];
}

export interface ProviderCapabilities {
  readonly provider: ProviderId;
  readonly profile?: ProfileName;
  readonly primitives: readonly PrimitiveType[];
  readonly modalities: readonly string[];
  readonly supports_noul_confidence: boolean;
  readonly compat?: JevCompat;
  readonly limits: ProviderLimits;
}

export interface ResolvedConfig {
  readonly provider: ProviderId;
  readonly profile?: ProfileName;
  readonly baseUrl: string;
  readonly endpointPath: string;
  readonly explicitEndpoint?: string;
  readonly apiKey?: ApiKey;
  readonly apiKeySource: string;
  readonly authHeader: Exclude<AuthHeaderStyle, "auto">;
  readonly headers: Readonly<Record<string, string>>;
  readonly model: string;
  readonly extraBody: Readonly<Record<string, unknown>>;
  readonly compat: JevCompat;
  readonly limits: ProviderLimits;
  readonly timeoutSec: number;
}

export type ImageFormat = "png" | "jpeg" | "webp";

export interface MediaFileMeta {
  readonly path: string;
  readonly mimeType: string;
  readonly imageFormat?: ImageFormat;
  readonly byteSize: number;
  readonly estimatedBase64Bytes: number;
}

export interface MediaFile extends MediaFileMeta {
  readonly rawBase64: string;
  readonly base64Bytes: number;
}

export type StateInput =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "json"; readonly value: unknown };

export interface CanonicalRequest {
  readonly state: StateInput;
  readonly files: readonly MediaFile[];
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
}

export interface ProviderCallResult {
  readonly answers: Readonly<Record<string, DecisionResult>>;
  readonly meta: ExecutionMeta;
  readonly raw: unknown;
}

export interface CliErrorPayload {
  readonly code: string;
  readonly detail: string;
  readonly provider?: ProviderId;
  readonly profile?: ProfileName;
  readonly supported?: readonly string[];
  readonly hint?: string;
  readonly retry_after?: number;
}

export class CliError extends Error {
  readonly exitCode: ExitCode;
  readonly payload: CliErrorPayload;

  constructor(args: { readonly exitCode: ExitCode; readonly payload: CliErrorPayload }) {
    super(args.payload.detail);
    this.name = "CliError";
    this.exitCode = args.exitCode;
    this.payload = args.payload;
  }
}

export function assertNever(value: never, context = "Unexpected variant"): never {
  throw new Error(`${context}: ${String(value)}`);
}
