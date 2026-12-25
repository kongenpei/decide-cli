import { setTimeout as sleep } from "node:timers/promises";
import { validateRequestCapabilities } from "./capability.ts";
import { redactHeaders } from "./config.ts";
import { applyGatesToAnswers } from "./gate.ts";
import { inspectMediaFiles, loadMediaFiles } from "./io.ts";
import { getProviderAdapter, type PreparedHttpRequest } from "./providers/adapter.ts";
import { JsonlRecordSchema } from "./schemas.ts";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  isPlainRecord,
  type CanonicalRequest,
  type CliErrorPayload,
  type DecisionResult,
  type DecisionSpec,
  type ExecutionMeta,
  type MediaFile,
  type ProviderCallResult,
  type ResolvedConfig,
  type StateInput,
} from "./types.ts";

export interface DryRunPreview {
  readonly dry_run: true;
  readonly provider: ResolvedConfig["provider"];
  readonly profile?: ResolvedConfig["profile"];
  readonly request: PreparedHttpRequest;
}

export type ExecutionOutcome =
  | { readonly kind: "dry_run"; readonly preview: DryRunPreview }
  | { readonly kind: "result"; readonly value: ProviderCallResult };

/**
 * Validates file metadata and capabilities BEFORE reading file contents into RAM.
 */
export async function prepareAndLoadFiles(args: {
  readonly filePaths: readonly string[];
  readonly state: StateInput;
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly config: ResolvedConfig;
}): Promise<readonly MediaFile[]> {
  const metas = args.filePaths.length > 0 ? await inspectMediaFiles(args.filePaths) : [];
  validateRequestCapabilities({
    state: args.state,
    files: metas,
    decisions: args.decisions,
    config: args.config,
  });
  return metas.length > 0 ? loadMediaFiles(metas) : [];
}

export async function executeCanonicalRequest(args: {
  readonly request: CanonicalRequest;
  readonly config: ResolvedConfig;
  readonly dryRun: boolean;
}): Promise<ExecutionOutcome> {
  validateRequestCapabilities({
    state: args.request.state,
    files: args.request.files,
    decisions: args.request.decisions,
    config: args.config,
  });
  const adapter = getProviderAdapter(args.config.provider);

  if (args.dryRun) {
    const prepared = adapter.prepareRequest(args.request, args.config);
    return {
      kind: "dry_run",
      preview: {
        dry_run: true,
        provider: args.config.provider,
        ...(args.config.profile !== undefined ? { profile: args.config.profile } : {}),
        request: {
          url: prepared.url,
          headers: redactHeaders(prepared.headers),
          body: prepared.body,
        },
      },
    };
  }

  const rawResult = await adapter.execute(args.request, args.config);
  const gatedAnswers = applyGatesToAnswers(args.request.decisions, rawResult.answers);
  return {
    kind: "result",
    value: {
      answers: gatedAnswers,
      meta: rawResult.meta,
      raw: rawResult.raw,
    },
  };
}

export interface JsonlBatchItem {
  readonly id?: string | number;
  readonly state: StateInput;
  readonly filePaths: readonly string[];
}

export function extractRawJsonlId(line: string): string | number | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (isPlainRecord(parsed)) {
      const id = parsed["id"];
      if (typeof id === "string" || typeof id === "number") {
        return id;
      }
    }
  } catch {
    // Ignore parse error; parseJsonlLine will surface INVALID_JSONL_LINE
  }
  return undefined;
}

export function parseJsonlLine(line: string, lineNumber: number): JsonlBatchItem {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_JSONL_LINE",
        detail: `Line ${lineNumber} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }

  const parsed = JsonlRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_JSONL_RECORD",
        detail: `Line ${lineNumber} invalid record: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      },
    });
  }

  if (typeof parsed.data === "string") {
    return {
      state: { kind: "text", value: parsed.data },
      filePaths: [],
    };
  }

  const rec = parsed.data;
  let state: StateInput;
  if (rec.state !== undefined) {
    state =
      typeof rec.state === "string"
        ? { kind: "text", value: rec.state }
        : { kind: "json", value: rec.state };
  } else if (rec.input !== undefined) {
    state =
      typeof rec.input === "string"
        ? { kind: "text", value: rec.input }
        : { kind: "json", value: rec.input };
  } else if (rec.text !== undefined) {
    state = { kind: "text", value: rec.text };
  } else {
    state = { kind: "json", value: raw };
  }

  return {
    ...(rec.id !== undefined ? { id: rec.id } : {}),
    state,
    filePaths: rec.files ?? [],
  };
}

async function executeWithRateLimitRetry(args: {
  readonly request: CanonicalRequest;
  readonly config: ResolvedConfig;
  readonly maxRetries: number;
}): Promise<ProviderCallResult> {
  validateRequestCapabilities({
    state: args.request.state,
    files: args.request.files,
    decisions: args.request.decisions,
    config: args.config,
  });
  const adapter = getProviderAdapter(args.config.provider);
  let attempt = 0;

  while (true) {
    try {
      const result = await adapter.execute(args.request, args.config);
      return {
        ...result,
        answers: applyGatesToAnswers(args.request.decisions, result.answers),
      };
    } catch (err) {
      if (
        err instanceof CliError &&
        err.payload.code === "RATE_LIMITED" &&
        attempt < args.maxRetries
      ) {
        attempt += 1;
        const retrySec = err.payload.retry_after ?? Math.min(2 ** attempt, 8);
        const delayMs = Math.max(0, Math.round(retrySec * 1000));
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        continue;
      }
      throw err;
    }
  }
}

export type JsonlOutputRow =
  | {
      readonly id?: string | number;
      readonly results: Readonly<Record<string, DecisionResult>>;
      readonly _meta?: ExecutionMeta;
      readonly _raw?: unknown;
    }
  | {
      readonly id?: string | number;
      readonly dry_run: true;
      readonly preview: DryRunPreview;
    }
  | {
      readonly id?: string | number;
      readonly error: CliErrorPayload;
    };

export async function runJsonlBatch(args: {
  readonly lines: readonly string[];
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly config: ResolvedConfig;
  readonly concurrency: number;
  readonly maxRetries: number;
  readonly dryRun: boolean;
  readonly withMeta: boolean;
  readonly withRaw: boolean;
  readonly onRow: (row: JsonlOutputRow) => void;
}): Promise<{
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
}> {
  const nonEmptyLines = args.lines
    .map((text, idx) => ({ text: text.trim(), lineNumber: idx + 1 }))
    .filter((entry) => entry.text.length > 0);

  const total = nonEmptyLines.length;
  const outputBuffer: Array<JsonlOutputRow | undefined> = new Array(total);
  let nextIndex = 0;
  let nextEmitIndex = 0;
  let succeeded = 0;
  let failed = 0;

  const flushReady = (): void => {
    while (nextEmitIndex < total) {
      const row = outputBuffer[nextEmitIndex];
      if (row === undefined) break;
      args.onRow(row);
      outputBuffer[nextEmitIndex] = undefined;
      nextEmitIndex += 1;
    }
  };

  const workerCount = Math.max(1, Math.min(args.concurrency, total || 1));

  const worker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex;
      if (current >= total) return;
      nextIndex += 1;

      const entry = nonEmptyLines[current];
      if (!entry) return;

      let itemId: string | number | undefined = extractRawJsonlId(entry.text);
      try {
        const parsed = parseJsonlLine(entry.text, entry.lineNumber);
        itemId = parsed.id ?? itemId;
        const files = await prepareAndLoadFiles({
          filePaths: parsed.filePaths,
          state: parsed.state,
          decisions: args.decisions,
          config: args.config,
        });

        if (args.dryRun) {
          const outcome = await executeCanonicalRequest({
            request: { state: parsed.state, files, decisions: args.decisions },
            config: args.config,
            dryRun: true,
          });
          if (outcome.kind === "dry_run") {
            succeeded += 1;
            outputBuffer[current] = {
              ...(itemId !== undefined ? { id: itemId } : {}),
              dry_run: true,
              preview: outcome.preview,
            };
          }
        } else {
          const result = await executeWithRateLimitRetry({
            request: { state: parsed.state, files, decisions: args.decisions },
            config: args.config,
            maxRetries: args.maxRetries,
          });
          succeeded += 1;
          outputBuffer[current] = {
            ...(itemId !== undefined ? { id: itemId } : {}),
            results: result.answers,
            ...(args.withMeta ? { _meta: result.meta } : {}),
            ...(args.withRaw ? { _raw: result.raw } : {}),
          };
        }
      } catch (err) {
        failed += 1;
        const payload: CliErrorPayload =
          err instanceof CliError
            ? err.payload
            : {
                code: "INTERNAL_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              };
        outputBuffer[current] = {
          ...(itemId !== undefined ? { id: itemId } : {}),
          error: payload,
        };
      }
      flushReady();
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  flushReady();

  return { total, succeeded, failed };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function answersDisagree(
  a: DecisionResult,
  b: DecisionResult,
): {
  readonly disagrees: boolean;
  readonly summaryA: unknown;
  readonly summaryB: unknown;
} {
  switch (a.type) {
    case "noul": {
      if (b.type !== "noul") {
        return { disagrees: true, summaryA: a, summaryB: b };
      }
      const boolA = a.probability >= 0.5;
      const boolB = b.probability >= 0.5;
      const delta = Math.abs(a.probability - b.probability);
      return {
        disagrees: boolA !== boolB || delta >= 0.25,
        summaryA: a.probability,
        summaryB: b.probability,
      };
    }
    case "choice": {
      if (b.type !== "choice") {
        return { disagrees: true, summaryA: a, summaryB: b };
      }
      return {
        disagrees: a.winner !== b.winner,
        summaryA: a.winner,
        summaryB: b.winner,
      };
    }
    case "score": {
      if (b.type !== "score") {
        return { disagrees: true, summaryA: a, summaryB: b };
      }
      return {
        disagrees: Math.round(a.score) !== Math.round(b.score),
        summaryA: a.score,
        summaryB: b.score,
      };
    }
    case "box": {
      return {
        disagrees: JSON.stringify(a.boxes) !== (b.type === "box" ? JSON.stringify(b.boxes) : ""),
        summaryA: a.boxes,
        summaryB: b.type === "box" ? b.boxes : b,
      };
    }
    default:
      return assertNever(a, "Unhandled DecisionResult type in answersDisagree");
  }
}

export interface DiffSideSummary {
  readonly label: string;
  readonly provider: ResolvedConfig["provider"];
  readonly model: string;
  readonly succeeded: number;
  readonly failed: number;
  readonly latency_p50_ms: number;
  readonly latency_p95_ms: number;
  readonly total_input_tokens: number;
  readonly total_output_tokens: number;
}

export interface DiffDisagreement {
  readonly id: string | number;
  readonly decision: string;
  readonly left: unknown;
  readonly right: unknown;
}

export interface DiffErrorRecord {
  readonly side: string;
  readonly id: string | number;
  readonly error: CliErrorPayload;
}

export interface DiffReport {
  readonly total_items: number;
  readonly compared_pairs: number;
  readonly agreement_rate: number | null;
  readonly left: DiffSideSummary;
  readonly right: DiffSideSummary;
  readonly disagreements: readonly DiffDisagreement[];
  readonly errors: readonly DiffErrorRecord[];
}

export async function runDiffComparison(args: {
  readonly lines: readonly string[];
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly leftLabel: string;
  readonly leftConfig: ResolvedConfig;
  readonly rightLabel: string;
  readonly rightConfig: ResolvedConfig;
  readonly concurrency: number;
  readonly maxRetries: number;
}): Promise<DiffReport> {
  const nonEmpty = args.lines
    .map((text, idx) => ({ text: text.trim(), lineNumber: idx + 1 }))
    .filter((entry) => entry.text.length > 0);

  const items = nonEmpty.map((entry) => ({
    item: parseJsonlLine(entry.text, entry.lineNumber),
    fallbackId: entry.lineNumber,
  }));

  const runSide = async (
    label: string,
    config: ResolvedConfig,
  ): Promise<{
    readonly summary: DiffSideSummary;
    readonly outputs: readonly (ProviderCallResult | undefined)[];
    readonly errors: readonly DiffErrorRecord[];
  }> => {
    const outputs: Array<ProviderCallResult | undefined> = new Array(items.length);
    const errors: DiffErrorRecord[] = [];
    const latencies: number[] = [];
    let succeeded = 0;
    let failed = 0;
    let totalIn = 0;
    let totalOut = 0;
    let cursor = 0;

    const workerCount = Math.max(1, Math.min(args.concurrency, items.length || 1));
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor;
        if (idx >= items.length) return;
        cursor += 1;
        const entry = items[idx];
        if (!entry) return;
        const itemId = entry.item.id ?? entry.fallbackId;
        try {
          const files = await prepareAndLoadFiles({
            filePaths: entry.item.filePaths,
            state: entry.item.state,
            decisions: args.decisions,
            config,
          });
          const res = await executeWithRateLimitRetry({
            request: { state: entry.item.state, files, decisions: args.decisions },
            config,
            maxRetries: args.maxRetries,
          });
          outputs[idx] = res;
          latencies.push(res.meta.latency_ms);
          totalIn += res.meta.usage.input_tokens;
          totalOut += res.meta.usage.output_tokens;
          succeeded += 1;
        } catch (err) {
          failed += 1;
          const payload: CliErrorPayload =
            err instanceof CliError
              ? err.payload
              : {
                  code: "INTERNAL_ERROR",
                  detail: err instanceof Error ? err.message : String(err),
                };
          errors.push({ side: label, id: itemId, error: payload });
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const sortedLat = [...latencies].sort((a, b) => a - b);

    return {
      summary: {
        label,
        provider: config.provider,
        model: config.model,
        succeeded,
        failed,
        latency_p50_ms: Math.round(percentile(sortedLat, 50)),
        latency_p95_ms: Math.round(percentile(sortedLat, 95)),
        total_input_tokens: totalIn,
        total_output_tokens: totalOut,
      },
      outputs,
      errors,
    };
  };

  const [leftRun, rightRun] = await Promise.all([
    runSide(args.leftLabel, args.leftConfig),
    runSide(args.rightLabel, args.rightConfig),
  ]);

  let comparedPairs = 0;
  let agreedPairs = 0;
  const disagreements: DiffDisagreement[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const leftOut = leftRun.outputs[i];
    const rightOut = rightRun.outputs[i];
    const itemEntry = items[i];
    if (!leftOut || !rightOut || !itemEntry) continue;

    const itemId = itemEntry.item.id ?? itemEntry.fallbackId;
    for (const key of Object.keys(args.decisions)) {
      const a = leftOut.answers[key];
      const b = rightOut.answers[key];
      if (!a || !b) continue;
      comparedPairs += 1;
      const cmp = answersDisagree(a, b);
      if (cmp.disagrees) {
        disagreements.push({
          id: itemId,
          decision: key,
          left: cmp.summaryA,
          right: cmp.summaryB,
        });
      } else {
        agreedPairs += 1;
      }
    }
  }

  const agreementRate =
    comparedPairs === 0 ? null : Math.round((agreedPairs / comparedPairs) * 10000) / 10000;

  return {
    total_items: items.length,
    compared_pairs: comparedPairs,
    agreement_rate: agreementRate,
    left: leftRun.summary,
    right: rightRun.summary,
    disagreements,
    errors: [...leftRun.errors, ...rightRun.errors],
  };
}

export function formatDiffTable(report: DiffReport): string {
  const rateText =
    report.agreement_rate === null ? "N/A (no compared pairs)" : `${(report.agreement_rate * 100).toFixed(1)}%`;
  const lines: string[] = [
    `Diff Report (${report.total_items} items, ${report.compared_pairs} decision pairs)`,
    `Agreement Rate: ${rateText} (${report.disagreements.length} disagreements, ${report.errors.length} errors)`,
    "",
    "Side | Model | OK/Fail | P50ms | P95ms | InTokens | OutTokens",
    "-----|-------|---------|-------|-------|----------|----------",
    `${report.left.label} | ${report.left.model} | ${report.left.succeeded}/${report.left.failed} | ${report.left.latency_p50_ms} | ${report.left.latency_p95_ms} | ${report.left.total_input_tokens} | ${report.left.total_output_tokens}`,
    `${report.right.label} | ${report.right.model} | ${report.right.succeeded}/${report.right.failed} | ${report.right.latency_p50_ms} | ${report.right.latency_p95_ms} | ${report.right.total_input_tokens} | ${report.right.total_output_tokens}`,
  ];
  if (report.disagreements.length > 0) {
    lines.push("", "Disagreements:");
    for (const d of report.disagreements.slice(0, 20)) {
      lines.push(
        `  [${String(d.id)}] ${d.decision}: ${JSON.stringify(d.left)} vs ${JSON.stringify(d.right)}`,
      );
    }
  }
  if (report.errors.length > 0) {
    lines.push("", "Errors:");
    for (const e of report.errors.slice(0, 10)) {
      lines.push(`  [${e.side} #${String(e.id)}] ${e.error.code}: ${e.error.detail}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
