import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { hasErrnoCode } from "./io.ts";
import {
  ConfigFileSchema,
  normalizeCompat,
  normalizeLimits,
  type ConfigFile,
  type ProfileConfig,
} from "./schemas.ts";
import {
  CliError,
  EXIT_CODE,
  isEnvVarName,
  isNonEmptyApiKey,
  isProfileName,
  type ApiKey,
  type AuthHeaderStyle,
  type EnvVarName,
  type ProfileName,
  type ProviderId,
  type ResolvedConfig,
} from "./types.ts";

export interface CliConfigOverrides {
  readonly provider?: ProviderId;
  readonly profile?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly endpoint?: string;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly authHeader?: AuthHeaderStyle;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
  readonly timeoutSec?: number;
  readonly specProvider?: ProviderId;
  readonly specProfile?: ProfileName;
  readonly specModel?: string;
}

const PROVIDER_DEFAULTS = {
  jev: {
    baseUrl: "https://api.typesafe.ai",
    endpointPath: "/v1/systemone",
    model: "jev-latest",
    apiKeyEnv: "JEV_API_KEY",
    baseUrlEnv: "JEV_BASE_URL",
    authHeader: "bearer" as const,
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com",
    endpointPath: "/v1beta/decisions",
    model: "gemini-decision-2",
    apiKeyEnv: "GEMINI_API_KEY",
    baseUrlEnv: "GEMINI_BASE_URL",
    authHeader: "x-goog-api-key" as const,
  },
} satisfies Record<
  ProviderId,
  {
    readonly baseUrl: string;
    readonly endpointPath: string;
    readonly model: string;
    readonly apiKeyEnv: string;
    readonly baseUrlEnv: string;
    readonly authHeader: "bearer" | "x-goog-api-key";
  }
>;

export function resolveConfigFilePath(env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env["DECIDE_CLI_CONFIG"];
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg && xdg.trim().length > 0) {
    return join(xdg.trim(), "decide-cli", "config.yaml");
  }
  const home = env["HOME"] ?? homedir();
  return join(home, ".config", "decide-cli", "config.yaml");
}

export async function loadConfigFile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ readonly path: string; readonly config: ConfigFile | undefined }> {
  const path = resolveConfigFilePath(env);
  let rawText: string;
  try {
    rawText = await readFile(path, "utf8");
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT")) {
      return { path, config: undefined };
    }
    throw err;
  }
  if (rawText.trim().length === 0) {
    return { path, config: {} };
  }
  let rawYaml: unknown;
  try {
    rawYaml = parseYaml(rawText);
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_CONFIG_YAML",
        detail: `Failed to parse config file ${path}: ${err instanceof Error ? err.message : String(err)}`,
        hint: "Run 'decide schema config' to check valid config.yaml structure.",
      },
    });
  }

  const parsed = ConfigFileSchema.safeParse(rawYaml ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const loc = first ? first.path.join(".") : "";
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_CONFIG_SCHEMA",
        detail: `Invalid config in ${path}${loc ? ` at '${loc}'` : ""}: ${first?.message ?? "schema error"}`,
        hint: "Run 'decide schema config' to inspect valid fields.",
      },
    });
  }

  return { path, config: parsed.data };
}

export function resolveRequestUrl(
  config: Pick<ResolvedConfig, "baseUrl" | "endpointPath" | "explicitEndpoint">,
): string {
  if (config.explicitEndpoint !== undefined) {
    return config.explicitEndpoint;
  }
  const trimmedBase = config.baseUrl.replace(/\/+$/, "");
  const trimmedPath = config.endpointPath.replace(/^\/+/, "");
  return `${trimmedBase}/${trimmedPath}`;
}

export function redactHeaders(
  headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "proxy-authorization" ||
      lower === "cookie" ||
      lower === "x-goog-api-key" ||
      lower.includes("api-key") ||
      lower.includes("api_key") ||
      lower.includes("token") ||
      lower.includes("secret")
    ) {
      result[key] =
        (lower === "authorization" || lower === "proxy-authorization") &&
        /^bearer\s+/i.test(value)
          ? "Bearer [REDACTED]"
          : "[REDACTED]";
    } else {
      result[key] = value;
    }
  }
  return result;
}

function parseProviderEnv(value: string | undefined): ProviderId | undefined {
  if (value === "jev" || value === "gemini") {
    return value;
  }
  if (value !== undefined && value.trim().length > 0) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_PROVIDER",
        detail: `Invalid DECIDE_PROVIDER='${value}'. Expected 'jev' or 'gemini'.`,
        hint: "Set DECIDE_PROVIDER to 'jev' or 'gemini', or select a named profile with -P.",
      },
    });
  }
  return undefined;
}

export function resolveConfig(args: {
  readonly overrides: CliConfigOverrides;
  readonly configFile: ConfigFile | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ResolvedConfig {
  const env = args.env ?? process.env;
  const { overrides, configFile } = args;

  // Precedence: CLI -P > DECIDE_PROFILE env > spec.profile > config.default_profile
  // Ignore blank DECIDE_PROFILE="" and avoid leaking a lower-precedence profile whose
  // provider conflicts with an explicitly requested provider.
  const rawEnvProfile = env["DECIDE_PROFILE"]?.trim();
  const envProfile = rawEnvProfile && rawEnvProfile.length > 0 ? rawEnvProfile : undefined;
  const envProvider = parseProviderEnv(env["DECIDE_PROVIDER"]);
  const lowerProfile = envProfile ?? overrides.specProfile ?? configFile?.default_profile;
  const lowerProfileProvider =
    lowerProfile !== undefined ? configFile?.profiles?.[lowerProfile]?.provider : undefined;

  let requestedProfile: string | undefined;
  if (overrides.profile !== undefined) {
    requestedProfile = overrides.profile;
  } else if (overrides.provider !== undefined) {
    // Explicit CLI -p without -P: only keep a lower-precedence profile if it matches the requested provider
    requestedProfile =
      lowerProfileProvider === overrides.provider ? lowerProfile : undefined;
  } else if (envProfile !== undefined || overrides.specProfile !== undefined) {
    requestedProfile = envProfile ?? overrides.specProfile;
  } else {
    const nonCliProvider = overrides.specProvider ?? envProvider;
    const defaultProfileName = configFile?.default_profile;
    const defaultProfileProvider =
      defaultProfileName !== undefined
        ? configFile?.profiles?.[defaultProfileName]?.provider
        : undefined;
    requestedProfile =
      nonCliProvider !== undefined && defaultProfileProvider !== nonCliProvider
        ? undefined
        : defaultProfileName;
  }

  let profileConfig: ProfileConfig | undefined;
  let activeProfileName: ProfileName | undefined;

  if (requestedProfile !== undefined) {
    const found = configFile?.profiles?.[requestedProfile];
    const wasExplicitlyRequested =
      overrides.profile !== undefined ||
      overrides.specProfile !== undefined ||
      envProfile !== undefined;

    if (!found) {
      if (wasExplicitlyRequested || configFile?.default_profile === requestedProfile) {
        const available = Object.keys(configFile?.profiles ?? {});
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "PROFILE_NOT_FOUND",
            detail: `Profile '${requestedProfile}' not found in config.`,
            ...(available.length > 0 ? { supported: available } : {}),
            hint:
              available.length > 0
                ? `Available profiles: ${available.join(", ")}`
                : "Define profiles in ~/.config/decide-cli/config.yaml or omit -P.",
          },
        });
      }
    } else {
      profileConfig = found;
      if (isProfileName(requestedProfile)) {
        activeProfileName = requestedProfile;
      }
    }
  }

  // Precedence: CLI > Profile > Spec > Provider Env > Default
  const provider: ProviderId =
    overrides.provider ??
    profileConfig?.provider ??
    overrides.specProvider ??
    parseProviderEnv(env["DECIDE_PROVIDER"]) ??
    "jev";

  const defaults = PROVIDER_DEFAULTS[provider];
  const baseUrl =
    overrides.baseUrl ??
    profileConfig?.base_url ??
    env[defaults.baseUrlEnv] ??
    defaults.baseUrl;

  const endpointPath = profileConfig?.endpoint_path ?? defaults.endpointPath;
  const model = overrides.model ?? profileConfig?.model ?? overrides.specModel ?? defaults.model;

  const authStylePref: AuthHeaderStyle =
    overrides.authHeader ?? profileConfig?.auth_header ?? "auto";
  const authHeader: "bearer" | "x-goog-api-key" =
    authStylePref === "auto" ? defaults.authHeader : authStylePref;

  // API key precedence: --api-key > --api-key-env > profile.api_key_env > profile.api_key > provider default env
  let resolvedKey: ApiKey | undefined;
  let apiKeySource = `env:${defaults.apiKeyEnv}`;

  if (overrides.apiKey !== undefined) {
    apiKeySource = "flag:--api-key";
    if (isNonEmptyApiKey(overrides.apiKey)) {
      resolvedKey = overrides.apiKey;
    }
  } else if (overrides.apiKeyEnv !== undefined) {
    if (!isEnvVarName(overrides.apiKeyEnv)) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "INVALID_ENV_VAR_NAME",
          detail: `Invalid environment variable name: '${overrides.apiKeyEnv}'.`,
          hint: "Pass an env var name like --api-key-env MY_API_KEY (not the secret value itself).",
        },
      });
    }
    const envVar: EnvVarName = overrides.apiKeyEnv;
    apiKeySource = `env:${envVar}`;
    const candidate = env[envVar];
    if (candidate !== undefined && isNonEmptyApiKey(candidate)) {
      resolvedKey = candidate;
    }
  } else if (profileConfig?.api_key_env !== undefined) {
    apiKeySource = `env:${profileConfig.api_key_env}`;
    const candidate = env[profileConfig.api_key_env];
    if (candidate !== undefined && isNonEmptyApiKey(candidate)) {
      resolvedKey = candidate;
    }
  } else if (profileConfig?.api_key !== undefined && isNonEmptyApiKey(profileConfig.api_key)) {
    resolvedKey = profileConfig.api_key;
    apiKeySource = `profile:${activeProfileName ?? "default"}`;
  } else {
    const candidate = env[defaults.apiKeyEnv];
    if (candidate !== undefined && isNonEmptyApiKey(candidate)) {
      resolvedKey = candidate;
    }
  }

  const headers: Record<string, string> = {
    ...(profileConfig?.headers ?? {}),
    ...(overrides.headers ?? {}),
  };

  const extraBody: Record<string, unknown> = {
    ...(profileConfig?.extra_body ?? {}),
    ...(overrides.extraBody ?? {}),
  };

  return {
    provider,
    ...(activeProfileName !== undefined ? { profile: activeProfileName } : {}),
    baseUrl,
    endpointPath,
    ...(overrides.endpoint !== undefined ? { explicitEndpoint: overrides.endpoint } : {}),
    ...(resolvedKey !== undefined ? { apiKey: resolvedKey } : {}),
    apiKeySource,
    authHeader,
    headers,
    model,
    extraBody,
    compat: normalizeCompat(profileConfig?.compat),
    limits: normalizeLimits(profileConfig?.limits),
    timeoutSec: overrides.timeoutSec ?? profileConfig?.timeout_sec ?? 60,
  };
}
