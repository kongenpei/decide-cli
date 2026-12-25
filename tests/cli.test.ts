import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROJECT_ROOT = join(import.meta.dir, "..");
const CLI_ENTRY = join(PROJECT_ROOT, "src", "cli.ts");

interface ServerCall {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const DEFAULT_HANDLER = () =>
  Response.json({
    model: "mock-jev",
    answers: { answer: { type: "noul", noul: 0.92 } },
    usage: { input_tokens: 30, output_tokens: 10 },
    latency_ms: 42,
  });

let server: ReturnType<typeof Bun.serve>;
let serverUrl: string;
let calls: ServerCall[] = [];
let handler: (call: ServerCall) => Response = DEFAULT_HANDLER;
let workDir: string;

async function runCliProc(args: {
  readonly argv: readonly string[];
  readonly stdin?: string;
  readonly env?: Record<string, string>;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, ...args.argv], {
    cwd: workDir,
    stdin: args.stdin !== undefined ? new TextEncoder().encode(args.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: workDir,
      ...args.env,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "decide-cli-e2e-"));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const body = (await req.json()) as Record<string, unknown>;
      const call: ServerCall = { path: url.pathname, headers, body };
      calls.push(call);
      return handler(call);
    },
  });
  serverUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server.stop(true);
  await rm(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  handler = DEFAULT_HANDLER;
});

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("decide CLI E2E acceptance suite", () => {
  test("UT-01 & UT-14: vendor-neutral URLs, zero Bun runtime lock-in, strict TS hygiene, and compact --help limits", async () => {
    const srcFiles = await collectTsFiles(join(PROJECT_ROOT, "src"));
    expect(srcFiles.length).toBeGreaterThan(5);

    const allowedPublicHosts = new Set([
      "api.typesafe.ai",
      "generativelanguage.googleapis.com",
      "api.example.com",
      "example.com",
    ]);
    const urlPattern = /https?:\/\/([A-Za-z0-9.-]+)/g;
    const forbiddenBunGlobal = /\bBun\./;
    const forbiddenBunImport = /\bfrom\s*["']bun(?:[:/][^"']*)?["']/;
    const forbiddenConsole = /\bconsole\.(log|error|warn|info|debug)\s*\(/;
    const forbiddenAny = /:\s*any\b|\bas\s+any\b|<any>|,\s*any>|\bany\[\]/;
    const forbiddenUnsafeAs = /\bas\s+(?!const\b)[A-Za-z_]/;

    for (const file of srcFiles) {
      const text = await Bun.file(file).text();
      expect(forbiddenBunImport.test(text)).toBe(false);
      for (const match of text.matchAll(urlPattern)) {
        const host = match[1] ?? "";
        expect(allowedPublicHosts.has(host)).toBe(true);
      }
      // Single-pass alternation strips strings and comments together without corrupting "https://"
      const codeOnly = text
        .replace(
          /\/\*[\s\S]*?\*\/|\/\/.*$|`(?:\\[\s\S]|[^`])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gm,
          (m) => (m.startsWith('"') || m.startsWith("'") || m.startsWith("`") ? '""' : ""),
        )
        .replace(/\bimport\s+[\s\S]*?\bfrom\s+""(?:\s+with\s*\{[\s\S]*?\})?\s*;/g, "");
      expect(forbiddenBunGlobal.test(codeOnly)).toBe(false);
      expect(forbiddenConsole.test(codeOnly)).toBe(false);
      expect(forbiddenAny.test(codeOnly)).toBe(false);
      expect(forbiddenUnsafeAs.test(codeOnly)).toBe(false);
    }

    const helpRes = await runCliProc({ argv: ["--help"] });
    expect(helpRes.exitCode).toBe(0);
    for (const match of helpRes.stdout.matchAll(urlPattern)) {
      expect(allowedPublicHosts.has(match[1] ?? "")).toBe(true);
    }
    expect(helpRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(30);

    const runHelpRes = await runCliProc({ argv: ["run", "--help"] });
    expect(runHelpRes.exitCode).toBe(0);
    expect(runHelpRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(35);

    // Literal "--help" passed via --input=--help or after -- must NOT hijack the command to print help
    const literalHelpRes = await runCliProc({
      argv: ["yesno", "--input=--help", "--base-url", serverUrl, "--", "--help"],
      env: { JEV_API_KEY: "k" },
    });
    expect(literalHelpRes.exitCode).toBe(0);
    expect(JSON.parse(literalHelpRes.stdout)).toEqual({ type: "noul", probability: 0.92 });
    expect(calls[0]?.body["state"]).toBe("--help");
    expect(
      (calls[0]?.body["questions"] as Record<string, { instructions: string }>)["answer"]
        ?.instructions,
    ).toBe("--help");
  });

  test("UT-09: didactic errors on check/bool, score.criteria, and invalid gate flag mixes", async () => {
    for (const badCmd of ["check", "bool"]) {
      const res = await runCliProc({ argv: [badCmd, "Is it valid?"] });
      expect(res.exitCode).toBe(2);
      const errObj = JSON.parse(res.stderr) as { error: { code: string; hint: string } };
      expect(errObj.error.code).toBe("UNKNOWN_COMMAND");
      expect(errObj.error.hint).toContain("yesno");
      expect(errObj.error.hint).toContain("gate");
    }

    const badSpecPath = join(workDir, "bad-score.yaml");
    await Bun.write(
      badSpecPath,
      `decisions:\n  anger:\n    type: score\n    prompt: "How angry?"\n    criteria: ["calm", "mad"]\n`,
    );
    const valRes = await runCliProc({ argv: ["validate", "-s", badSpecPath] });
    expect(valRes.exitCode).toBe(2);
    const errObj = JSON.parse(valRes.stderr) as { error: { code: string; hint: string } };
    expect(errObj.error.code).toBe("INVALID_SPEC_FIELD");
    expect(errObj.error.hint).toContain("levels");

    // Mixing forward and reverse gate flags must fail with exit 2
    const mixedGate = await runCliProc({
      argv: ["gate", "Safe?", "--pass", "0.8", "--fail-above", "0.5", "-i", "text"],
    });
    expect(mixedGate.exitCode).toBe(2);
    expect((JSON.parse(mixedGate.stderr) as { error: { code: string } }).error.code).toBe(
      "INVALID_GATE_THRESHOLDS",
    );

    // Mixing -s spec with inline gate flags must fail with exit 2
    const conflictGate = await runCliProc({
      argv: ["gate", "-s", badSpecPath, "--pass", "0.9", "-i", "text"],
    });
    expect(conflictGate.exitCode).toBe(2);
    expect((JSON.parse(conflictGate.stderr) as { error: { code: string } }).error.code).toBe(
      "CONFLICTING_FLAGS",
    );
  });

  test("UT-10: gate 3-state exit codes (0/1/3), --allow choice gate, reverse scale, and multi-decision priority", async () => {
    let mockProb = 0.95;
    handler = () =>
      Response.json({
        model: "mock-jev",
        answers: { gate: { type: "noul", noul: mockProb } },
        usage: { input_tokens: 20, output_tokens: 5 },
      });

    // Forward pass (0), fail (1), uncertain (3)
    const passRes = await runCliProc({
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.15", "--base-url", serverUrl],
      stdin: "safe diff",
      env: { JEV_API_KEY: "k" },
    });
    expect(passRes.exitCode).toBe(0);
    expect(JSON.parse(passRes.stdout)).toEqual({
      type: "noul",
      probability: 0.95,
      gate: { verdict: "pass" },
    });

    mockProb = 0.08;
    const failRes = await runCliProc({
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.15", "--base-url", serverUrl],
      stdin: "bad diff",
      env: { JEV_API_KEY: "k" },
    });
    expect(failRes.exitCode).toBe(1);

    mockProb = 0.52;
    const uncRes = await runCliProc({
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.15", "--base-url", serverUrl],
      stdin: "borderline diff",
      env: { JEV_API_KEY: "k" },
    });
    expect(uncRes.exitCode).toBe(3);

    // Reverse scale (--pass-below / --fail-above)
    mockProb = 0.85;
    const revFail = await runCliProc({
      argv: ["gate", "Risk?", "--pass-below", "0.2", "--fail-above", "0.7", "--base-url", serverUrl],
      stdin: "risky",
      env: { JEV_API_KEY: "k" },
    });
    expect(revFail.exitCode).toBe(1);

    // Inline choice gate with -o and --allow + --min-confidence
    handler = () =>
      Response.json({
        model: "mock-jev",
        answers: {
          gate: {
            type: "choice",
            choice: "canary",
            probabilities: { canary: 0.65, hotfix: 0.35 },
            confidence: 0.55,
          },
        },
      });

    const allowUncertain = await runCliProc({
      argv: [
        "gate",
        "Track?",
        "-o",
        "canary=Gradual",
        "-o",
        "hotfix=Emergency",
        "--allow",
        "canary",
        "--min-confidence",
        "0.80",
        "-i",
        "minor fix",
        "--base-url",
        serverUrl,
      ],
      env: { JEV_API_KEY: "k" },
    });
    expect(allowUncertain.exitCode).toBe(3);

    // Multi-decision aggregation: 1 fail + 1 uncertain -> exit 1 (Fail > Uncertain)
    const specPath = join(workDir, "multi-gate.yaml");
    await Bun.write(
      specPath,
      `decisions:
  a:
    type: yesno
    prompt: "A?"
    gate: { pass: 0.9, fail: 0.2 }
  b:
    type: yesno
    prompt: "B?"
    gate: { pass: 0.9, fail: 0.2 }
`,
    );
    handler = () =>
      Response.json({
        model: "mock-jev",
        answers: {
          a: { type: "noul", noul: 0.5 },
          b: { type: "noul", noul: 0.1 },
        },
        usage: { input_tokens: 20, output_tokens: 5 },
      });

    const mixRes = await runCliProc({
      argv: ["gate", "-s", specPath, "--base-url", serverUrl],
      stdin: "hello",
      env: { JEV_API_KEY: "k" },
    });
    expect(mixRes.exitCode).toBe(1);
    const mixJson = JSON.parse(mixRes.stdout) as Record<string, { gate: { verdict: string } }>;
    expect(mixJson["a"]?.gate.verdict).toBe("uncertain");
    expect(mixJson["b"]?.gate.verdict).toBe("fail");
  });

  test("UT-11: run --jsonl streams 10 rows with 429 retry, 422 error isolation, and --dry-run sends 0 requests", async () => {
    const specPath = join(workDir, "batch.yaml");
    await Bun.write(
      specPath,
      `decisions:\n  ok:\n    type: yesno\n    prompt: "Is valid?"\n`,
    );

    // First verify --jsonl --dry-run fires 0 HTTP calls
    const dryBatch = await runCliProc({
      argv: ["run", "-s", specPath, "--jsonl", "--dry-run", "--base-url", serverUrl],
      stdin: `${JSON.stringify({ id: "d1", input: "one" })}\n${JSON.stringify({ id: "d2", input: "two" })}\n`,
      env: { JEV_API_KEY: "secret-batch-key" },
    });
    expect(dryBatch.exitCode).toBe(0);
    expect(calls).toHaveLength(0);
    expect(dryBatch.stdout).not.toContain("secret-batch-key");
    const dryRows = dryBatch.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string; dry_run: boolean });
    expect(dryRows).toHaveLength(2);
    expect(dryRows[0]?.dry_run).toBe(true);

    // Live JSONL batch with 422 isolation + 429 retry
    let sawRateLimitRow = false;
    handler = (call) => {
      const state = String(call.body["state"]);
      if (state === "trigger-422") {
        return new Response(JSON.stringify({ code: "context_length_exceeded" }), { status: 422 });
      }
      if (state === "trigger-429" && !sawRateLimitRow) {
        sawRateLimitRow = true;
        return new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });
      }
      return Response.json({
        model: "mock-jev",
        answers: { ok: { type: "noul", noul: 0.88 } },
        usage: { input_tokens: 15, output_tokens: 5 },
      });
    };

    const lines: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const input = i === 3 ? "trigger-422" : i === 6 ? "trigger-429" : `row-${i}`;
      lines.push(JSON.stringify({ id: `id-${i}`, input }));
    }

    const res = await runCliProc({
      argv: [
        "run",
        "-s",
        specPath,
        "--jsonl",
        "--concurrency",
        "4",
        "--base-url",
        serverUrl,
      ],
      stdin: lines.join("\n"),
      env: { JEV_API_KEY: "k" },
    });

    expect(res.exitCode).toBe(0);
    const outRows = res.stdout
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            id: string;
            results?: Record<string, unknown>;
            error?: { code: string };
          },
      );

    expect(outRows).toHaveLength(10);
    expect(outRows[2]?.id).toBe("id-3");
    expect(outRows[2]?.error?.code).toBe("context_length_exceeded");
    expect(outRows[5]?.id).toBe("id-6");
    expect(outRows[5]?.results?.["ok"]).toEqual({ type: "noul", probability: 0.88 });
    expect(sawRateLimitRow).toBe(true);
  });

  test("UT-12: config precedence (CLI > Profile > Spec > Env), --dry-run redaction, --stats, --with-meta, --raw", async () => {
    const cfgPath = join(workDir, "config.yaml");
    await Bun.write(
      cfgPath,
      `default_profile: custom
profiles:
  custom:
    provider: jev
    base_url: ${serverUrl}
    endpoint_path: /v1/custom
    api_key_env: CUSTOM_KEY
    model: prof-model
    extra_body:
      channel: alpha
    compat:
      image_encoding: data_url_array
      image_headers: {}
    limits:
      max_questions: 32
`,
    );

    // Spec with model: spec-model must NOT override Profile's prof-model when -P custom is used
    const specWithModel = join(workDir, "spec-model.yaml");
    await Bun.write(
      specWithModel,
      `model: spec-model\ndecisions:\n  q:\n    type: yesno\n    prompt: "Ok?"\n`,
    );
    const profPrecedence = await runCliProc({
      argv: ["run", "-s", specWithModel, "-P", "custom", "-i", "hi", "--dry-run"],
      env: { DECIDE_CLI_CONFIG: cfgPath, CUSTOM_KEY: "super-secret-token" },
    });
    expect(profPrecedence.exitCode).toBe(0);
    const profPreview = JSON.parse(profPrecedence.stdout) as {
      request: { body: { model: string } };
    };
    expect(profPreview.request.body.model).toBe("prof-model");

    // CLI flags beat Profile
    const dryRes = await runCliProc({
      argv: [
        "noul",
        "Test?",
        "-i",
        "hello",
        "--model",
        "cli-model",
        "--extra-body",
        '{"channel":"beta"}',
        "--dry-run",
      ],
      env: { DECIDE_CLI_CONFIG: cfgPath, CUSTOM_KEY: "super-secret-token" },
    });
    expect(dryRes.exitCode).toBe(0);
    expect(dryRes.stdout).not.toContain("super-secret-token");
    const preview = JSON.parse(dryRes.stdout) as {
      request: { url: string; headers: Record<string, string>; body: Record<string, unknown> };
    };
    expect(preview.request.url).toBe(`${serverUrl}/v1/custom`);
    expect(preview.request.headers["Authorization"]).toBe("Bearer [REDACTED]");
    expect(preview.request.body["model"]).toBe("cli-model");
    expect(preview.request.body["channel"]).toBe("beta");
    expect(calls).toHaveLength(0);

    // --stats writes to stderr; --with-meta & --raw preserve .probability
    handler = () =>
      Response.json({
        model: "prof-model",
        answers: { answer: { type: "noul", noul: 0.77 } },
        usage: { input_tokens: 55, output_tokens: 12 },
        latency_ms: 91,
      });

    const statsRes = await runCliProc({
      argv: ["yesno", "Test?", "-i", "hello", "--stats"],
      env: { DECIDE_CLI_CONFIG: cfgPath, CUSTOM_KEY: "super-secret-token" },
    });
    expect(statsRes.exitCode).toBe(0);
    expect(JSON.parse(statsRes.stdout)).toEqual({ type: "noul", probability: 0.77 });
    expect(statsRes.stderr).toContain("[stats]");
    expect(statsRes.stderr).toContain("in=55");

    const metaRes = await runCliProc({
      argv: ["yesno", "Test?", "-i", "hello", "--with-meta", "--raw"],
      env: { DECIDE_CLI_CONFIG: cfgPath, CUSTOM_KEY: "super-secret-token" },
    });
    expect(metaRes.exitCode).toBe(0);
    const withMeta = JSON.parse(metaRes.stdout) as {
      probability: number;
      _meta: { model: string; usage: { input_tokens: number } };
      _raw: { answers: { answer: { noul: number } } };
    };
    expect(withMeta.probability).toBe(0.77);
    expect(withMeta._meta.model).toBe("prof-model");
    expect(withMeta._meta.usage.input_tokens).toBe(55);
    expect(withMeta._raw.answers.answer.noul).toBe(0.77);
  });

  test("UT-13: init, validate, capabilities, schema, and diff (including all-error exit 4) work end-to-end", async () => {
    const cfgPath = join(workDir, "caps-config.yaml");
    await Bun.write(
      cfgPath,
      `profiles:
  tight:
    provider: jev
    base_url: ${serverUrl}
    api_key_env: JEV_API_KEY
    compat:
      image_encoding: data_url_array
      box_encoding: assets_ref
      image_headers: {}
    limits:
      max_questions: 16
      max_images: 2
`,
    );

    const initPath = join(workDir, "starter.yaml");
    const initRes = await runCliProc({ argv: ["init", initPath] });
    expect(initRes.exitCode).toBe(0);

    const valRes = await runCliProc({ argv: ["validate", "-s", initPath] });
    expect(valRes.exitCode).toBe(0);
    expect((JSON.parse(valRes.stdout) as { valid: boolean }).valid).toBe(true);

    // capabilities actually reflects active profile compat & limits
    const capRes = await runCliProc({
      argv: ["capabilities", "-P", "tight"],
      env: { DECIDE_CLI_CONFIG: cfgPath },
    });
    expect(capRes.exitCode).toBe(0);
    const caps = JSON.parse(capRes.stdout) as {
      profile: string;
      compat: { image_encoding: string; box_encoding: string };
      limits: { max_questions: number; max_images: number };
    };
    expect(caps.profile).toBe("tight");
    expect(caps.compat.image_encoding).toBe("data_url_array");
    expect(caps.compat.box_encoding).toBe("assets_ref");
    expect(caps.limits.max_questions).toBe(16);
    expect(caps.limits.max_images).toBe(2);

    for (const target of ["spec", "output", "config"]) {
      const schemaRes = await runCliProc({ argv: ["schema", target] });
      expect(schemaRes.exitCode).toBe(0);
      const schemaObj = JSON.parse(schemaRes.stdout) as {
        $schema?: string;
        type?: string;
        oneOf?: unknown;
        anyOf?: unknown;
      };
      expect(schemaObj.$schema).toBeDefined();
      expect(
        schemaObj.type !== undefined ||
          schemaObj.oneOf !== undefined ||
          schemaObj.anyOf !== undefined,
      ).toBe(true);
    }

    // diff with disagreement
    const dsPath = join(workDir, "eval.jsonl");
    await Bun.write(
      dsPath,
      `${JSON.stringify({ id: "1", input: "refund now" })}\n${JSON.stringify({ id: "2", input: "hello" })}\n`,
    );
    const diffSpec = join(workDir, "diff.yaml");
    await Bun.write(diffSpec, `decisions:\n  urg:\n    type: yesno\n    prompt: "Urgent?"\n`);

    handler = (call) => {
      const isModelA = call.body["model"] === "mA";
      const isRefund = call.body["state"] === "refund now";
      const prob = isRefund ? (isModelA ? 0.9 : 0.2) : 0.1;
      return Response.json({
        model: String(call.body["model"]),
        answers: { urg: { type: "noul", noul: prob } },
        usage: { input_tokens: 20, output_tokens: 4 },
        latency_ms: isModelA ? 100 : 50,
      });
    };

    const diffRes = await runCliProc({
      argv: ["diff", "-s", diffSpec, "-m", "mA,mB", "--dataset", dsPath, "--base-url", serverUrl],
      env: { JEV_API_KEY: "k" },
    });
    expect(diffRes.exitCode).toBe(0);
    const report = JSON.parse(diffRes.stdout) as {
      agreement_rate: number;
      disagreements: Array<{ id: string }>;
      errors: unknown[];
    };
    expect(report.agreement_rate).toBe(0.5);
    expect(report.disagreements).toHaveLength(1);
    expect(report.disagreements[0]?.id).toBe("1");
    expect(report.errors).toHaveLength(0);

    // diff when API key is missing MUST exit 4 and report null agreement_rate (not fake 100%)
    const failDiffRes = await runCliProc({
      argv: ["diff", "-s", diffSpec, "-m", "mA,mB", "--dataset", dsPath, "--base-url", serverUrl],
      env: {},
    });
    expect(failDiffRes.exitCode).toBe(4);
    const failReport = JSON.parse(failDiffRes.stdout) as {
      agreement_rate: number | null;
      compared_pairs: number;
      errors: Array<{ error: { code: string } }>;
    };
    expect(failReport.agreement_rate).toBeNull();
    expect(failReport.compared_pairs).toBe(0);
    expect(failReport.errors.length).toBeGreaterThan(0);
    expect(failReport.errors[0]?.error.code).toBe("MISSING_API_KEY");
  });
});
