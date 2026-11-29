import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BuildCache } from "../ports.ts";

/**
 * Content-addressed build cache on a filesystem (a shared volume in Kubernetes). The key is a
 * hash of the task and the git tree hashes of the project and everything it depends on, so a hit
 * means "byte-identical inputs". Swap for S3 or a Bazel-Remote-compatible HTTP cache by
 * implementing the same two methods.
 */
export class FsBuildCache implements BuildCache {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private file(key: string): string {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("invalid cache key");
    return join(this.dir, key.slice(0, 2), `${key}.json`);
  }

  async get(key: string): Promise<{ log: string; durationMs: number } | undefined> {
    try {
      return JSON.parse(await readFile(this.file(key), "utf8")) as {
        log: string;
        durationMs: number;
      };
    } catch {
      return undefined;
    }
  }

  async put(key: string, value: { log: string; durationMs: number }): Promise<void> {
    const file = this.file(key);
    await mkdir(join(file, ".."), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(value));
    await rename(tmp, file); // atomic publish: readers never see a partial entry
  }
}

export class MemoryBuildCache implements BuildCache {
  readonly entries = new Map<string, { log: string; durationMs: number }>();
  async get(key: string): Promise<{ log: string; durationMs: number } | undefined> {
    return this.entries.get(key);
  }
  async put(key: string, value: { log: string; durationMs: number }): Promise<void> {
    this.entries.set(key, value);
  }
}
