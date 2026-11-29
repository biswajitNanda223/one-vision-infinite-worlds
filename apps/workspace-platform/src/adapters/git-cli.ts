import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppError } from "@ovw/common";
import type {
  DiffSummary,
  FileEntry,
  GitCredentials,
  GitOperations,
  MergeCheck,
} from "../ports.ts";

const MAX_BUFFER = 512 * 1024 * 1024;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,199}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Refs and paths come from users: never let them look like command-line options. */
export function assertSafeRef(ref: string): void {
  if (
    !REF.test(ref) ||
    ref.includes("..") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock")
  ) {
    throw new AppError("INVALID", `invalid git ref "${ref}"`);
  }
}

export function assertSafeRepoPath(path: string): void {
  if (
    path === "" ||
    path.startsWith("-") ||
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").includes("..")
  ) {
    throw new AppError("INVALID", `invalid repository path "${path}"`);
  }
}

interface Run {
  stdout: Buffer;
  code: number;
}

/** `GitOperations` over the real `git` binary (>= 2.38 for `merge-tree --write-tree`). */
export class GitCli implements GitOperations {
  private readonly bin: string;
  private readonly timeoutMs: number;

  constructor(opts: { bin?: string; timeoutMs?: number } = {}) {
    this.bin = opts.bin ?? "git";
    this.timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  }

  /**
   * Environment for a git child process. Deliberately NOT inherited from the server: no host
   * git config, no prompts, and credentials ONLY as a header scoped to the remote's origin, so
   * they cannot leak to another host through a redirect and never land in `.git/config`.
   */
  private env(
    extra: Record<string, string> = {},
    auth?: { remoteUrl: string; creds: GitCredentials | null },
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      LC_ALL: "C",
      ...extra,
    };
    if (auth?.creds && /^https?:\/\//.test(auth.remoteUrl)) {
      const basic = Buffer.from(`${auth.creds.username}:${auth.creds.token}`).toString(
        "base64",
      );
      env["GIT_CONFIG_COUNT"] = "1";
      env["GIT_CONFIG_KEY_0"] = `http.${new URL(auth.remoteUrl).origin}/.extraheader`;
      env["GIT_CONFIG_VALUE_0"] = `Authorization: Basic ${basic}`;
    }
    return env;
  }

  private run(
    cwd: string | undefined,
    args: string[],
    o: { env?: NodeJS.ProcessEnv; input?: Buffer; ok?: number[] } = {},
  ): Promise<Run> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.bin,
        args,
        {
          cwd,
          env: o.env ?? this.env(),
          encoding: "buffer",
          maxBuffer: MAX_BUFFER,
          timeout: this.timeoutMs,
        },
        (err, stdout, stderr) => {
          const code = err ? ((err as { code?: number }).code ?? 1) : 0;
          if (err && !(o.ok ?? []).includes(typeof code === "number" ? code : 1)) {
            // Never echo the environment or argv (may carry paths/refs); stderr is git's own message.
            const msg = stderr.toString("utf8").trim().split("\n").slice(-3).join(" | ");
            reject(
              new AppError(
                "UNAVAILABLE",
                `git ${args[0]} failed: ${msg || String(err.message).slice(0, 200)}`,
              ),
            );
            return;
          }
          resolve({ stdout, code: typeof code === "number" ? code : 1 });
        },
      );
      if (o.input) child.stdin?.end(o.input);
    });
  }

  private async text(
    cwd: string,
    args: string[],
    o: Parameters<GitCli["run"]>[2] = {},
  ): Promise<string> {
    return (await this.run(cwd, args, o)).stdout.toString("utf8").trim();
  }

  private async remoteUrl(dir: string): Promise<string> {
    return this.text(dir, ["config", "--get", "remote.origin.url"]);
  }

  // ---------- mirror ----------

  async syncMirror(
    mirrorDir: string,
    remoteUrl: string,
    creds: GitCredentials | null,
  ): Promise<void> {
    const env = this.env({}, { remoteUrl, creds });
    const exists = await stat(join(mirrorDir, "HEAD")).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await mkdir(dirname(mirrorDir), { recursive: true });
      await this.run(undefined, ["clone", "--bare", "--", remoteUrl, mirrorDir], { env });
      return;
    }
    await this.run(
      mirrorDir,
      [
        "fetch",
        "--prune",
        "origin",
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
      ],
      { env },
    );
  }

  async resolveSha(mirrorDir: string, ref: string): Promise<string> {
    if (SHA.test(ref)) return ref;
    assertSafeRef(ref);
    for (const candidate of [`refs/heads/${ref}`, `refs/tags/${ref}`, ref]) {
      const r = await this.run(
        mirrorDir,
        ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
        { ok: [1] },
      );
      if (r.code === 0) return r.stdout.toString("utf8").trim();
    }
    throw new AppError("NOT_FOUND", `ref "${ref}" not found`);
  }

  async listFiles(mirrorDir: string, sha: string): Promise<string[]> {
    const out = await this.run(mirrorDir, ["ls-tree", "-r", "-z", "--name-only", sha]);
    return out.stdout.toString("utf8").split("\0").filter(Boolean);
  }

  async readFile(mirrorDir: string, sha: string, path: string): Promise<string> {
    assertSafeRepoPath(path);
    // Fetches this one blob from the remote on demand (blobless mirror).
    return (
      await this.run(mirrorDir, ["cat-file", "blob", `${sha}:${path}`])
    ).stdout.toString("utf8");
  }

  async blobSizes(mirrorDir: string, sha: string): Promise<Map<string, number>> {
    const out = await this.run(mirrorDir, ["ls-tree", "-r", "-l", "-z", sha]);
    const sizes = new Map<string, number>();
    for (const rec of out.stdout.toString("utf8").split("\0").filter(Boolean)) {
      const tab = rec.indexOf("\t");
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      if (meta[1] === "blob") sizes.set(rec.slice(tab + 1), Number(meta[3]) || 0);
    }
    return sizes;
  }

  async totalSize(
    mirrorDir: string,
    sha: string,
  ): Promise<{ files: number; bytes: number }> {
    return this.sumTree(mirrorDir, ["ls-tree", "-r", "-l", "-z", sha]);
  }

  async sizeOf(
    mirrorDir: string,
    sha: string,
    paths: string[],
  ): Promise<{ files: number; bytes: number }> {
    if (paths.length === 0) return { files: 0, bytes: 0 };
    paths.forEach(assertSafeRepoPath);
    return this.sumTree(mirrorDir, ["ls-tree", "-r", "-l", "-z", sha, "--", ...paths]);
  }

  /** Sum blob sizes from `ls-tree -l` output: metadata only, nothing is downloaded. */
  private async sumTree(
    mirrorDir: string,
    args: string[],
  ): Promise<{ files: number; bytes: number }> {
    const out = await this.run(mirrorDir, args);
    let files = 0;
    let bytes = 0;
    for (const rec of out.stdout.toString("utf8").split("\0").filter(Boolean)) {
      const meta = rec.slice(0, rec.indexOf("\t")).trim().split(/\s+/);
      if (meta[1] === "blob") {
        files++;
        bytes += Number(meta[3]) || 0;
      }
    }
    return { files, bytes };
  }

  // ---------- workspace ----------

  async createWorkspace(
    o: Parameters<GitOperations["createWorkspace"]>[0],
  ): Promise<void> {
    assertSafeRef(o.branch);
    o.paths.forEach(assertSafeRepoPath);
    const env = this.env({}, { remoteUrl: o.remoteUrl, creds: o.creds });
    await mkdir(dirname(o.dir), { recursive: true });
    // Blobless: every commit and tree, no file contents. No checkout yet: that is where the
    // sparse set decides which blobs are actually downloaded.
    await this.run(
      undefined,
      [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--origin",
        "origin",
        "--",
        o.remoteUrl,
        o.dir,
      ],
      { env },
    );
    await this.run(o.dir, ["config", "user.name", o.identity.name]);
    await this.run(o.dir, ["config", "user.email", o.identity.email]);
    await this.run(o.dir, ["sparse-checkout", "set", "--cone", "--", ...o.paths]);
    const have = await this.run(o.dir, ["cat-file", "-e", `${o.baseSha}^{commit}`], {
      ok: [1, 128],
    });
    if (have.code !== 0) await this.run(o.dir, ["fetch", "origin", o.baseSha], { env });
    await this.run(o.dir, ["checkout", "-b", o.branch, o.baseSha], { env });
  }

  async setSparsePaths(
    dir: string,
    paths: string[],
    creds: GitCredentials | null,
  ): Promise<void> {
    paths.forEach(assertSafeRepoPath);
    const remote = await this.remoteUrl(dir);
    // Changing the sparse set checks out new directories, which downloads their blobs.
    await this.run(dir, ["sparse-checkout", "set", "--cone", "--", ...paths], {
      env: this.env({}, { remoteUrl: remote, creds }),
    });
  }

  async sparsePaths(dir: string): Promise<string[]> {
    const out = await this.text(dir, ["sparse-checkout", "list"]);
    return out.split("\n").filter(Boolean).sort();
  }

  async fileStates(
    dir: string,
    sizes: ReadonlyMap<string, number>,
  ): Promise<FileEntry[]> {
    // None of these commands needs a blob that is not already on disk:
    //   ls-files -t   reads the index (skip-worktree bit = "remote only")
    //   ls-tree -r    (NO -l) reads trees only
    //   status        compares checked-out files with the index
    const [tracked, tree, status] = await Promise.all([
      this.run(dir, ["ls-files", "-t", "-z"]),
      this.run(dir, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]),
      this.run(dir, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]),
    ]);
    const skip = new Set<string>();
    for (const rec of tracked.stdout.toString("utf8").split("\0").filter(Boolean)) {
      if (rec.startsWith("S ")) skip.add(rec.slice(2));
    }
    const entries = new Map<string, FileEntry>();
    for (const path of tree.stdout.toString("utf8").split("\0").filter(Boolean)) {
      entries.set(path, {
        path,
        state: skip.has(path) ? "remote" : "local",
        bytes: sizes.get(path) ?? 0,
      });
    }
    for (const rec of status.stdout.toString("utf8").split("\0").filter(Boolean)) {
      const xy = rec.slice(0, 2);
      const path = rec.slice(3);
      const known = entries.get(path);
      if (xy === "??" || xy[0] === "A") {
        const bytes = await stat(join(dir, path)).then(
          (s) => s.size,
          () => 0,
        );
        entries.set(path, { path, state: "added", bytes });
      } else if (xy.includes("D") && known) known.state = "deleted";
      else if (known) {
        known.state = "modified";
        known.bytes = await stat(join(dir, path)).then(
          (s) => s.size,
          () => known.bytes,
        );
      }
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Run `fn` with a throw-away copy of the index so we can `git add -A` without touching the real one. */
  private async withTempIndex<T>(
    dir: string,
    fn: (env: NodeJS.ProcessEnv) => Promise<T>,
  ): Promise<T> {
    const real = join(
      dir,
      await this.text(dir, ["rev-parse", "--git-path", "index"]).then((p) =>
        p.startsWith("/") ? p.slice(dir.length + 1) : p,
      ),
    );
    const tmp = join(dir, ".git", `tmp-index-${randomUUID()}`);
    await copyFile(real, tmp);
    try {
      const env = this.env({
        GIT_INDEX_FILE: tmp,
        GIT_AUTHOR_NAME: "wip",
        GIT_AUTHOR_EMAIL: "wip@localhost",
        GIT_COMMITTER_NAME: "wip",
        GIT_COMMITTER_EMAIL: "wip@localhost",
      });
      await this.run(dir, ["add", "-A"], { env });
      return await fn(env);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async diff(dir: string, baseSha: string): Promise<DiffSummary> {
    return this.withTempIndex(dir, async (env) => {
      const treeSha = await this.text(dir, ["write-tree"], { env });
      const names = await this.run(
        dir,
        ["diff", "--cached", "--name-only", "-z", "--no-renames", baseSha],
        { env },
      );
      const patch = await this.run(
        dir,
        [
          "diff",
          "--cached",
          "--binary",
          "--no-color",
          "--no-renames",
          "--full-index",
          baseSha,
        ],
        { env },
      );
      return {
        changed: names.stdout.toString("utf8").split("\0").filter(Boolean).sort(),
        patch: patch.stdout,
        treeSha,
      };
    });
  }

  async applyPatch(dir: string, patch: Buffer): Promise<void> {
    if (patch.length === 0) return;
    await this.run(dir, ["apply", "--binary", "--whitespace=nowarn", "-"], {
      input: patch,
    });
  }

  async pathHashAt(dir: string, treeSha: string, path: string): Promise<string> {
    assertSafeRepoPath(path);
    const r = await this.run(
      dir,
      ["rev-parse", "--verify", "--quiet", `${treeSha}:${path}`],
      { ok: [1] },
    );
    return r.code === 0 ? r.stdout.toString("utf8").trim() : "absent";
  }

  async mergeCheck(
    dir: string,
    baseSha: string,
    targetBranch: string,
    creds: GitCredentials | null,
  ): Promise<MergeCheck> {
    assertSafeRef(targetBranch);
    const remote = await this.remoteUrl(dir);
    const fetchEnv = this.env({}, { remoteUrl: remote, creds });
    await this.run(
      dir,
      [
        "fetch",
        "--filter=blob:none",
        "origin",
        `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      ],
      { env: fetchEnv },
    );
    const upstreamSha = await this.text(dir, [
      "rev-parse",
      `refs/remotes/origin/${targetBranch}`,
    ]);
    const local = await this.diff(dir, baseSha);
    const theirs = await this.run(dir, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      baseSha,
      upstreamSha,
    ]);
    const upstream = new Set(theirs.stdout.toString("utf8").split("\0").filter(Boolean));
    const overlapping = local.changed.filter((f) => upstream.has(f));

    // A throw-away commit of the working state (never moves any ref), then a real three-way merge
    // in memory: authoritative about conflicts, and it never touches the working tree.
    const wip = await this.withTempIndex(dir, async (env) => {
      const tree = await this.text(dir, ["write-tree"], { env });
      return this.text(dir, ["commit-tree", tree, "-p", "HEAD", "-m", "wip"], { env });
    });
    const merged = await this.run(
      dir,
      ["merge-tree", "--write-tree", "--name-only", wip, upstreamSha],
      { ok: [1], env: fetchEnv },
    );
    if (merged.code === 0)
      return { clean: true, conflicts: [], overlapping, upstreamSha };
    const lines = merged.stdout.toString("utf8").split("\n").slice(1);
    const blank = lines.indexOf("");
    const conflicts = (blank < 0 ? lines : lines.slice(0, blank)).filter(Boolean).sort();
    return { clean: false, conflicts, overlapping, upstreamSha };
  }

  async commitAll(dir: string, message: string): Promise<string> {
    await this.run(dir, ["add", "-A"]);
    await this.run(dir, ["commit", "-m", message]);
    return this.headSha(dir);
  }

  async push(dir: string, branch: string, creds: GitCredentials | null): Promise<void> {
    assertSafeRef(branch);
    const remote = await this.remoteUrl(dir);
    await this.run(dir, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`], {
      env: this.env({}, { remoteUrl: remote, creds }),
    });
  }

  async headSha(dir: string): Promise<string> {
    return this.text(dir, ["rev-parse", "HEAD"]);
  }

  async diskUsage(dir: string): Promise<{ worktreeBytes: number; gitBytes: number }> {
    const walk = async (d: string, skipGit: boolean): Promise<number> => {
      let total = 0;
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (skipGit && e.name === ".git") continue;
        const p = join(d, e.name);
        if (e.isDirectory()) total += await walk(p, false);
        else if (e.isFile())
          total += await lstat(p).then(
            (st) => st.size,
            () => 0,
          ); // may vanish mid-walk (git lock files)
      }
      return total;
    };
    return {
      worktreeBytes: await walk(dir, true),
      gitBytes: await walk(join(dir, ".git"), false),
    };
  }

  async remove(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true });
  }
}
