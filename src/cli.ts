#!/usr/bin/env node
import { runCli } from "./commands.ts";
import { defaultIo, writeErrorStderr } from "./io.ts";
import { CliError, EXIT_CODE } from "./types.ts";

async function main(): Promise<void> {
  try {
    const code = await runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (err) {
    if (err instanceof CliError) {
      writeErrorStderr(defaultIo, err);
      process.exitCode = err.exitCode;
      return;
    }
    const unexpected = new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        code: "INTERNAL_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      },
    });
    writeErrorStderr(defaultIo, unexpected);
    process.exitCode = unexpected.exitCode;
  }
}

await main();
