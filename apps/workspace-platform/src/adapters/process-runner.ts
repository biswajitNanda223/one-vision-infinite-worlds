import { spawn } from "node:child_process";
import type { CommandRunner } from "../ports.ts";

const MAX_OUTPUT = 256 * 1024;

/**
 * Runs a build command as a local child process.
 *
 * THIS IS NOT A SANDBOX. It gives the command a minimal environment (none of the server's
 * secrets), a timeout and an output cap, but the command still runs as the server's OS user with
 * network access. Builds run developer-controlled code, so production deployments must replace
 * this with a runner that executes inside an isolated container/VM (see docs/workspace-platform/08-security.md).
 */
export class LocalProcessRunner implements CommandRunner {
  run(o: {
    cwd: string;
    command: string;
    env: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ exitCode: number; output: string; durationMs: number }> {
    const started = performance.now();
    return new Promise((resolve) => {
      let out = "";
      let timedOut = false;
      const child = spawn("sh", ["-c", o.command], {
        cwd: o.cwd,
        env: o.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const append = (chunk: Buffer): void => {
        out += chunk.toString("utf8");
        if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL"); // the whole process group, not just sh
        } catch {
          /* already gone */
        }
      }, o.timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 127,
          output: `failed to start: ${err.message}`,
          durationMs: performance.now() - started,
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const tail =
          out.length > MAX_OUTPUT ? `…(truncated)…\n${out.slice(-MAX_OUTPUT)}` : out;
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          output: timedOut ? `${tail}\n[killed: exceeded ${o.timeoutMs} ms]` : tail,
          durationMs: Math.round(performance.now() - started),
        });
      });
    });
  }
}
