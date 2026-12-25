import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import pkg from "../package.json" with { type: "json" };
import { getEffectiveCapabilities, validateRequestCapabilities } from "./capability.ts";
import { loadConfigFile, resolveConfig, type CliConfigOverrides } from "./config.ts";
import { aggregateGateExitCode } from "./gate.ts";
import {
  FULL_SPEC_TEMPLATE,
  MAIN_HELP,
  MINIMAL_SPEC_TEMPLATE,
  SUBCOMMAND_HELP,
} from "./help.ts";
import {
  defaultIo,
  hasErrnoCode,
  inspectMediaFiles,
  isReadableFileErrno,
  readPipedStdin,
  readStdinText,
  resolveStateInput,
  writeJsonStdout,
  writeStatsStderr,
  type IoWriter,
} from "./io.ts";
import {
  executeCanonicalRequest,
  formatDiffTable,
  prepareAndLoadFiles,
  runDiffComparison,
  runJsonlBatch,
} from "./runner.ts";
import { getJsonSchema, parseSpecDocument } from "./schemas.ts";
import {
  CliError,
  EXIT_CODE,
  isPlainRecord,
  type AuthHeaderStyle,
  type ChoiceGateRule,
  type DecisionSpec,
  type ExitCode,
  type ProviderId,
  type ScoreLevels,
  type SpecDocument,
  type ThresholdGateRule,
} from "./types.ts";

const CLI_VERSION: string = pkg.version;

const COMMON_OPTIONS = {
  help: { type: "boolean", short: "h" },
  provider: { type: "string", short: "p" },
  profile: { type: "string", short: "P" },
  model: { type: "string", short: "m" },
  "base-url": { type: "string" },
  endpoint: { type: "string" },
  "api-key-env": { type: "string" },
  "api-key": { type: "string" },
  "auth-header": { type: "string" },
  header: { type: "string", short: "H", multiple: true },
  "extra-body": { type: "string" },
  input: { type: "string", short: "i" },
  "json-input": { type: "boolean" },
  file: { type: "string", short: "f", multiple: true },
  timeout: { type: "string" },
  "dry-run": { type: "boolean" },
  stats: { type: "boolean" },
  "with-meta": { type: "boolean" },
  raw: { type: "boolean" },
} as const;

function parseNumberFlag(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_NUMBER_FLAG",
        detail: `Flag --${name} expects a finite number, got '${raw}'.`,
      },
    });
  }
  return num;
}

function parsePositiveNumberFlag(name: string, raw: string | undefined): number | undefined {
  const num = parseNumberFlag(name, raw);
  if (num !== undefined && num <= 0) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_NUMBER_FLAG",
        detail: `Flag --${name} must be > 0, got ${num}.`,
      },
    });
  }
  return num;
}

function parseProviderFlag(raw: string | undefined): ProviderId | undefined {
  if (raw === undefined) return undefined;
  if (raw === "jev" || raw === "gemini") return raw;
  throw new CliError({
    exitCode: EXIT_CODE.USAGE_ERROR,
    payload: {
      code: "INVALID_PROVIDER",
      detail: `Unknown provider '${raw}'. Expected 'jev' or 'gemini'.`,
      supported: ["jev", "gemini"],
      hint: "Use --provider jev|gemini or select a named profile with -P <profile>.",
    },
  });
}

function parseAuthHeaderFlag(raw: string | undefined): AuthHeaderStyle | undefined {
  if (raw === undefined) return undefined;
  if (raw === "auto" || raw === "bearer" || raw === "x-goog-api-key") return raw;
  throw new CliError({
    exitCode: EXIT_CODE.USAGE_ERROR,
    payload: {
      code: "INVALID_AUTH_HEADER",
      detail: `Invalid --auth-header '${raw}'. Expected auto, bearer, or x-goog-api-key.`,
    },
  });
}

function parseHeaderFlags(rawList: readonly string[] | undefined): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!rawList) return out;
  for (const item of rawList) {
    const colon = item.indexOf(":");
    const key = colon > 0 ? item.slice(0, colon).trim() : "";
    const val = colon > 0 ? item.slice(colon + 1).trim() : "";
    if (key.length === 0) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "INVALID_HEADER",
          detail: `Invalid --header '${item}'. Expected non-empty 'Key: Value'.`,
        },
      });
    }
    out[key] = val;
  }
  return out;
}

function parseExtraBodyFlag(raw: string | undefined): Readonly<Record<string, unknown>> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_EXTRA_BODY",
        detail: `Invalid JSON for --extra-body: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_EXTRA_BODY",
        detail: "--extra-body must be a JSON object (e.g. '{\"service\":\"canary\"}').",
      },
    });
  }
  if ("max_tokens" in parsed) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_EXTRA_BODY",
        detail: "'max_tokens' is not supported by System One APIs and must not be set.",
        hint: "Remove 'max_tokens' from --extra-body.",
      },
    });
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = v;
  }
  return out;
}

function rejectExtraPositionals(cmd: string, positionals: readonly string[], maxAllowed = 0): void {
  if (positionals.length > maxAllowed) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "UNEXPECTED_ARGUMENTS",
        detail: `Command '${cmd}' does not accept extra positional arguments: ${positionals.slice(maxAllowed).join(" ")}`,
        hint: `Run 'decide ${cmd} --help' for usage.`,
      },
    });
  }
}

function extractCommonOverrides(
  values: {
    readonly provider?: string | undefined;
    readonly profile?: string | undefined;
    readonly model?: string | undefined;
    readonly "base-url"?: string | undefined;
    readonly endpoint?: string | undefined;
    readonly "api-key-env"?: string | undefined;
    readonly "api-key"?: string | undefined;
    readonly "auth-header"?: string | undefined;
    readonly header?: readonly string[] | undefined;
    readonly "extra-body"?: string | undefined;
    readonly timeout?: string | undefined;
  },
  spec?: SpecDocument,
): CliConfigOverrides {
  const provider = parseProviderFlag(values.provider);
  const authHeader = parseAuthHeaderFlag(values["auth-header"]);
  const headers = parseHeaderFlags(values.header);
  const extraBody = parseExtraBodyFlag(values["extra-body"]);
  const timeoutSec = parsePositiveNumberFlag("timeout", values.timeout);

  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values["base-url"] !== undefined ? { baseUrl: values["base-url"] } : {}),
    ...(values.endpoint !== undefined ? { endpoint: values.endpoint } : {}),
    ...(values["api-key-env"] !== undefined ? { apiKeyEnv: values["api-key-env"] } : {}),
    ...(values["api-key"] !== undefined ? { apiKey: values["api-key"] } : {}),
    ...(authHeader !== undefined ? { authHeader } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(extraBody !== undefined ? { extraBody } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(spec?.provider !== undefined ? { specProvider: spec.provider } : {}),
    ...(spec?.profile !== undefined ? { specProfile: spec.profile } : {}),
    ...(spec?.model !== undefined ? { specModel: spec.model } : {}),
  };
}

async function loadSpecFromPath(specPath: string): Promise<SpecDocument> {
  let text: string;
  try {
    text = await readFile(specPath, "utf8");
  } catch (err) {
    if (isReadableFileErrno(err)) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: hasErrnoCode(err, "ENOENT") ? "SPEC_FILE_NOT_FOUND" : "SPEC_FILE_UNREADABLE",
          detail: hasErrnoCode(err, "ENOENT")
            ? `Spec file not found: ${specPath}`
            : `Cannot read spec file '${specPath}': ${err instanceof Error ? err.message : String(err)}`,
          hint: "Create a starter spec with 'decide init ticket.yaml'.",
        },
      });
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_SPEC_YAML",
        detail: `Failed to parse ${specPath}: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
  return parseSpecDocument(raw);
}

function parseOptionSpecs(
  rawOptions: readonly string[] | undefined,
): Readonly<Record<string, string>> {
  if (!rawOptions || rawOptions.length === 0) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "MISSING_OPTIONS",
        detail: "At least one -o / --option flag is required.",
        hint: "Example: decide choice 'Queue?' -o billing='Payments' -o returns='Damaged'",
      },
    });
  }
  if (rawOptions.length > 255) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_OPTION_COUNT",
        detail: `Too many options (${rawOptions.length}). Maximum is 255.`,
      },
    });
  }
  const out: Record<string, string> = {};
  for (const item of rawOptions) {
    const eq = item.indexOf("=");
    if (eq === -1) {
      const key = item.trim();
      if (key.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: { code: "INVALID_OPTION", detail: "Option key cannot be empty." },
        });
      }
      out[key] = key;
    } else {
      const key = item.slice(0, eq).trim();
      const desc = item.slice(eq + 1).trim();
      if (key.length === 0 || desc.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_OPTION",
            detail: `Invalid option '${item}'. Both key and description must be non-empty.`,
          },
        });
      }
      out[key] = desc;
    }
  }
  return out;
}

function safeParseArgs<
  T extends Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }>,
>(argv: readonly string[], options: T) {
  try {
    return parseArgs({
      args: [...argv],
      options,
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_FLAGS",
        detail: err instanceof Error ? err.message : String(err),
        hint: "Run with --help to see supported flags.",
      },
    });
  }
}

function attachOptionalOutputFields<T extends Record<string, unknown>>(args: {
  readonly base: T;
  readonly withMeta: boolean;
  readonly withRaw: boolean;
  readonly meta: unknown;
  readonly raw: unknown;
}): Record<string, unknown> {
  return {
    ...args.base,
    ...(args.withMeta ? { _meta: args.meta } : {}),
    ...(args.withRaw ? { _raw: args.raw } : {}),
  };
}

function printHelpIfRequested(cmd: string, helpFlag: boolean | undefined, io: IoWriter): boolean {
  if (!helpFlag) return false;
  const key = cmd === "noul" ? "yesno" : cmd;
  const text = SUBCOMMAND_HELP[key];
  io.writeStdout(text ?? MAIN_HELP);
  return true;
}

async function runSinglePrimitive(args: {
  readonly decisionKey: string;
  readonly spec: DecisionSpec;
  readonly values: {
    readonly provider?: string | undefined;
    readonly profile?: string | undefined;
    readonly model?: string | undefined;
    readonly "base-url"?: string | undefined;
    readonly endpoint?: string | undefined;
    readonly "api-key-env"?: string | undefined;
    readonly "api-key"?: string | undefined;
    readonly "auth-header"?: string | undefined;
    readonly header?: readonly string[] | undefined;
    readonly "extra-body"?: string | undefined;
    readonly input?: string | undefined;
    readonly "json-input"?: boolean | undefined;
    readonly file?: readonly string[] | undefined;
    readonly timeout?: string | undefined;
    readonly "dry-run"?: boolean | undefined;
    readonly stats?: boolean | undefined;
    readonly "with-meta"?: boolean | undefined;
    readonly raw?: boolean | undefined;
  };
  readonly enforceGate: boolean;
  readonly io: IoWriter;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ExitCode> {
  const { config: configFile } = await loadConfigFile(args.env);
  const resolved = resolveConfig({
    overrides: extractCommonOverrides(args.values),
    configFile,
    env: args.env,
  });

  const filePaths = args.values.file ?? [];
  const stdinText = args.values.input === undefined ? await readPipedStdin() : undefined;
  const state = await resolveStateInput({
    ...(args.values.input !== undefined ? { inputArg: args.values.input } : {}),
    ...(stdinText !== undefined ? { stdinText } : {}),
    jsonInput: Boolean(args.values["json-input"]),
    allowEmpty: filePaths.length > 0,
  });

  const decisions: Record<string, DecisionSpec> = { [args.decisionKey]: args.spec };
  const files = await prepareAndLoadFiles({
    filePaths,
    state,
    decisions,
    config: resolved,
  });

  const outcome = await executeCanonicalRequest({
    request: { state, files, decisions },
    config: resolved,
    dryRun: Boolean(args.values["dry-run"]),
  });

  if (outcome.kind === "dry_run") {
    writeJsonStdout({ io: args.io, value: outcome.preview, pretty: args.io.isStdoutTty() });
    return EXIT_CODE.OK;
  }

  const singleAnswer = outcome.value.answers[args.decisionKey];
  if (!singleAnswer) {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: { code: "MISSING_ANSWER", detail: "No answer returned from provider." },
    });
  }

  if (args.values.stats) {
    writeStatsStderr(args.io, outcome.value.meta);
  }

  const output = attachOptionalOutputFields({
    base: singleAnswer,
    withMeta: Boolean(args.values["with-meta"]),
    withRaw: Boolean(args.values.raw),
    meta: outcome.value.meta,
    raw: outcome.value.raw,
  });

  writeJsonStdout({ io: args.io, value: output, pretty: args.io.isStdoutTty() });
  return args.enforceGate ? aggregateGateExitCode(outcome.value.answers) : EXIT_CODE.OK;
}

export async function runCli(
  argv: readonly string[],
  deps?: {
    readonly io?: IoWriter;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<ExitCode> {
  const io = deps?.io ?? defaultIo;
  const env = deps?.env ?? process.env;

  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    const rawTopic = cmd === "help" ? rest[0] : undefined;
    const topic = rawTopic === "noul" ? "yesno" : rawTopic;
    const topicHelp = topic !== undefined ? SUBCOMMAND_HELP[topic] : undefined;
    io.writeStdout(topicHelp ?? MAIN_HELP);
    return EXIT_CODE.OK;
  }

  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    io.writeStdout(`${CLI_VERSION}\n`);
    return EXIT_CODE.OK;
  }

  if (cmd === "check" || cmd === "bool" || cmd === "verify") {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "UNKNOWN_COMMAND",
        detail: `Unknown subcommand '${cmd}'.`,
        hint: "Use 'decide yesno <prompt>' (alias 'noul') for a 0.0..1.0 probability, or 'decide gate <prompt> --pass <p> --fail <f>' for pass/fail/uncertain exit codes.",
      },
    });
  }

  switch (cmd) {
    case "yesno":
    case "noul": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        yes: { type: "string" },
        no: { type: "string" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      const prompt = parsed.positionals.join(" ").trim();
      if (prompt.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_PROMPT",
            detail: `Command '${cmd}' requires a <prompt> argument.`,
            hint: "Example: echo 'Broken mug' | decide yesno 'Did the item arrive damaged?'",
          },
        });
      }
      return runSinglePrimitive({
        decisionKey: "answer",
        spec: {
          type: "yesno",
          prompt,
          ...(parsed.values.yes !== undefined ? { yes: parsed.values.yes } : {}),
          ...(parsed.values.no !== undefined ? { no: parsed.values.no } : {}),
        },
        values: parsed.values,
        enforceGate: false,
        io,
        env,
      });
    }

    case "choice": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        option: { type: "string", short: "o", multiple: true },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      const prompt = parsed.positionals.join(" ").trim();
      if (prompt.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_PROMPT",
            detail: "Command 'choice' requires a <prompt> argument.",
            hint: "Example: decide choice 'Queue?' -o billing='Refunds' -o returns='Damaged'",
          },
        });
      }
      const options = parseOptionSpecs(parsed.values.option);
      return runSinglePrimitive({
        decisionKey: "answer",
        spec: { type: "choice", prompt, options },
        values: parsed.values,
        enforceGate: false,
        io,
        env,
      });
    }

    case "score": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        level: { type: "string", short: "l", multiple: true },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      const prompt = parsed.positionals.join(" ").trim();
      if (prompt.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_PROMPT",
            detail: "Command 'score' requires a <prompt> argument.",
            hint: "Example: decide score 'Urgency?' -l 'Low' -l 'Medium' -l 'High'",
          },
        });
      }
      const rawLevels = parsed.values.level ?? [];
      const [first, second, ...others] = rawLevels;
      if (first === undefined || second === undefined || rawLevels.length > 255) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_LEVEL_COUNT",
            detail: `Command 'score' requires between 2 and 255 -l/--level flags (got ${rawLevels.length}).`,
            hint: "Pass ordered levels from lowest to highest: -l 'Low' -l 'Medium' -l 'High'",
          },
        });
      }
      const levels: ScoreLevels = [first, second, ...others];
      return runSinglePrimitive({
        decisionKey: "answer",
        spec: { type: "score", prompt, levels },
        values: parsed.values,
        enforceGate: false,
        io,
        env,
      });
    }

    case "box": {
      const parsed = safeParseArgs(rest, { ...COMMON_OPTIONS });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      const prompt = parsed.positionals.join(" ").trim();
      if (prompt.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_PROMPT",
            detail: "Command 'box' requires a target description <prompt>.",
            hint: "Example: decide box 'the cracked mug' --file mug.jpg",
          },
        });
      }
      return runSinglePrimitive({
        decisionKey: "target",
        spec: { type: "box", prompt },
        values: parsed.values,
        enforceGate: false,
        io,
        env,
      });
    }

    case "run": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        spec: { type: "string", short: "s" },
        jsonl: { type: "boolean" },
        concurrency: { type: "string" },
        "max-retries": { type: "string" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("run", parsed.positionals);

      if (!parsed.values.spec) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_SPEC",
            detail: "Command 'run' requires -s / --spec <path>.",
            hint: "Create a starter spec with 'decide init ticket.yaml' or run 'decide run --help'.",
          },
        });
      }
      const specDoc = await loadSpecFromPath(parsed.values.spec);
      const { config: configFile } = await loadConfigFile(env);
      const resolved = resolveConfig({
        overrides: extractCommonOverrides(parsed.values, specDoc),
        configFile,
        env,
      });

      if (parsed.values.jsonl) {
        const concurrency = parsePositiveNumberFlag("concurrency", parsed.values.concurrency) ?? 10;
        const maxRetries = parseNumberFlag("max-retries", parsed.values["max-retries"]) ?? 3;
        if (maxRetries < 0) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: { code: "INVALID_NUMBER_FLAG", detail: "--max-retries must be >= 0." },
          });
        }
        const rawStdin = await readPipedStdin();
        if (rawStdin === undefined) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: "MISSING_INPUT",
              detail: "--jsonl mode requires newline-delimited JSON records on stdin.",
              hint: "Example: cat items.jsonl | decide run -s spec.yaml --jsonl",
            },
          });
        }
        const summary = await runJsonlBatch({
          lines: rawStdin.split(/\r?\n/),
          decisions: specDoc.decisions,
          config: resolved,
          concurrency: Math.max(1, Math.floor(concurrency)),
          maxRetries: Math.floor(maxRetries),
          dryRun: Boolean(parsed.values["dry-run"]),
          withMeta: Boolean(parsed.values["with-meta"]),
          withRaw: Boolean(parsed.values.raw),
          onRow: (row) => {
            writeJsonStdout({ io, value: row, pretty: false });
          },
        });
        if (parsed.values.stats) {
          io.writeStderr(
            `[stats] batch total=${summary.total} ok=${summary.succeeded} failed=${summary.failed}\n`,
          );
        }
        return EXIT_CODE.OK;
      }

      const filePaths = parsed.values.file ?? [];
      const stdinText = parsed.values.input === undefined ? await readPipedStdin() : undefined;
      const state = await resolveStateInput({
        ...(parsed.values.input !== undefined ? { inputArg: parsed.values.input } : {}),
        ...(stdinText !== undefined ? { stdinText } : {}),
        jsonInput: Boolean(parsed.values["json-input"]),
        allowEmpty: filePaths.length > 0,
      });

      const files = await prepareAndLoadFiles({
        filePaths,
        state,
        decisions: specDoc.decisions,
        config: resolved,
      });

      const outcome = await executeCanonicalRequest({
        request: { state, files, decisions: specDoc.decisions },
        config: resolved,
        dryRun: Boolean(parsed.values["dry-run"]),
      });

      if (outcome.kind === "dry_run") {
        writeJsonStdout({ io, value: outcome.preview, pretty: io.isStdoutTty() });
        return EXIT_CODE.OK;
      }

      if (parsed.values.stats) {
        writeStatsStderr(io, outcome.value.meta);
      }

      const output = attachOptionalOutputFields({
        base: outcome.value.answers,
        withMeta: Boolean(parsed.values["with-meta"]),
        withRaw: Boolean(parsed.values.raw),
        meta: outcome.value.meta,
        raw: outcome.value.raw,
      });
      writeJsonStdout({ io, value: output, pretty: io.isStdoutTty() });
      return EXIT_CODE.OK;
    }

    case "gate": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        spec: { type: "string", short: "s" },
        pass: { type: "string" },
        fail: { type: "string" },
        "pass-below": { type: "string" },
        "fail-above": { type: "string" },
        "min-confidence": { type: "string" },
        allow: { type: "string" },
        option: { type: "string", short: "o", multiple: true },
        yes: { type: "string" },
        no: { type: "string" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;

      const hasInlineGateFlags =
        parsed.values.pass !== undefined ||
        parsed.values.fail !== undefined ||
        parsed.values["pass-below"] !== undefined ||
        parsed.values["fail-above"] !== undefined ||
        parsed.values["min-confidence"] !== undefined ||
        parsed.values.allow !== undefined ||
        (parsed.values.option !== undefined && parsed.values.option.length > 0);

      if (parsed.values.spec) {
        rejectExtraPositionals("gate", parsed.positionals);
        if (hasInlineGateFlags) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: "CONFLICTING_FLAGS",
              detail: "Cannot combine -s/--spec with inline gate flags (--pass/--fail/--allow/-o).",
              hint: "Define per-decision gate thresholds inside spec.yaml, or omit -s for an inline gate.",
            },
          });
        }
        const specDoc = await loadSpecFromPath(parsed.values.spec);
        const { config: configFile } = await loadConfigFile(env);
        const resolved = resolveConfig({
          overrides: extractCommonOverrides(parsed.values, specDoc),
          configFile,
          env,
        });
        const filePaths = parsed.values.file ?? [];
        const stdinText = parsed.values.input === undefined ? await readPipedStdin() : undefined;
        const state = await resolveStateInput({
          ...(parsed.values.input !== undefined ? { inputArg: parsed.values.input } : {}),
          ...(stdinText !== undefined ? { stdinText } : {}),
          jsonInput: Boolean(parsed.values["json-input"]),
          allowEmpty: filePaths.length > 0,
        });
        const files = await prepareAndLoadFiles({
          filePaths,
          state,
          decisions: specDoc.decisions,
          config: resolved,
        });

        const outcome = await executeCanonicalRequest({
          request: { state, files, decisions: specDoc.decisions },
          config: resolved,
          dryRun: Boolean(parsed.values["dry-run"]),
        });

        if (outcome.kind === "dry_run") {
          writeJsonStdout({ io, value: outcome.preview, pretty: io.isStdoutTty() });
          return EXIT_CODE.OK;
        }
        if (parsed.values.stats) {
          writeStatsStderr(io, outcome.value.meta);
        }
        const output = attachOptionalOutputFields({
          base: outcome.value.answers,
          withMeta: Boolean(parsed.values["with-meta"]),
          withRaw: Boolean(parsed.values.raw),
          meta: outcome.value.meta,
          raw: outcome.value.raw,
        });
        writeJsonStdout({ io, value: output, pretty: io.isStdoutTty() });
        return aggregateGateExitCode(outcome.value.answers);
      }

      const prompt = parsed.positionals.join(" ").trim();
      if (prompt.length === 0) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_PROMPT",
            detail: "Command 'gate' requires either -s <spec.yaml> or a <prompt> argument.",
            hint: "Example: git diff | decide gate 'Safe to merge?' --pass 0.90 --fail 0.15",
          },
        });
      }

      const minConfidence = parseNumberFlag("min-confidence", parsed.values["min-confidence"]);
      if (minConfidence !== undefined && (minConfidence < 0 || minConfidence > 1)) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_GATE_THRESHOLDS",
            detail: `--min-confidence must be within [0, 1], got ${minConfidence}.`,
          },
        });
      }

      // Inline choice gate mode when --allow or -o/--option is provided
      if (parsed.values.allow !== undefined || (parsed.values.option && parsed.values.option.length > 0)) {
        const options = parseOptionSpecs(parsed.values.option);
        const allowList = parsed.values.allow
          ? parsed.values.allow
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        let allowTuple: readonly [string, ...string[]] | undefined;
        if (allowList !== undefined) {
          const [firstAllow, ...restAllow] = allowList;
          if (firstAllow === undefined) {
            throw new CliError({
              exitCode: EXIT_CODE.USAGE_ERROR,
              payload: {
                code: "INVALID_GATE_ALLOW",
                detail: "--allow must specify at least one option key (comma-separated).",
              },
            });
          }
          for (const key of allowList) {
            if (!(key in options)) {
              throw new CliError({
                exitCode: EXIT_CODE.USAGE_ERROR,
                payload: {
                  code: "INVALID_GATE_ALLOW",
                  detail: `--allow references unknown option '${key}'.`,
                  supported: Object.keys(options),
                },
              });
            }
          }
          allowTuple = [firstAllow, ...restAllow];
        }

        const choiceGate: ChoiceGateRule = {
          ...(allowTuple !== undefined ? { allow: allowTuple } : {}),
          ...(minConfidence !== undefined ? { min_confidence: minConfidence } : {}),
        };

        return runSinglePrimitive({
          decisionKey: "gate",
          spec: { type: "choice", prompt, options, gate: choiceGate },
          values: parsed.values,
          enforceGate: true,
          io,
          env,
        });
      }

      const pass = parseNumberFlag("pass", parsed.values.pass);
      const fail = parseNumberFlag("fail", parsed.values.fail);
      const passBelow = parseNumberFlag("pass-below", parsed.values["pass-below"]);
      const failAbove = parseNumberFlag("fail-above", parsed.values["fail-above"]);

      const hasForward = pass !== undefined || fail !== undefined;
      const hasReverse = passBelow !== undefined || failAbove !== undefined;
      if (hasForward && hasReverse) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_GATE_THRESHOLDS",
            detail: "Cannot mix forward (--pass/--fail) and reverse (--pass-below/--fail-above) flags.",
            hint: "Use either --pass/--fail OR --pass-below/--fail-above.",
          },
        });
      }
      if (pass !== undefined && fail !== undefined && pass < fail) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_GATE_THRESHOLDS",
            detail: `--pass (${pass}) must be >= --fail (${fail}).`,
          },
        });
      }
      if (passBelow !== undefined && failAbove !== undefined && passBelow > failAbove) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_GATE_THRESHOLDS",
            detail: `--pass-below (${passBelow}) must be <= --fail-above (${failAbove}).`,
          },
        });
      }

      const gateRule: ThresholdGateRule = hasReverse
        ? {
            kind: "reverse",
            ...(passBelow !== undefined ? { pass_below: passBelow } : {}),
            ...(failAbove !== undefined ? { fail_above: failAbove } : {}),
            ...(minConfidence !== undefined ? { min_confidence: minConfidence } : {}),
          }
        : {
            kind: "forward",
            ...(pass !== undefined ? { pass } : hasForward ? {} : { pass: 0.5 }),
            ...(fail !== undefined ? { fail } : {}),
            ...(minConfidence !== undefined ? { min_confidence: minConfidence } : {}),
          };

      return runSinglePrimitive({
        decisionKey: "gate",
        spec: {
          type: "yesno",
          prompt,
          ...(parsed.values.yes !== undefined ? { yes: parsed.values.yes } : {}),
          ...(parsed.values.no !== undefined ? { no: parsed.values.no } : {}),
          gate: gateRule,
        },
        values: parsed.values,
        enforceGate: true,
        io,
        env,
      });
    }

    case "diff": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        spec: { type: "string", short: "s" },
        dataset: { type: "string" },
        concurrency: { type: "string" },
        "max-retries": { type: "string" },
        report: { type: "string" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("diff", parsed.positionals);

      if (!parsed.values.spec) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: { code: "MISSING_SPEC", detail: "Command 'diff' requires -s / --spec <path>." },
        });
      }
      if (!parsed.values.dataset) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_DATASET",
            detail: "Command 'diff' requires --dataset <file.jsonl|->.",
          },
        });
      }

      const reportFormat = parsed.values.report ?? "json";
      if (reportFormat !== "json" && reportFormat !== "table") {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_REPORT_FORMAT",
            detail: `Invalid --report '${reportFormat}'. Expected 'json' or 'table'.`,
            supported: ["json", "table"],
          },
        });
      }

      const specDoc = await loadSpecFromPath(parsed.values.spec);
      const { config: configFile } = await loadConfigFile(env);

      const profilePair = parsed.values.profile?.split(",").map((s) => s.trim()).filter(Boolean);
      const modelPair = parsed.values.model?.split(",").map((s) => s.trim()).filter(Boolean);

      const isProfileDiff = profilePair !== undefined && profilePair.length === 2;
      const isModelDiff = modelPair !== undefined && modelPair.length === 2;

      if (isProfileDiff && isModelDiff) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "CONFLICTING_DIFF_TARGETS",
            detail: "Specify either -P <p1,p2> OR -m <m1,m2> for diff, not both as comma-separated pairs.",
          },
        });
      }

      let leftLabel: string;
      let rightLabel: string;
      let leftOverrides: CliConfigOverrides;
      let rightOverrides: CliConfigOverrides;

      if (isProfileDiff && profilePair[0] && profilePair[1]) {
        leftLabel = profilePair[0];
        rightLabel = profilePair[1];
        leftOverrides = extractCommonOverrides({ ...parsed.values, profile: leftLabel }, specDoc);
        rightOverrides = extractCommonOverrides({ ...parsed.values, profile: rightLabel }, specDoc);
      } else if (isModelDiff && modelPair[0] && modelPair[1]) {
        leftLabel = modelPair[0];
        rightLabel = modelPair[1];
        leftOverrides = extractCommonOverrides({ ...parsed.values, model: leftLabel }, specDoc);
        rightOverrides = extractCommonOverrides({ ...parsed.values, model: rightLabel }, specDoc);
      } else {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_DIFF_TARGETS",
            detail:
              "Command 'diff' requires either -P <p1,p2> or -m <m1,m2> with exactly two comma-separated targets.",
            hint: "Example: decide diff -s ticket.yaml -P profA,profB --dataset eval.jsonl",
          },
        });
      }

      const leftConfig = resolveConfig({ overrides: leftOverrides, configFile, env });
      const rightConfig = resolveConfig({ overrides: rightOverrides, configFile, env });

      let datasetText: string;
      if (parsed.values.dataset === "-") {
        datasetText = await readStdinText();
      } else {
        try {
          datasetText = await readFile(parsed.values.dataset, "utf8");
        } catch (err) {
          if (isReadableFileErrno(err)) {
            throw new CliError({
              exitCode: EXIT_CODE.USAGE_ERROR,
              payload: {
                code: hasErrnoCode(err, "ENOENT") ? "DATASET_NOT_FOUND" : "DATASET_UNREADABLE",
                detail: hasErrnoCode(err, "ENOENT")
                  ? `Dataset file not found: ${parsed.values.dataset}`
                  : `Cannot read dataset file '${parsed.values.dataset}': ${err instanceof Error ? err.message : String(err)}`,
              },
            });
          }
          throw err;
        }
      }

      const concurrency = parsePositiveNumberFlag("concurrency", parsed.values.concurrency) ?? 5;
      const maxRetries = parseNumberFlag("max-retries", parsed.values["max-retries"]) ?? 3;
      const report = await runDiffComparison({
        lines: datasetText.split(/\r?\n/),
        decisions: specDoc.decisions,
        leftLabel,
        leftConfig,
        rightLabel,
        rightConfig,
        concurrency: Math.max(1, Math.floor(concurrency)),
        maxRetries: Math.max(0, Math.floor(maxRetries)),
      });

      if (reportFormat === "table") {
        io.writeStdout(formatDiffTable(report));
      } else {
        writeJsonStdout({ io, value: report, pretty: io.isStdoutTty() });
      }

      // Never return exit 0 if items were provided and zero pairs could be compared due to errors
      if (report.total_items > 0 && report.compared_pairs === 0 && report.errors.length > 0) {
        return EXIT_CODE.PROVIDER_ERROR;
      }
      return EXIT_CODE.OK;
    }

    case "init": {
      const parsed = safeParseArgs(rest, {
        help: { type: "boolean", short: "h" },
        full: { type: "boolean" },
        stdout: { type: "boolean" },
        force: { type: "boolean" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("init", parsed.positionals, 1);

      const content = parsed.values.full ? FULL_SPEC_TEMPLATE : MINIMAL_SPEC_TEMPLATE;
      if (parsed.values.stdout) {
        io.writeStdout(content);
        return EXIT_CODE.OK;
      }
      const targetPath = parsed.positionals[0] ?? "spec.yaml";
      try {
        await writeFile(targetPath, content, {
          encoding: "utf8",
          flag: parsed.values.force ? "w" : "wx",
        });
      } catch (err) {
        if (hasErrnoCode(err, "EEXIST")) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: "FILE_EXISTS",
              detail: `File '${targetPath}' already exists.`,
              hint: "Pass --force to overwrite, or --stdout to print without writing.",
            },
          });
        }
        if (isReadableFileErrno(err)) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: "CANNOT_WRITE_SPEC",
              detail: `Cannot write spec to '${targetPath}': ${err instanceof Error ? err.message : String(err)}`,
              hint: "Ensure the parent directory exists and is writable.",
            },
          });
        }
        throw err;
      }
      writeJsonStdout({ io, value: { created: targetPath }, pretty: io.isStdoutTty() });
      return EXIT_CODE.OK;
    }

    case "validate": {
      const parsed = safeParseArgs(rest, {
        ...COMMON_OPTIONS,
        spec: { type: "string", short: "s" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("validate", parsed.positionals);

      if (!parsed.values.spec) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MISSING_SPEC",
            detail: "Command 'validate' requires -s / --spec <path>.",
          },
        });
      }
      const specDoc = await loadSpecFromPath(parsed.values.spec);
      const { config: configFile } = await loadConfigFile(env);
      const resolved = resolveConfig({
        overrides: extractCommonOverrides(parsed.values, specDoc),
        configFile,
        env,
      });
      const filePaths = parsed.values.file ?? [];
      const metas = filePaths.length > 0 ? await inspectMediaFiles(filePaths) : [];

      validateRequestCapabilities({
        state: parsed.values["json-input"]
          ? { kind: "json", value: {} }
          : { kind: "text", value: "sample" },
        files: metas,
        decisions: specDoc.decisions,
        config: resolved,
        skipMediaPresenceCheck: metas.length === 0,
      });

      writeJsonStdout({
        io,
        value: {
          valid: true,
          spec: parsed.values.spec,
          decisions: Object.keys(specDoc.decisions),
          provider: resolved.provider,
          ...(resolved.profile !== undefined ? { profile: resolved.profile } : {}),
        },
        pretty: io.isStdoutTty(),
      });
      return EXIT_CODE.OK;
    }

    case "capabilities": {
      const parsed = safeParseArgs(rest, { ...COMMON_OPTIONS });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("capabilities", parsed.positionals);

      const { config: configFile } = await loadConfigFile(env);
      const resolved = resolveConfig({
        overrides: extractCommonOverrides(parsed.values),
        configFile,
        env,
      });
      writeJsonStdout({
        io,
        value: getEffectiveCapabilities(resolved),
        pretty: io.isStdoutTty(),
      });
      return EXIT_CODE.OK;
    }

    case "schema": {
      const parsed = safeParseArgs(rest, {
        help: { type: "boolean", short: "h" },
      });
      if (printHelpIfRequested(cmd, parsed.values.help, io)) return EXIT_CODE.OK;
      rejectExtraPositionals("schema", parsed.positionals, 1);

      const target = parsed.positionals[0] ?? "spec";
      if (target !== "spec" && target !== "output" && target !== "config") {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "INVALID_SCHEMA_TARGET",
            detail: `Unknown schema target '${target}'.`,
            supported: ["spec", "output", "config"],
            hint: "Run 'decide schema spec', 'decide schema output', or 'decide schema config'.",
          },
        });
      }
      writeJsonStdout({
        io,
        value: getJsonSchema(target),
        pretty: true,
      });
      return EXIT_CODE.OK;
    }

    default: {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "UNKNOWN_COMMAND",
          detail: `Unknown subcommand '${cmd}'.`,
          hint: "Run 'decide --help' to list available commands.",
        },
      });
    }
  }
}
