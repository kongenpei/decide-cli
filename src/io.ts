import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import {
  CliError,
  EXIT_CODE,
  type ExecutionMeta,
  type ImageFormat,
  type MediaFile,
  type MediaFileMeta,
  type StateInput,
} from "./types.ts";

export interface IoWriter {
  writeStdout(text: string): void;
  writeStderr(text: string): void;
  isStdoutTty(): boolean;
}

export const defaultIo: IoWriter = {
  writeStdout(text: string): void {
    process.stdout.write(text);
  },
  writeStderr(text: string): void {
    process.stderr.write(text);
  },
  isStdoutTty(): boolean {
    return Boolean(process.stdout.isTTY);
  },
};

export function hasErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

export function isReadableFileErrno(err: unknown): boolean {
  return (
    hasErrnoCode(err, "ENOENT") ||
    hasErrnoCode(err, "EISDIR") ||
    hasErrnoCode(err, "ENOTDIR") ||
    hasErrnoCode(err, "EACCES")
  );
}

export async function readStdinText(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    if (chunk instanceof Uint8Array) {
      chunks.push(chunk);
    } else {
      chunks.push(Buffer.from(String(chunk), "utf8"));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function writeJsonStdout(args: {
  readonly io: IoWriter;
  readonly value: unknown;
  readonly pretty?: boolean;
}): void {
  const indent = args.pretty ? 2 : 0;
  args.io.writeStdout(`${JSON.stringify(args.value, null, indent)}\n`);
}

export function writeErrorStderr(io: IoWriter, error: CliError): void {
  io.writeStderr(`${JSON.stringify({ error: error.payload })}\n`);
}

export function writeStatsStderr(io: IoWriter, meta: ExecutionMeta): void {
  const label = meta.profile
    ? `${meta.profile}(${meta.provider}/${meta.model})`
    : `${meta.provider}/${meta.model}`;
  const latency = Math.round(meta.latency_ms);
  io.writeStderr(
    `[stats] ${label} | ${latency}ms | in=${meta.usage.input_tokens} out=${meta.usage.output_tokens}\n`,
  );
}

export async function readPipedStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) {
    return undefined;
  }
  const text = await readStdinText();
  return text.length > 0 ? text : undefined;
}

export async function resolveStateInput(args: {
  readonly inputArg?: string;
  readonly stdinText?: string;
  readonly jsonInput: boolean;
  readonly allowEmpty?: boolean;
}): Promise<StateInput> {
  let rawText: string | undefined;
  let autoJson = args.jsonInput;

  if (args.inputArg !== undefined) {
    if (args.inputArg === "-") {
      rawText = args.stdinText ?? (await readStdinText());
    } else if (args.inputArg.startsWith("@") && args.inputArg.length > 1) {
      const filePath = args.inputArg.slice(1);
      try {
        rawText = await readFile(filePath, "utf8");
      } catch (err) {
        if (isReadableFileErrno(err)) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: hasErrnoCode(err, "ENOENT") ? "INPUT_FILE_NOT_FOUND" : "INPUT_FILE_UNREADABLE",
              detail: hasErrnoCode(err, "ENOENT")
                ? `Input file not found: ${filePath}`
                : `Cannot read input file '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
              hint: "Check the path passed to --input @<path>.",
            },
          });
        }
        throw err;
      }
      if (extname(filePath).toLowerCase() === ".json") {
        autoJson = true;
      }
    } else {
      rawText = args.inputArg;
    }
  } else if (args.stdinText !== undefined) {
    rawText = args.stdinText;
  }

  if (rawText === undefined || rawText.trim().length === 0) {
    if (args.allowEmpty) {
      return { kind: "text", value: "" };
    }
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "MISSING_INPUT",
        detail: "No input provided. Pass --input <text|@file|->, pipe stdin, or attach --file.",
        hint: "Example: echo 'text' | decide yesno 'Is this urgent?'",
      },
    });
  }

  if (autoJson) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      return { kind: "json", value: parsed };
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "INVALID_JSON_INPUT",
          detail: `Failed to parse JSON input: ${err instanceof Error ? err.message : String(err)}`,
          hint: "Ensure the input is valid JSON, or omit --json-input to pass plain text.",
        },
      });
    }
  }

  return { kind: "text", value: rawText };
}

function detectMimeAndFormat(filePath: string): {
  readonly mimeType: string;
  readonly imageFormat?: ImageFormat;
} {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return { mimeType: "image/png", imageFormat: "png" };
    case ".jpg":
    case ".jpeg":
      return { mimeType: "image/jpeg", imageFormat: "jpeg" };
    case ".webp":
      return { mimeType: "image/webp", imageFormat: "webp" };
    case ".gif":
      return { mimeType: "image/gif" };
    case ".pdf":
      return { mimeType: "application/pdf" };
    case ".mp4":
      return { mimeType: "video/mp4" };
    case ".webm":
      return { mimeType: "video/webm" };
    case ".mov":
      return { mimeType: "video/quicktime" };
    case ".mp3":
      return { mimeType: "audio/mpeg" };
    case ".wav":
      return { mimeType: "audio/wav" };
    case ".m4a":
      return { mimeType: "audio/mp4" };
    case ".ogg":
      return { mimeType: "audio/ogg" };
    case ".txt":
      return { mimeType: "text/plain" };
    case ".json":
      return { mimeType: "application/json" };
    default:
      return { mimeType: "application/octet-stream" };
  }
}

/**
 * Inspects file existence, MIME type, and estimated base64 byte length without reading file contents into RAM.
 */
export async function inspectMediaFiles(paths: readonly string[]): Promise<readonly MediaFileMeta[]> {
  const results: MediaFileMeta[] = [];
  for (const filePath of paths) {
    if (/^https?:\/\//i.test(filePath)) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          code: "UNSUPPORTED_REMOTE_URL",
          detail: `Remote URL is not supported for --file: ${filePath}`,
          hint: "Download the file locally first and pass a local path to --file.",
        },
      });
    }
    let byteSize: number;
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: "MEDIA_FILE_NOT_FOUND",
            detail: `Media path is not a file: ${filePath}`,
            hint: "Pass a regular file path to --file.",
          },
        });
      }
      byteSize = info.size;
    } catch (err) {
      if (err instanceof CliError) {
        throw err;
      }
      if (isReadableFileErrno(err)) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE_ERROR,
          payload: {
            code: hasErrnoCode(err, "ENOENT") ? "MEDIA_FILE_NOT_FOUND" : "MEDIA_FILE_UNREADABLE",
            detail: hasErrnoCode(err, "ENOENT")
              ? `Media file not found: ${filePath}`
              : `Cannot inspect media file '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
            hint: "Verify the file path passed to --file.",
          },
        });
      }
      throw err;
    }
    const detected = detectMimeAndFormat(filePath);
    const estimatedBase64Bytes = Math.ceil(byteSize / 3) * 4;
    results.push({
      path: filePath,
      mimeType: detected.mimeType,
      ...(detected.imageFormat !== undefined ? { imageFormat: detected.imageFormat } : {}),
      byteSize,
      estimatedBase64Bytes,
    });
  }
  return results;
}

export async function loadMediaFiles(metas: readonly MediaFileMeta[]): Promise<readonly MediaFile[]> {
  const results: MediaFile[] = [];
  for (const meta of metas) {
    const buffer = await readFile(meta.path);
    const rawBase64 = buffer.toString("base64");
    results.push({
      ...meta,
      rawBase64,
      base64Bytes: Buffer.byteLength(rawBase64, "utf8"),
    });
  }
  return results;
}

export async function readMediaFiles(paths: readonly string[]): Promise<readonly MediaFile[]> {
  const metas = await inspectMediaFiles(paths);
  return loadMediaFiles(metas);
}
