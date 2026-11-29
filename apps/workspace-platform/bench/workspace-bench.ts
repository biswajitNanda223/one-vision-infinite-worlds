// How much does a service workspace save versus cloning everything?
//   node bench/workspace-bench.ts [projects=80] [filesPerProject=60] [kbPerFile=6]
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock, nullLogger } from "@ovw/common";
import { DevTokenVerifier } from "../src/adapters/auth.ts";
import { MemoryBuildCache } from "../src/adapters/build-cache.ts";
import { GitCli } from "../src/adapters/git-cli.ts";
import { LocalProcessRunner } from "../src/adapters/process-runner.ts";
import { LocalReviewProvider } from "../src/adapters/review-providers.ts";
import { createMemoryStore } from "../src/adapters/store-memory.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { Principal } from "../src/domain/types.ts";
import { createPlatform } from "../src/platform.ts";
import { createOrigin } from "../test/support/origin.ts";

const [projects = 80, filesPer = 60, kb = 6] = process.argv.slice(2).map(Number);
const dev: Principal = {
  id: "bench",
  email: "bench@co.test",
  name: "Bench",
  roles: ["admin", "developer"],
  groups: [],
};
const ms = (t: number): string => `${Math.round(performance.now() - t)} ms`;
const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;
const git = (cwd: string, ...a: string[]): string =>
  execFileSync("git", a, {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    env: { PATH: process.env["PATH"] ?? "", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();

// A layered repo: shared libs <- services <- apps, so a service really has dependencies.
const files: Record<string, string> = {};
const blob = (seed: string): string =>
  `# ${seed}\n${`${seed} `.repeat(Math.ceil((kb * 1024) / (seed.length + 1)))}`.slice(
    0,
    kb * 1024,
  );
const libs = Math.max(3, Math.floor(projects / 8));
for (let i = 0; i < projects; i++) {
  const layer = i < libs ? "shared" : i < projects * 0.6 ? "services" : "apps";
  const name = `${layer}/p${i}`;
  const dep = i < libs ? [] : [`p${i % libs}`];
  files[`${name}/pyproject.toml`] =
    `[project]\nname = "p${i}"\ndependencies = [${dep.map((d) => `"${d}"`).join(", ")}]\n`;
  for (let f = 0; f < filesPer; f++) files[`${name}/src/m${f}.py`] = blob(`p${i}-m${f}`);
}
const target = `p${libs + 2}`;

const origin = createOrigin(files);
const root = mkdtempSync(join(tmpdir(), "ovw-bench-"));
try {
  const platform = createPlatform({
    store: createMemoryStore(),
    git: new GitCli(),
    creds: { get: async () => null },
    review: new LocalReviewProvider(),
    runner: new LocalProcessRunner(),
    cache: new MemoryBuildCache(),
    verifier: new DevTokenVerifier(),
    clock: new ManualClock(0),
    config: {
      ...DEFAULT_CONFIG,
      storageRoot: root,
      mirrorMaxAgeMs: 0,
      maxActiveWorkspacesPerUser: 9,
    },
    log: nullLogger,
  });
  const repo = await platform.repos.register(dev, {
    name: "bench",
    provider: "local",
    remoteUrl: origin.url,
    projectRef: "x",
  });

  let t = performance.now();
  await platform.repos.sync(repo);
  const tSync = ms(t);
  t = performance.now();
  const listing = await platform.repos.projects(dev, repo.id);
  const tDiscover = ms(t);
  t = performance.now();
  const plan = await platform.repos.plan(dev, repo.id, { select: [target] });
  const tPlan = ms(t);
  t = performance.now();
  const ws = await platform.workspaces.create(dev, {
    repositoryId: repo.id,
    name: "bench-ws",
    select: [target],
  });
  await platform.workspaces.idle();
  const tCreate = ms(t);
  const stats = await platform.workspaces.stats(dev, ws.id);

  const full = join(root, "full-clone");
  t = performance.now();
  git(root, "clone", "--quiet", origin.url, full);
  const tFull = ms(t);
  const fullDisk = await new GitCli().diskUsage(full);
  const wsDir = platform.workspaces.dirOf(ws);
  const missing = git(wsDir, "rev-list", "--objects", "--all", "--missing=print")
    .split("\n")
    .filter((l) => l.startsWith("?")).length;
  const total = git(full, "rev-list", "--objects", "--all").split("\n").length;

  const rows: [string, string, string][] = [
    ["files in repository", String(stats.repoFiles), ""],
    ["repository size (tracked)", mb(stats.repoBytes), ""],
    [
      "projects discovered",
      String(listing.projects.length),
      `in ${tDiscover} (manifests only)`,
    ],
    ["mirror sync (full bare clone)", tSync, ""],
    [
      "plan for one service",
      tPlan,
      `${plan.plan.paths.length} directories: ${plan.plan.paths.join(", ")}`,
    ],
    [
      "workspace: create",
      tCreate,
      `${stats.localFiles} files on disk / ${stats.remoteFiles} remote-only`,
    ],
    [
      "workspace: working tree",
      mb(stats.diskWorktreeBytes),
      `${((stats.diskWorktreeBytes / fullDisk.worktreeBytes) * 100).toFixed(1)}% of a full clone`,
    ],
    [
      "workspace: .git",
      mb(stats.diskGitBytes),
      `${((stats.diskGitBytes / fullDisk.gitBytes) * 100).toFixed(1)}% of a full clone`,
    ],
    [
      "workspace: blobs never downloaded",
      String(missing),
      `of ${total} objects in the repository`,
    ],
    [
      "FULL clone: time",
      tFull,
      `working tree ${mb(fullDisk.worktreeBytes)} + .git ${mb(fullDisk.gitBytes)}`,
    ],
  ];
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [a, b, c] of rows)
    process.stdout.write(`${a.padEnd(w)}  ${b.padStart(9)}  ${c}\n`);
} finally {
  origin.cleanup();
  rmSync(root, { recursive: true, force: true });
}
