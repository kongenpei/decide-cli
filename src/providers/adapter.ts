import { GeminiAdapter } from "./gemini.ts";
import { JevAdapter } from "./jev.ts";
import {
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
const geminiAdapter = new GeminiAdapter();

export function getProviderAdapter(provider: ProviderId): ProviderAdapter {
  switch (provider) {
    case "jev":
      return jevAdapter;
    case "gemini":
      return geminiAdapter;
    default:
      return assertNever(provider, "Unknown provider");
  }
}
