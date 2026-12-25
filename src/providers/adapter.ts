import { JevAdapter } from "./jev.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  type CanonicalRequest,
  type ProviderCallResult,
  type ProviderId,
  type ResolvedConfig,
} from "../types.ts";

export interface PreparedHttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  prepareRequest(request: CanonicalRequest, config: ResolvedConfig): PreparedHttpRequest;
  execute(request: CanonicalRequest, config: ResolvedConfig): Promise<ProviderCallResult>;
}

const jevAdapter = new JevAdapter();

const geminiPlaceholderAdapter: ProviderAdapter = {
  id: "gemini",
  prepareRequest(): PreparedHttpRequest {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        code: "PROVIDER_NOT_IMPLEMENTED",
        provider: "gemini",
        detail: "Provider 'gemini' adapter is reserved for Phase 2 and not implemented yet.",
        supported: ["jev"],
        hint: "Use '--provider jev' or a jev-backed profile (-P) in Phase 1.",
      },
    });
  },
  execute(): Promise<ProviderCallResult> {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        code: "PROVIDER_NOT_IMPLEMENTED",
        provider: "gemini",
        detail: "Provider 'gemini' adapter is reserved for Phase 2 and not implemented yet.",
        supported: ["jev"],
        hint: "Use '--provider jev' or a jev-backed profile (-P) in Phase 1.",
      },
    });
  },
};

export function getProviderAdapter(provider: ProviderId): ProviderAdapter {
  switch (provider) {
    case "jev":
      return jevAdapter;
    case "gemini":
      return geminiPlaceholderAdapter;
    default:
      return assertNever(provider, "Unknown provider");
  }
}
