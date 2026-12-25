import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const PROJECT_ROOT = join(import.meta.dir, "..");
const SOURCE_BUNDLE_PATH = join(PROJECT_ROOT, "dist", "decide.js");
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

interface RecordedCall {
  readonly auth: string | null;
  readonly body: {
    readonly model?: string;
    readonly state?: unknown;
    readonly questions: Record<string, { readonly type: string }>;
  };
}

let server: ReturnType<typeof Bun.serve>;
let serverUrl: string;
let isolatedDir: string;
let copiedBundlePath: string;
let pngPath: string;
let specPath: string;
let configPath: string;
let commentOnlyConfigPath: string;
let invalidYamlSpecPath: string;
let recordedCalls: RecordedCall[] = [];
let mockNoulProbability = 0.93;

beforeAll(async () => {
  const exists = await Bun.file(SOURCE_BUNDLE_PATH).exists();
  if (!exists) {
    throw new Error(
      `Built bundle not found at ${SOURCE_BUNDLE_PATH}. Run 'bun run build' before running bundle.test.ts.`,
    );
  }

  // Copy bundle into an isolated temp directory with NO node_modules anywhere in its ancestor chain
  isolatedDir = await mkdtemp(join(tmpdir(), "decide-bundle-isolated-"));
  copiedBundlePath = join(isolatedDir, "decide.js");
  await copyFile(SOURCE_BUNDLE_PATH, copiedBundlePath);
  await chmod(copiedBundlePath, 0o755);
  await writeFile(join(isolatedDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

  // Plant trap .env to prove the CLI does not implicitly autoload dotenv files from cwd
  await writeFile(join(isolatedDir, ".env"), "JEV_API_KEY=TRAP_DOTENV_KEY_MUST_NOT_LOAD\n", "utf8");

  pngPath = join(isolatedDir, "sample.png");
  await writeFile(pngPath, TINY_PNG_BYTES);

  specPath = join(isolatedDir, "multi.yaml");
  await writeFile(
    specPath,
    `decisions:
  urg:
    type: yesno
    prompt: "Urgent?"
  team:
    type: choice
    prompt: "Team?"
    options: { a: "First", b: "Second" }
`,
    "utf8",
  );

  invalidYamlSpecPath = join(isolatedDir, "broken.yaml");
  await writeFile(invalidYamlSpecPath, "decisions:\n  bad: [unterminated\n", "utf8");

  commentOnlyConfigPath = join(isolatedDir, "comment-only.yaml");
  await writeFile(commentOnlyConfigPath, "# Comment-only config must not fail schema validation\n", "utf8");

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as RecordedCall["body"];
      recordedCalls.push({
        auth: req.headers.get("authorization"),
        body,
      });
      const answers: Record<string, unknown> = {};
      for (const [k, q] of Object.entries(body.questions)) {
        if (q.type === "noul") answers[k] = { type: "noul", noul: mockNoulProbability };
        if (q.type === "choice")
          answers[k] = {
            type: "choice",
            choice: "a",
            probabilities: { a: 0.9, b: 0.1 },
            confidence: 0.8,
          };
        if (q.type === "score")
          answers[k] = {
            type: "score",
            score: 1.5,
            probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 },
            confidence: 0.7,
          };
        if (q.type === "box")
          answers[k] = {
            type: "box",
            box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.6 },
            confidence: null,
          };
      }
      return Response.json({
        model: body.model ?? "bundle-mock",
        answers,
        usage: { input_tokens: 40, output_tokens: 15 },
        latency_ms: 12,
      });
    },
  });
  serverUrl = `http://127.0.0.1:${server.port}`;

  configPath = join(isolatedDir, "config.yaml");
  await writeFile(
    configPath,
    `default_profile: local-mock
profiles:
  local-mock:
    provider: jev
    base_url: ${serverUrl}
    api_key_env: MOCK_DECIDE_KEY
    model: mock-profile-model
`,
    "utf8",
  );
});

afterAll(async () => {
  server.stop(true);
  await rm(isolatedDir, { recursive: true, force: true });
});

beforeEach(() => {
  recordedCalls = [];
  mockNoulProbability = 0.93;
});

async function runBundle(args: {
  readonly runtime: "node" | "bun" | "direct";
  readonly argv: readonly string[];
  readonly stdin?: string;
  readonly env?: Record<string, string>;
}) {
  const cmd =
    args.runtime === "node"
      ? ["node", copiedBundlePath, ...args.argv]
      : args.runtime === "bun"
        ? [process.execPath, copiedBundlePath, ...args.argv]
        : [copiedBundlePath, ...args.argv];
  const proc = Bun.spawn(cmd, {
    cwd: isolatedDir,
    stdin: args.stdin !== undefined ? new TextEncoder().encode(args.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: isolatedDir,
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

describe("UT-15: Single-file bundle isolation & Node.js / Bun compatibility", () => {
  test("bundle has node shebang, zero external runtime imports, and matches package.json version", async () => {
    const text = await Bun.file(copiedBundlePath).text();
    expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);

    const staticExternalImports = [
      ...text.matchAll(/\bimport(?:\s+[^;"']+\s+from)?\s*["']([^"']+)["']/g),
    ]
      .map((m) => m[1] ?? "")
      .filter((spec) => !spec.startsWith("node:"));
    expect(staticExternalImports).toEqual([]);

    const dynamicExternalImports = [...text.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)]
      .map((m) => m[1] ?? "")
      .filter((spec) => !spec.startsWith("node:"));
    expect(dynamicExternalImports).toEqual([]);

    const verNode = await runBundle({ runtime: "node", argv: ["--version"] });
    expect(verNode.exitCode).toBe(0);
    expect(verNode.stdout.trim()).toBe(pkg.version);
  });

  test("runs full CLI suite & failure paths under truly isolated Node.js, Bun, and direct shebang", async () => {
    const help = await runBundle({ runtime: "node", argv: ["--help"] });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("PRIMITIVES");

    // Must not autoload cwd .env
    const missingKey = await runBundle({
      runtime: "node",
      argv: ["yesno", "Ok?", "-i", "hello", "--base-url", serverUrl],
    });
    expect(missingKey.exitCode).toBe(4);
    expect((JSON.parse(missingKey.stderr) as { error: { code: string } }).error.code).toBe(
      "MISSING_API_KEY",
    );

    // Comment-only config.yaml must not fail schema validation
    const commentCfgRes = await runBundle({
      runtime: "node",
      argv: ["yesno", "Ok?", "-i", "hello", "--base-url", serverUrl],
      env: { DECIDE_CLI_CONFIG: commentOnlyConfigPath, JEV_API_KEY: "comment-cfg-key" },
    });
    expect(commentCfgRes.exitCode).toBe(0);
    expect(recordedCalls.at(-1)?.auth).toBe("Bearer comment-cfg-key");

    const env = { JEV_API_KEY: "valid-key" };

    // Piped stdin + YAML profile config under Node.js (assert exact wire payload & auth)
    const pipedProfile = await runBundle({
      runtime: "node",
      argv: ["yesno", "Ok?"],
      stdin: "piped text from stdin",
      env: { DECIDE_CLI_CONFIG: configPath, MOCK_DECIDE_KEY: "k-from-env" },
    });
    expect(pipedProfile.exitCode).toBe(0);
    expect(JSON.parse(pipedProfile.stdout)).toEqual({ type: "noul", probability: 0.93 });
    expect(recordedCalls.at(-1)?.auth).toBe("Bearer k-from-env");
    expect(recordedCalls.at(-1)?.body.model).toBe("mock-profile-model");
    expect(recordedCalls.at(-1)?.body.state).toBe("piped text from stdin");

    // Primitives & run under Node.js
    const val = await runBundle({ runtime: "node", argv: ["validate", "-s", specPath], env });
    expect(val.exitCode).toBe(0);
    expect((JSON.parse(val.stdout) as { valid: boolean }).valid).toBe(true);

    const ch = await runBundle({
      runtime: "node",
      argv: ["choice", "Pick?", "-o", "a=First", "-o", "b=Second", "-i", "hello", "--base-url", serverUrl],
      env,
    });
    expect(ch.exitCode).toBe(0);
    expect(JSON.parse(ch.stdout)).toEqual({
      type: "choice",
      winner: "a",
      distribution: { a: 0.9, b: 0.1 },
      confidence: 0.8,
    });

    const sc = await runBundle({
      runtime: "node",
      argv: ["score", "Rate?", "-l", "low", "-l", "mid", "-l", "high", "-i", "hello", "--base-url", serverUrl],
      env,
    });
    expect(sc.exitCode).toBe(0);
    expect(JSON.parse(sc.stdout)).toEqual({
      type: "score",
      score: 1.5,
      max: 2,
      distribution: { "0": 0.1, "1": 0.3, "2": 0.6 },
      legend: { "0": "low", "1": "mid", "2": "high" },
      confidence: 0.7,
    });

    const bx = await runBundle({
      runtime: "node",
      argv: ["box", "target object", "-f", pngPath, "--base-url", serverUrl],
      env,
    });
    expect(bx.exitCode).toBe(0);
    expect(JSON.parse(bx.stdout)).toEqual({
      type: "box",
      boxes: [{ x_min: 0.2, y_min: 0.1, x_max: 0.6, y_max: 0.5 }],
    });

    // JSONL streaming under Node.js
    const jsonlRes = await runBundle({
      runtime: "node",
      argv: ["run", "-s", specPath, "--jsonl", "--concurrency", "2", "--base-url", serverUrl],
      stdin: '{"id":"r1","input":"first"}\n{"id":"r2","input":"second"}\n',
      env,
    });
    expect(jsonlRes.exitCode).toBe(0);
    const jsonlRows = jsonlRes.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; results: { urg: { probability: number } } });
    expect(jsonlRows.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(jsonlRows[0]?.results.urg.probability).toBe(0.93);

    // Gate 3-state exit codes (0=pass, 3=uncertain, 1=fail) under Node.js
    const gatePass = await runBundle({
      runtime: "node",
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.20", "-i", "hello", "--base-url", serverUrl],
      env,
    });
    expect(gatePass.exitCode).toBe(0);

    mockNoulProbability = 0.55;
    const gateUncertain = await runBundle({
      runtime: "node",
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.20", "-i", "hello", "--base-url", serverUrl],
      env,
    });
    expect(gateUncertain.exitCode).toBe(3);

    mockNoulProbability = 0.12;
    const gateFail = await runBundle({
      runtime: "node",
      argv: ["gate", "Safe?", "--pass", "0.90", "--fail", "0.20", "-i", "hello", "--base-url", serverUrl],
      env,
    });
    expect(gateFail.exitCode).toBe(1);
    mockNoulProbability = 0.93;

    // Node.js FS / YAML error paths (init EEXIST, ENOENT spec, EISDIR input, invalid YAML)
    const initCreated = await runBundle({ runtime: "node", argv: ["init", "starter.yaml"] });
    expect(initCreated.exitCode).toBe(0);
    const initExists = await runBundle({ runtime: "node", argv: ["init", "starter.yaml"] });
    expect(initExists.exitCode).toBe(2);
    expect((JSON.parse(initExists.stderr) as { error: { code: string } }).error.code).toBe("FILE_EXISTS");

    const missingSpec = await runBundle({ runtime: "node", argv: ["validate", "-s", "does-not-exist.yaml"] });
    expect(missingSpec.exitCode).toBe(2);
    expect((JSON.parse(missingSpec.stderr) as { error: { code: string } }).error.code).toBe(
      "SPEC_FILE_NOT_FOUND",
    );

    const dirInput = await runBundle({
      runtime: "node",
      argv: ["yesno", "Ok?", "-i", `@${isolatedDir}`, "--base-url", serverUrl],
      env,
    });
    expect(dirInput.exitCode).toBe(2);
    expect((JSON.parse(dirInput.stderr) as { error: { code: string } }).error.code).toBe(
      "INPUT_FILE_UNREADABLE",
    );

    const badYaml = await runBundle({ runtime: "node", argv: ["validate", "-s", invalidYamlSpecPath] });
    expect(badYaml.exitCode).toBe(2);
    expect((JSON.parse(badYaml.stderr) as { error: { code: string } }).error.code).toBe(
      "INVALID_SPEC_YAML",
    );

    // Explicit Bun runtime + direct executable shebang verification
    const bunRes = await runBundle({
      runtime: "bun",
      argv: ["yesno", "Ok?", "-i", "from-bun", "--base-url", serverUrl],
      env,
    });
    expect(bunRes.exitCode).toBe(0);
    expect(JSON.parse(bunRes.stdout)).toEqual({ type: "noul", probability: 0.93 });
    expect(recordedCalls.at(-1)?.body.state).toBe("from-bun");

    const directRes = await runBundle({
      runtime: "direct",
      argv: ["yesno", "Ok?", "-i", "from-shebang", "--base-url", serverUrl],
      env,
    });
    expect(directRes.exitCode).toBe(0);
    expect(JSON.parse(directRes.stdout)).toEqual({ type: "noul", probability: 0.93 });
    expect(recordedCalls.at(-1)?.body.state).toBe("from-shebang");
  });
});
