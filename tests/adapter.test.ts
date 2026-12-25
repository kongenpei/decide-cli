import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, resolveRequestUrl } from "../src/config.ts";
import { readMediaFiles } from "../src/io.ts";
import { GeminiAdapter } from "../src/providers/gemini.ts";
import { JevAdapter } from "../src/providers/jev.ts";
import { executeCanonicalRequest } from "../src/runner.ts";
import { normalizeCompat } from "../src/schemas.ts";
import {
  CliError,
  EXIT_CODE,
  type CanonicalRequest,
  type ExitCode,
  type ResolvedConfig,
} from "../src/types.ts";

interface CapturedRequest {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const DEFAULT_RESPONSE_FACTORY = () =>
  Response.json({
    model: "mock-model",
    answers: {
      q1: { type: "noul", noul: 0.91 },
    },
    usage: { input_tokens: 42, output_tokens: 12 },
    latency_ms: 88,
  });

let server: ReturnType<typeof Bun.serve>;
let serverUrl: string;
let captured: CapturedRequest[] = [];
let nextResponseFactory: (req: CapturedRequest) => Response = DEFAULT_RESPONSE_FACTORY;

let workDir: string;
let pngPath: string;
let jpgPath: string;
let pdfPath: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "decide-adapter-test-"));
  pngPath = join(workDir, "tiny.png");
  jpgPath = join(workDir, "tiny.jpg");
  pdfPath = join(workDir, "doc.pdf");
  await Bun.write(pngPath, TINY_PNG_BYTES);
  await Bun.write(jpgPath, TINY_PNG_BYTES);
  await Bun.write(pdfPath, "%PDF-1.4\n%%EOF\n");

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const body = (await req.json()) as Record<string, unknown>;
      const record: CapturedRequest = { path: url.pathname, headers, body };
      captured.push(record);
      return nextResponseFactory(record);
    },
  });
  serverUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server.stop(true);
  await rm(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  captured = [];
  nextResponseFactory = DEFAULT_RESPONSE_FACTORY;
});

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  const base = resolveConfig({
    overrides: {
      provider: "jev",
      baseUrl: serverUrl,
      apiKey: "test-secret-key",
      model: "jev-test",
    },
    configFile: undefined,
    env: {},
  });
  return { ...base, ...overrides };
}

async function expectCliError(
  fn: () => Promise<unknown>,
  expected: { readonly exitCode: ExitCode; readonly code: string; readonly hintIncludes?: string },
): Promise<CliError> {
  try {
    await fn();
    expect.unreachable(`Expected CliError(${expected.code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    const cliErr = err as CliError;
    expect(cliErr.exitCode).toBe(expected.exitCode);
    expect(cliErr.payload.code).toBe(expected.code);
    if (expected.hintIncludes !== undefined) {
      expect(cliErr.payload.hint ?? "").toContain(expected.hintIncludes);
    }
    return cliErr;
  }
}

describe("JevAdapter protocol & compat knobs", () => {
  const adapter = new JevAdapter();

  test("UT-02/03/04: translates yesno, choice, score wire payloads and normalizes response", async () => {
    nextResponseFactory = () =>
      Response.json({
        model: "jev-test",
        answers: {
          refund: { type: "noul", noul: 0.96 },
          queue: {
            type: "choice",
            choice: "billing",
            probabilities: { billing: 0.9, other: 0.1 },
            confidence: 0.8,
          },
          urgency: {
            type: "score",
            score: 1.75,
            probabilities: { "0": 0.05, "1": 0.15, "2": 0.8 },
            confidence: 0.85,
            // Omit legend to also verify client-side fallback legend generation
          },
        },
        usage: { prompt_tokens: 95, completion_tokens: 197 },
      });

    const req: CanonicalRequest = {
      state: { kind: "text", value: "Charged twice, refund today!" },
      files: [],
      decisions: {
        refund: { type: "yesno", prompt: "Asking for refund?" },
        queue: {
          type: "choice",
          prompt: "Which team?",
          options: { billing: "Payments", other: "Other" },
        },
        urgency: {
          type: "score",
          prompt: "Urgency?",
          levels: ["low", "med", "high"],
        },
      },
    };

    const config = makeConfig({ extraBody: { service: "canary" } });
    const out = await adapter.execute(req, config);

    expect(captured).toHaveLength(1);
    const wire = captured[0]!;
    expect(wire.path).toBe("/v1/systemone");
    expect(wire.headers["authorization"]).toBe("Bearer test-secret-key");
    expect(wire.body["service"]).toBe("canary");
    expect(wire.body["model"]).toBe("jev-test");
    expect(wire.body["max_tokens"]).toBeUndefined();
    expect(wire.body["questions"]).toEqual({
      refund: { type: "noul", instructions: "Asking for refund?" },
      queue: {
        type: "choice",
        instructions: "Which team?",
        criteria: { billing: "Payments", other: "Other" },
      },
      urgency: {
        type: "score",
        instructions: "Urgency?",
        criteria: ["low", "med", "high"],
      },
    });

    expect(out.answers["refund"]).toMatchObject({ type: "noul", probability: 0.96 });
    expect("confidence" in (out.answers["refund"] ?? {})).toBe(false);
    expect(out.answers["queue"]).toEqual({
      type: "choice",
      winner: "billing",
      distribution: { billing: 0.9, other: 0.1 },
      confidence: 0.8,
    });
    expect(out.answers["urgency"]).toEqual({
      type: "score",
      score: 1.75,
      max: 2,
      distribution: { "0": 0.05, "1": 0.15, "2": 0.8 },
      legend: { "0": "low", "1": "med", "2": "high" },
      confidence: 0.85,
    });
    expect(out.meta.usage).toEqual({ input_tokens: 95, output_tokens: 197 });
    expect(out.meta.latency_ms).toBeGreaterThanOrEqual(0);
  });

  test("UT-05: compat.image_encoding toggles state_parts + Danger-Zone vs data_url_array + empty headers", async () => {
    const files = await readMediaFiles([pngPath]);
    const req: CanonicalRequest = {
      state: { kind: "text", value: "Check image quality" },
      files,
      decisions: { clear: { type: "yesno", prompt: "Is image sharp?" } },
    };

    const prepDefault = adapter.prepareRequest(req, makeConfig());
    expect(prepDefault.headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
    expect(prepDefault.body["state"]).toEqual([
      { type: "text", text: "Check image quality" },
      { type: "image", mime_type: "image/png", data: files[0]!.rawBase64 },
    ]);
    expect(prepDefault.body["images"]).toBeUndefined();

    const compatCfg = makeConfig({
      compat: normalizeCompat({
        image_encoding: "data_url_array",
        image_headers: {},
      }),
    });
    const prepCompat = adapter.prepareRequest(req, compatCfg);
    expect(prepCompat.headers["TypeSafe-Danger-Zone-Images"]).toBeUndefined();
    expect(prepCompat.body["state"]).toBe("Check image quality");
    expect(prepCompat.body["images"]).toEqual([`data:image/png;base64,${files[0]!.rawBase64}`]);
  });

  test("UT-06: compat.box_encoding=assets_ref handles raw base64, preserves existing keys & non-object state, handles box=null", async () => {
    nextResponseFactory = () =>
      Response.json({
        model: "jev-test",
        answers: {
          target: {
            type: "box",
            box: { top: 0.2, bottom: 0.8, left: 0.1, right: 0.9 },
            confidence: null,
          },
        },
        usage: { input_tokens: 200, output_tokens: 24 },
      });

    const files = await readMediaFiles([jpgPath]);
    const cfg = makeConfig({
      compat: normalizeCompat({
        box_encoding: "assets_ref",
        image_headers: {},
      }),
    });

    // Prompt containing backticks around a UI label must STILL get `in \`photo\`` appended
    const out = await adapter.execute(
      {
        state: { kind: "text", value: "" },
        files,
        decisions: { target: { type: "box", prompt: "the `Submit` button" } },
      },
      cfg,
    );

    expect(captured).toHaveLength(1);
    const wire = captured[0]!;
    expect(wire.headers["typesafe-danger-zone-images"]).toBeUndefined();
    expect(wire.body["state"]).toEqual({ photo: "asset_0" });
    const assets = wire.body["assets"] as Record<string, Record<string, unknown>>;
    expect(assets["asset_0"]).toEqual({
      type: "image",
      format: "jpeg",
      data_base64: files[0]!.rawBase64,
    });
    const q = (wire.body["questions"] as Record<string, Record<string, unknown>>)["target"];
    expect(q?.["instructions"]).toBe("the `Submit` button in `photo`");
    expect(out.answers["target"]).toMatchObject({
      type: "box",
      boxes: [{ x_min: 0.1, y_min: 0.2, x_max: 0.9, y_max: 0.8 }],
    });

    // Existing `photo` key in JSON state must NOT be overwritten
    const collisionPrep = adapter.prepareRequest(
      {
        state: { kind: "json", value: { photo: "user-metadata-value" } },
        files,
        decisions: { target: { type: "box", prompt: "the mug" } },
      },
      cfg,
    );
    expect(collisionPrep.body["state"]).toEqual({
      photo: "user-metadata-value",
      _asset_photo_1: "asset_0",
    });
    const collisionQ = (collisionPrep.body["questions"] as Record<string, Record<string, unknown>>)[
      "target"
    ];
    expect(collisionQ?.["instructions"]).toBe("the mug in `_asset_photo_1`");

    // Non-object JSON state (array) must be preserved, not dropped
    const arrPrep = adapter.prepareRequest(
      {
        state: { kind: "json", value: ["step1", "step2"] },
        files,
        decisions: { target: { type: "box", prompt: "the mug" } },
      },
      cfg,
    );
    expect(arrPrep.body["state"]).toEqual({ input: ["step1", "step2"], photo: "asset_0" });

    // Upstream box: null normalizes cleanly to boxes: []
    nextResponseFactory = () =>
      Response.json({
        model: "jev-test",
        answers: { target: { type: "box", box: null, confidence: null } },
      });
    const emptyBoxOut = await adapter.execute(
      {
        state: { kind: "text", value: "" },
        files,
        decisions: { target: { type: "box", prompt: "missing item" } },
      },
      cfg,
    );
    expect(emptyBoxOut.answers["target"]).toEqual({ type: "box", boxes: [] });
  });

  test("UT-07: compat.noul_criteria switches between criteria_object and inline_instructions", () => {
    const req: CanonicalRequest = {
      state: { kind: "text", value: "Box had a dent" },
      files: [],
      decisions: {
        damaged: {
          type: "yesno",
          prompt: "Is product damaged?",
          yes: "Cracked or broken product",
          no: "Only outer box scuff",
        },
      },
    };

    const objPrep = adapter.prepareRequest(
      req,
      makeConfig({ compat: normalizeCompat({ noul_criteria: "criteria_object" }) }),
    );
    const qObj = (objPrep.body["questions"] as Record<string, Record<string, unknown>>)["damaged"];
    expect(qObj?.["criteria"]).toEqual({
      true: "Cracked or broken product",
      false: "Only outer box scuff",
    });

    const inlinePrep = adapter.prepareRequest(
      req,
      makeConfig({ compat: normalizeCompat({ noul_criteria: "inline_instructions" }) }),
    );
    const qInline = (inlinePrep.body["questions"] as Record<string, Record<string, unknown>>)[
      "damaged"
    ];
    expect(qInline?.["criteria"]).toBeUndefined();
    expect(qInline?.["instructions"]).toBe(
      "Is product damaged?\n- Yes: Cracked or broken product\n- No: Only outer box scuff",
    );
  });

  test("UT-08: executeCanonicalRequest fails fast (exit 4) with 0 HTTP requests on limits violations", async () => {
    const pngFiles = await readMediaFiles([pngPath]);
    const pdfFiles = await readMediaFiles([pdfPath]);

    const cfg = makeConfig({
      compat: normalizeCompat({
        image_encoding: "data_url_array",
        box_encoding: "assets_ref",
        image_headers: {},
      }),
      limits: {
        max_questions: 2,
        max_images: 1,
        max_image_base64_mb: 0.00001,
        allowed_modalities: ["text", "json", "image/png", "image/jpeg", "image/webp"],
      },
    });

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: pdfFiles,
            decisions: { q: { type: "yesno", prompt: "ok?" } },
          },
          config: cfg,
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "UNSUPPORTED_MODALITY" },
    );

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: [],
            decisions: {
              q1: { type: "yesno", prompt: "1" },
              q2: { type: "yesno", prompt: "2" },
              q3: { type: "yesno", prompt: "3" },
            },
          },
          config: cfg,
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "MAX_QUESTIONS_EXCEEDED" },
    );

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: pngFiles,
            decisions: { q: { type: "yesno", prompt: "ok?" } },
          },
          config: cfg,
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "IMAGE_SIZE_EXCEEDED" },
    );

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: [...pngFiles, ...pngFiles],
            decisions: { q: { type: "yesno", prompt: "ok?" } },
          },
          config: makeConfig({ limits: { max_images: 1 } }),
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "MAX_IMAGES_EXCEEDED" },
    );

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: [],
            decisions: {
              q: {
                type: "yesno",
                prompt: "ok?",
                gate: { kind: "forward", pass: 0.8, min_confidence: 0.7 },
              },
            },
          },
          config: makeConfig(),
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "UNSUPPORTED_CAPABILITY" },
    );

    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "hi" },
            files: pngFiles,
            decisions: {
              q1: { type: "yesno", prompt: "ok?" },
              q2: { type: "box", prompt: "target" },
            },
          },
          config: makeConfig({
            compat: normalizeCompat({ box_encoding: "assets_ref" }),
          }),
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "MIXED_IMAGE_ENCODING_CONFLICT" },
    );

    // Proven end-to-end through executeCanonicalRequest: zero HTTP requests fired
    expect(captured).toHaveLength(0);
  });

  test("maps HTTP 422, 429 with Retry-After, auth_header styles, and rejects max_tokens", async () => {
    nextResponseFactory = () =>
      new Response(JSON.stringify({ code: "context_length_exceeded", message: "too long" }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      });

    const req: CanonicalRequest = {
      state: { kind: "text", value: "x" },
      files: [],
      decisions: { q: { type: "yesno", prompt: "ok?" } },
    };

    await expectCliError(() => adapter.execute(req, makeConfig()), {
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      code: "context_length_exceeded",
    });

    nextResponseFactory = () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "7" },
      });

    const rlErr = await expectCliError(() => adapter.execute(req, makeConfig()), {
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      code: "RATE_LIMITED",
    });
    expect(rlErr.payload.retry_after).toBe(7);

    // auth_header: x-goog-api-key + user header override case-insensitively
    const prep = adapter.prepareRequest(
      req,
      makeConfig({
        authHeader: "x-goog-api-key",
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
    expect(prep.headers["x-goog-api-key"]).toBe("test-secret-key");
    expect(prep.headers["Authorization"]).toBeUndefined();
    expect(prep.headers["Content-Type"]).toBeUndefined();
    expect(prep.headers["content-type"]).toBe("application/json; charset=utf-8");

    // Rejects max_tokens in extraBody
    expect(() => adapter.prepareRequest(req, makeConfig({ extraBody: { max_tokens: 100 } }))).toThrow(
      CliError,
    );
  });

  test("URL resolution handles trailing/leading slashes and explicit endpoint override", () => {
    expect(
      resolveRequestUrl({
        baseUrl: "https://api.example.com///",
        endpointPath: "///v1/decisions",
      }),
    ).toBe("https://api.example.com/v1/decisions");

    expect(
      resolveRequestUrl({
        baseUrl: "https://api.example.com",
        endpointPath: "/v1/systemone",
        explicitEndpoint: "https://proxy.example.com/custom/path",
      }),
    ).toBe("https://proxy.example.com/custom/path");
  });
});

describe("GeminiAdapter protocol, multimodal inputs, and config isolation", () => {
  function makeGeminiConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
    const base = resolveConfig({
      overrides: {
        provider: "gemini",
        baseUrl: serverUrl,
        apiKey: "gemini-test-key",
        model: "gemini-decision-2",
      },
      configFile: undefined,
      env: {},
    });
    return { ...base, ...overrides };
  }

  test("translates yesno (with inlined yes/no), choice, and score to Gemini wire format and preserves noul confidence", async () => {
    nextResponseFactory = () =>
      Response.json({
        answers: {
          refund: { type: "noul", noul: 0.96, confidence: 0.96 },
          queue: {
            type: "choice",
            choice: "billing",
            probabilities: { billing: 0.91, shipping: 0.09 },
            confidence: 0.91,
          },
          urgency: {
            type: "score",
            score: 1.7,
            probabilities: { "0": 0.05, "1": 0.2, "2": 0.75 },
            legend: { "0": "Low", "1": "Medium", "2": "High" },
            confidence: 0.75,
          },
        },
        usage: {
          total_tokens: 180,
          total_input_tokens: 180,
          total_output_tokens: 0,
        },
      });

    const adapter = new GeminiAdapter();
    const res = await adapter.execute(
      {
        state: { kind: "text", value: "Charged twice, refund today" },
        files: [],
        decisions: {
          refund: {
            type: "yesno",
            prompt: "Requests refund?",
            yes: "Explicitly asks for money back",
            no: "No refund request",
          },
          queue: {
            type: "choice",
            prompt: "Queue?",
            options: { billing: "Payments", shipping: "Delivery" },
          },
          urgency: {
            type: "score",
            prompt: "Urgency?",
            levels: ["Low", "Medium", "High"],
          },
        },
      },
      makeGeminiConfig(),
    );

    expect(captured).toHaveLength(1);
    const wire = captured[0];
    expect(wire?.path).toBe("/v1beta/decisions");
    expect(wire?.headers["x-goog-api-key"]).toBe("gemini-test-key");
    expect(wire?.headers["authorization"]).toBeUndefined();
    expect(wire?.body["model"]).toBe("gemini-decision-2");
    expect(wire?.body["input"]).toBe("Charged twice, refund today");
    expect(wire?.body["state"]).toBeUndefined();

    const qs = wire?.body["questions"] as Record<string, Record<string, unknown>>;
    expect(qs["refund"]?.["type"]).toBe("noul");
    expect(qs["refund"]?.["criteria"]).toBeUndefined();
    expect(String(qs["refund"]?.["instructions"])).toContain("Yes: Explicitly asks for money back");
    expect(String(qs["refund"]?.["instructions"])).toContain("No: No refund request");
    expect(qs["queue"]).toEqual({
      type: "choice",
      instructions: "Queue?",
      criteria: { billing: "Payments", shipping: "Delivery" },
    });
    expect(qs["urgency"]).toEqual({
      type: "score",
      instructions: "Urgency?",
      criteria: ["Low", "Medium", "High"],
    });

    expect(res.answers["refund"]?.type).toBe("noul");
    if (res.answers["refund"]?.type === "noul") {
      expect(Number(res.answers["refund"].probability)).toBe(0.96);
      expect(res.answers["refund"].confidence).toBe(0.96);
    }
    expect(res.answers["queue"]).toEqual({
      type: "choice",
      winner: "billing",
      distribution: { billing: 0.91, shipping: 0.09 },
      confidence: 0.91,
    });
    expect(res.answers["urgency"]).toEqual({
      type: "score",
      score: 1.7,
      max: 2,
      distribution: { "0": 0.05, "1": 0.2, "2": 0.75 },
      legend: { "0": "Low", "1": "Medium", "2": "High" },
      confidence: 0.75,
    });
    expect(res.meta.usage).toEqual({ input_tokens: 180, output_tokens: 0 });
  });

  test("encodes multimodal image + PDF inputs and omits empty text part for media-only requests", async () => {
    const adapter = new GeminiAdapter();
    const files = await readMediaFiles([pngPath, pdfPath]);

    const withText = adapter.prepareRequest(
      {
        state: { kind: "text", value: "Inspect attachments" },
        files,
        decisions: { ok: { type: "yesno", prompt: "Valid?" } },
      },
      makeGeminiConfig(),
    );
    expect(withText.body["input"]).toEqual([
      { type: "text", text: "Inspect attachments" },
      { type: "image", data: files[0]?.rawBase64, mime_type: "image/png" },
      { type: "document", data: files[1]?.rawBase64, mime_type: "application/pdf" },
    ]);

    const mediaOnly = adapter.prepareRequest(
      {
        state: { kind: "text", value: "" },
        files: files.slice(0, 1),
        decisions: { ok: { type: "yesno", prompt: "Dark image?" } },
      },
      makeGeminiConfig(),
    );
    expect(mediaOnly.body["input"]).toEqual([
      { type: "image", data: files[0]?.rawBase64, mime_type: "image/png" },
    ]);

    // Audio, video, and JSON state encoding + unsupported MIME rejection
    const audioVideoPrepared = adapter.prepareRequest(
      {
        state: { kind: "json", value: { ticket_id: 42, urgent: true } },
        files: [
          {
            path: "/tmp/a.mp3",
            mimeType: "audio/mpeg",
            byteSize: 4,
            estimatedBase64Bytes: 8,
            rawBase64: "AAAA",
            base64Bytes: 4,
          },
          {
            path: "/tmp/v.mp4",
            mimeType: "video/mp4",
            byteSize: 4,
            estimatedBase64Bytes: 8,
            rawBase64: "BBBB",
            base64Bytes: 4,
          },
        ],
        decisions: { ok: { type: "yesno", prompt: "Valid?" } },
      },
      makeGeminiConfig(),
    );
    expect(audioVideoPrepared.body["input"]).toEqual([
      { type: "text", text: '{"ticket_id":42,"urgent":true}' },
      { type: "audio", data: "AAAA", mime_type: "audio/mpeg" },
      { type: "video", data: "BBBB", mime_type: "video/mp4" },
    ]);

    expect(() =>
      adapter.prepareRequest(
        {
          state: { kind: "text", value: "x" },
          files: [
            {
              path: "/tmp/a.bin",
              mimeType: "application/octet-stream",
              byteSize: 4,
              estimatedBase64Bytes: 8,
              rawBase64: "AAAA",
              base64Bytes: 4,
            },
          ],
          decisions: { ok: { type: "yesno", prompt: "Valid?" } },
        },
        makeGeminiConfig(),
      ),
    ).toThrow(CliError);
  });

  test("enforces Gemini capabilities (rejects box with 0 HTTP calls; allows noul min_confidence gate) and isolates -p gemini from JEV default_profile", async () => {
    const files = await readMediaFiles([pngPath]);
    await expectCliError(
      () =>
        executeCanonicalRequest({
          request: {
            state: { kind: "text", value: "" },
            files,
            decisions: { target: { type: "box", prompt: "logo" } },
          },
          config: makeGeminiConfig(),
          dryRun: false,
        }),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "UNSUPPORTED_PRIMITIVE" },
    );
    expect(captured.length).toBe(0);

    // Gemini supports noul confidence, so min_confidence gate evaluates cleanly
    nextResponseFactory = () =>
      Response.json({
        answers: { safe: { type: "noul", noul: 0.92, confidence: 0.65 } },
        usage: { total_input_tokens: 50, total_output_tokens: 0 },
      });

    const outcome = await executeCanonicalRequest({
      request: {
        state: { kind: "text", value: "test" },
        files: [],
        decisions: {
          safe: {
            type: "yesno",
            prompt: "Safe?",
            gate: { kind: "forward", pass: 0.85, fail: 0.2, min_confidence: 0.8 },
          },
        },
      },
      config: makeGeminiConfig(),
      dryRun: false,
    });
    expect(outcome.kind).toBe("result");
    if (outcome.kind === "result") {
      expect(outcome.value.answers["safe"]?.gate?.verdict).toBe("uncertain");
    }

    // Explicit -p gemini must NOT inherit a default_profile or DECIDE_PROFILE configured for provider: jev
    const jevConfigFile = {
      default_profile: "jev-default",
      profiles: {
        "jev-default": {
          provider: "jev" as const,
          base_url: "https://api.example.com",
          api_key_env: "JEV_CUSTOM_KEY",
          model: "custom-jev-model",
        },
      },
    };
    for (const envCase of [
      { JEV_CUSTOM_KEY: "wrong-key", GEMINI_API_KEY: "real-gemini-key" },
      { JEV_CUSTOM_KEY: "wrong-key", GEMINI_API_KEY: "real-gemini-key", DECIDE_PROFILE: "jev-default" },
      { JEV_CUSTOM_KEY: "wrong-key", GEMINI_API_KEY: "real-gemini-key", DECIDE_PROFILE: "" },
    ]) {
      const resolved = resolveConfig({
        overrides: { provider: "gemini" },
        configFile: jevConfigFile,
        env: envCase,
      });
      expect(resolved.provider).toBe("gemini");
      expect(resolved.profile).toBeUndefined();
      expect(resolved.baseUrl).toBe("https://generativelanguage.googleapis.com");
      expect(resolved.endpointPath).toBe("/v1beta/decisions");
      expect(resolved.model).toBe("gemini-decision-2");
      expect(resolved.authHeader).toBe("x-goog-api-key");
      expect(String(resolved.apiKey)).toBe("real-gemini-key");
    }

    // Dry-run redacts x-goog-api-key and allows JSON state input on Gemini
    const dryOutcome = await executeCanonicalRequest({
      request: {
        state: { kind: "json", value: { order_id: "ord_1" } },
        files: [],
        decisions: { ok: { type: "yesno", prompt: "Valid?" } },
      },
      config: makeGeminiConfig(),
      dryRun: true,
    });
    expect(dryOutcome.kind).toBe("dry_run");
    if (dryOutcome.kind === "dry_run") {
      expect(dryOutcome.preview.request.headers["x-goog-api-key"]).toBe("[REDACTED]");
      expect(dryOutcome.preview.request.body["input"]).toBe('{"order_id":"ord_1"}');
    }
  });

  test("maps Gemini HTTP 400 error payloads (string code & numeric code + status) to PROVIDER_ERROR", async () => {
    nextResponseFactory = () =>
      Response.json(
        { error: { code: "invalid_request", message: "Bad parameter" } },
        { status: 400 },
      );

    const adapter = new GeminiAdapter();
    await expectCliError(
      () =>
        adapter.execute(
          {
            state: { kind: "text", value: "hello" },
            files: [],
            decisions: { q: { type: "yesno", prompt: "ok?" } },
          },
          makeGeminiConfig(),
        ),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "invalid_request" },
    );

    nextResponseFactory = () =>
      Response.json(
        { error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid argument" } },
        { status: 400 },
      );

    await expectCliError(
      () =>
        adapter.execute(
          {
            state: { kind: "text", value: "hello" },
            files: [],
            decisions: { q: { type: "yesno", prompt: "ok?" } },
          },
          makeGeminiConfig(),
        ),
      { exitCode: EXIT_CODE.PROVIDER_ERROR, code: "INVALID_ARGUMENT" },
    );
  });
});
