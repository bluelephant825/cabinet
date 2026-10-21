import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DocumentError } from "../../src/lib/documents/errors";

export interface CommandRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface CommandRunResult {
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 100_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

function sanitizeOutput(text: string, secrets: string[]): string {
  let out = text;
  for (const dir of secrets) {
    if (dir) out = out.split(dir).join("<path>");
  }
  return out.slice(-2000);
}

export function runDocumentCommand(
  executable: string,
  args: readonly string[],
  opts: CommandRunOptions = {},
): Promise<CommandRunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const sensitive = [opts.cwd, os.tmpdir(), process.cwd()]
    .filter((d): d is string => typeof d === "string" && d.length > 1);

  return new Promise<CommandRunResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        detached: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      reject(new DocumentError("worker-failed", `Could not start ${path.basename(executable)}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const kill = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* process may already be gone */
      }
    };
    const onAbort = (): void => {
      kill();
      finish(() =>
        reject(new DocumentError("cancelled", "Cancelled")),
      );
    };
    const timer = setTimeout(() => {
      kill();
      finish(() =>
        reject(new DocumentError("worker-failed", `${path.basename(executable)} timed out`)),
      );
    }, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string, err: boolean): void => {
      if (settled) return;
      outputBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      if (outputBytes > maxOutputBytes) {
        kill();
        finish(() =>
          reject(new DocumentError("too-large", `${path.basename(executable)} output exceeded the limit`)),
        );
        return;
      }
      if (err) stderr += String(chunk);
      else stdout += String(chunk);
    };
    child.stdout?.on("data", (chunk) => onData(chunk, false));
    child.stderr?.on("data", (chunk) => onData(chunk, true));
    child.on("error", (err) => {
      finish(() =>
        reject(
          new DocumentError(
            "worker-failed",
            `Could not start ${path.basename(executable)}: ${sanitizeOutput(err.message, sensitive).slice(-200)}`,
          ),
        ),
      );
    });
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }
        const detail = sanitizeOutput(stderr || stdout, sensitive).trim();
        reject(
          new DocumentError(
            "worker-failed",
            `${path.basename(executable)} failed${detail ? `: ${detail.slice(-400)}` : ""}`,
          ),
        );
      });
    });
    if (opts.signal?.aborted) {
      onAbort();
    } else if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function findExecutable(name: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.BAT;.CMD").split(";")
    : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}
