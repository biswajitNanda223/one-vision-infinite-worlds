import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { GitCli } from "../src/adapters/git-cli.ts";
import { createOrigin, git } from "./support/origin.ts";
import type { Origin } from "./support/origin.ts";

const gitcli = new GitCli();
let origin: Origin;
let scratch: string;
let mirror: string;
let baseSha: string;
const ident = { name: "Dev One", email: "dev1@example.com" };
const PLAN = [
  "infrastructure/config",
  "scripts/bootstrap",
  "services/prediction-api",
  "shared/authentication",
  "shared/database",
  "shared/logging",
];

before(async () => {
  origin = createOrigin();
  scratch = mkdtempSync(join(tmpdir(), "ovw-git-"));
  mirror = join(scratch, "mirror.git");
  await gitcli.syncMirror(mirror, origin.url, null);
  baseSha = await gitcli.resolveSha(mirror, "main");
});
after(() => {
  origin.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const newWorkspace = async (
  name: string,
  paths = PLAN,
  branch = `ws/${name}`,
): Promise<string> => {
  const dir = join(scratch, name);
  await gitcli.createWorkspace({
    dir,
    remoteUrl: origin.url,
    baseSha,
    branch,
    paths,
    identity: ident,
    creds: null,
  });
  return dir;
};

describe("mirror (blobless): discovery without downloading source", () => {
  test("the mirror is a FULL bare clone: discovery and sizing never trigger a lazy fetch", async () => {
    const files = await gitcli.listFiles(mirror, baseSha);
    assert.ok(
      files.includes("services/prediction-api/app.py") &&
        files.includes("docs/README.md"),
    );
    const missing = git(mirror, "rev-list", "--objects", "--all", "--missing=print")
      .split("\n")
      .filter((l) => l.startsWith("?"));
    assert.equal(
      missing.length,
      0,
      "every blob is local, so ls-tree -l / cat-file are instant and offline",
    );
    assert.match(
      await gitcli.readFile(mirror, baseSha, "workspace.yaml"),
      /prediction-api/,
    );
  });

  test("sizes come from the mirror, per path and in total", async () => {
    const all = await gitcli.sizeOf(mirror, baseSha, ["shared/database"]);
    assert.equal(all.files, 2);
    assert.ok(all.bytes > 1500, `got ${all.bytes}`);
    assert.deepEqual(await gitcli.sizeOf(mirror, baseSha, []), { files: 0, bytes: 0 });
    const sizes = await gitcli.blobSizes(mirror, baseSha);
    assert.equal(sizes.get("shared/database/db.py"), "X = 'db'\n".repeat(200).length);
    assert.equal((await gitcli.totalSize(mirror, baseSha)).files, sizes.size);
  });

  test("resolveSha handles branches, shas and rejects option-like or missing refs", async () => {
    assert.equal(await gitcli.resolveSha(mirror, baseSha), baseSha);
    await assert.rejects(gitcli.resolveSha(mirror, "--upload-pack=evil"), {
      code: "INVALID",
    });
    await assert.rejects(gitcli.resolveSha(mirror, "a/../b"), { code: "INVALID" });
    await assert.rejects(gitcli.resolveSha(mirror, "no-such-branch"), {
      code: "NOT_FOUND",
    });
  });

  test("a second sync is incremental and sees new commits", async () => {
    const sha = origin.commit({ "docs/new.md": "hello\n" }, "docs: add");
    await gitcli.syncMirror(mirror, origin.url, null);
    assert.equal(await gitcli.resolveSha(mirror, "main"), sha);
  });
});

describe("workspace: only the selected directories are materialised", () => {
  test("working tree has the plan + root files, nothing else", async () => {
    const dir = await newWorkspace("ws-a");
    assert.ok(existsSync(join(dir, "services/prediction-api/app.py")));
    assert.ok(existsSync(join(dir, "shared/logging/log.py")));
    assert.ok(
      existsSync(join(dir, "package-lock.json")),
      "cone mode always keeps root files",
    );
    for (const absent of [
      "apps/frontend/index.ts",
      "services/auth-api/main.go",
      "docs/README.md",
      "infrastructure/secrets/key.pem",
    ]) {
      assert.ok(!existsSync(join(dir, absent)), `${absent} must not be on disk`);
    }
    // Stronger than "not on disk": the blobs were never DOWNLOADED into the object store either.
    const missing = git(dir, "rev-list", "--objects", "--all", "--missing=print")
      .split("\n")
      .filter((l) => l.startsWith("?"));
    assert.ok(missing.length > 0, "unselected files are still remote-only");
    const present = git(dir, "cat-file", "--batch-all-objects", "--batch-check").split(
      "\n",
    ).length;
    const full = git(mirror, "rev-list", "--objects", "--all").split("\n").length;
    assert.ok(present < full, `workspace holds ${present} objects, the repo has ${full}`);
    assert.deepEqual(await gitcli.sparsePaths(dir), [...PLAN].sort());
    assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "ws/ws-a");
    assert.equal(await gitcli.headSha(dir), baseSha);
  });

  test("file states distinguish present, remote-only, modified, added and deleted", async () => {
    const dir = await newWorkspace("ws-states");
    writeFileSync(
      join(dir, "services/prediction-api/app.py"),
      "def predict():\n    return 2\n",
    );
    rmSync(join(dir, "shared/logging/log.py"));
    writeFileSync(join(dir, "services/prediction-api/new.py"), "n = 1\n");
    const states = new Map(
      (await gitcli.fileStates(dir, await gitcli.blobSizes(mirror, baseSha))).map((e) => [
        e.path,
        e.state,
      ]),
    );
    assert.equal(states.get("services/prediction-api/app.py"), "modified");
    assert.equal(states.get("shared/logging/log.py"), "deleted");
    assert.equal(states.get("services/prediction-api/new.py"), "added");
    assert.equal(states.get("shared/database/db.py"), "local");
    assert.equal(states.get("apps/frontend/index.ts"), "remote");
    assert.equal(states.get("docs/README.md"), "remote");
    const remote = (
      await gitcli.fileStates(dir, await gitcli.blobSizes(mirror, baseSha))
    ).filter((e) => e.state === "remote");
    assert.ok(
      remote.reduce((n, e) => n + e.bytes, 0) > 10_000,
      "remote bytes come from tree metadata",
    );
  });

  test("REGRESSION: inspecting file states downloads nothing (asking a partial clone for blob sizes downloads every blob)", async () => {
    const dir = await newWorkspace("ws-no-fetch");
    const missingBefore = () =>
      git(dir, "rev-list", "--objects", "--all", "--missing=print")
        .split("\n")
        .filter((l) => l.startsWith("?")).length;
    const before = missingBefore();
    assert.ok(before > 0);
    const sizes = await gitcli.blobSizes(mirror, baseSha);
    for (let i = 0; i < 3; i++) await gitcli.fileStates(dir, sizes);
    await gitcli.diff(dir, baseSha);
    assert.equal(
      missingBefore(),
      before,
      "still the same blobs missing: nothing was fetched",
    );
    assert.equal(
      (await gitcli.fileStates(dir, sizes)).find((e) => e.path === "docs/README.md")
        ?.bytes,
      sizes.get("docs/README.md"),
      "remote sizes still reported, from the mirror",
    );
  });

  test("disk usage is far smaller than the full repository", async () => {
    const dir = await newWorkspace("ws-size");
    const du = await gitcli.diskUsage(dir);
    const all = (
      await gitcli.fileStates(dir, await gitcli.blobSizes(mirror, baseSha))
    ).reduce((n, e) => n + e.bytes, 0);
    assert.ok(du.worktreeBytes < all, `worktree ${du.worktreeBytes} < repo ${all}`);
  });

  test("expanding the sparse set downloads the new directory on demand", async () => {
    const dir = await newWorkspace("ws-expand");
    assert.ok(!existsSync(join(dir, "apps/frontend/index.ts")));
    await gitcli.setSparsePaths(dir, [...PLAN, "apps/frontend"], null);
    assert.ok(existsSync(join(dir, "apps/frontend/index.ts")));
    await gitcli.setSparsePaths(dir, PLAN, null); // and shrinking removes it again
    assert.ok(!existsSync(join(dir, "apps/frontend/index.ts")));
  });
});

describe("diff, patch, commit and push", () => {
  test("diff reports committed + uncommitted + untracked changes, and the patch round-trips", async () => {
    const dir = await newWorkspace("ws-diff");
    writeFileSync(
      join(dir, "services/prediction-api/app.py"),
      "def predict():\n    return 42\n",
    );
    writeFileSync(join(dir, "services/prediction-api/extra.py"), "e = 1\n");
    rmSync(join(dir, "shared/logging/log.py"));
    const d = await gitcli.diff(dir, baseSha);
    assert.deepEqual(d.changed, [
      "services/prediction-api/app.py",
      "services/prediction-api/extra.py",
      "shared/logging/log.py",
    ]);
    assert.match(d.treeSha, /^[0-9a-f]{40}$/);
    assert.ok(!existsSync(join(dir, ".git", "index.lock")));
    // the real index was untouched: nothing is staged
    assert.equal(git(dir, "diff", "--cached", "--name-only"), "");

    const fresh = await newWorkspace("ws-diff-restore");
    await gitcli.applyPatch(fresh, d.patch);
    assert.equal(
      readFileSync(join(fresh, "services/prediction-api/app.py"), "utf8"),
      "def predict():\n    return 42\n",
    );
    assert.ok(existsSync(join(fresh, "services/prediction-api/extra.py")));
    assert.ok(!existsSync(join(fresh, "shared/logging/log.py")));
  });

  test("pathHashAt is a content hash: equal content => equal hash, any edit changes it", async () => {
    const a = await newWorkspace("ws-hash-a");
    const b = await newWorkspace("ws-hash-b");
    const ha = (await gitcli.diff(a, baseSha)).treeSha;
    const hb = (await gitcli.diff(b, baseSha)).treeSha;
    assert.equal(
      await gitcli.pathHashAt(a, ha, "shared/logging"),
      await gitcli.pathHashAt(b, hb, "shared/logging"),
    );
    writeFileSync(join(a, "shared/logging/log.py"), "changed\n");
    const ha2 = (await gitcli.diff(a, baseSha)).treeSha;
    assert.notEqual(
      await gitcli.pathHashAt(a, ha2, "shared/logging"),
      await gitcli.pathHashAt(b, hb, "shared/logging"),
    );
    assert.equal(await gitcli.pathHashAt(a, ha2, "nope/nothing"), "absent");
  });

  test("commit + push lands a branch on the central repository", async () => {
    const dir = await newWorkspace("ws-push", PLAN, "ws/push-test");
    writeFileSync(
      join(dir, "services/prediction-api/app.py"),
      "def predict():\n    return 7\n",
    );
    const sha = await gitcli.commitAll(dir, "feat: change prediction");
    await gitcli.push(dir, "ws/push-test", null);
    const remote = git(
      origin.root,
      "--git-dir",
      join(origin.root, "origin.git"),
      "rev-parse",
      "refs/heads/ws/push-test",
    );
    assert.equal(remote, sha);
    assert.equal(
      git(dir, "log", "-1", "--format=%an <%ae>"),
      "Dev One <dev1@example.com>",
    );
  });
});

describe("conflict detection", () => {
  test("clean when upstream touched different files; conflicts + overlap when the same lines changed", async () => {
    const dir = await newWorkspace("ws-conflict");
    const other = createOrigin; // keep linter quiet about unused import in some setups
    void other;
    writeFileSync(join(dir, "shared/logging/log.py"), "Z = 'mine'\n");

    origin.commit({ "docs/other.md": "unrelated\n" }, "docs: unrelated");
    const clean = await gitcli.mergeCheck(dir, baseSha, "main", null);
    assert.equal(clean.clean, true);
    assert.deepEqual(clean.overlapping, []);

    origin.commit({ "shared/logging/log.py": "Z = 'theirs'\n" }, "fix: logging");
    const conflict = await gitcli.mergeCheck(dir, baseSha, "main", null);
    assert.equal(conflict.clean, false);
    assert.deepEqual(conflict.conflicts, ["shared/logging/log.py"]);
    assert.deepEqual(conflict.overlapping, ["shared/logging/log.py"]);
    // the working tree is untouched by the check
    assert.equal(
      readFileSync(join(dir, "shared/logging/log.py"), "utf8"),
      "Z = 'mine'\n",
    );
  });

  test("overlapping files that merge cleanly are flagged but not conflicts", async () => {
    mkdirSync(scratch, { recursive: true });
    const o = createOrigin({ "a/f.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n" });
    try {
      const m = join(scratch, "m2.git");
      await gitcli.syncMirror(m, o.url, null);
      const sha = await gitcli.resolveSha(m, "main");
      const dir = join(scratch, "ws-overlap");
      await gitcli.createWorkspace({
        dir,
        remoteUrl: o.url,
        baseSha: sha,
        branch: "ws/o",
        paths: ["a"],
        identity: ident,
        creds: null,
      });
      writeFileSync(join(dir, "a/f.txt"), "ONE\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
      o.commit({ "a/f.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\nTEN\n" }, "fix: tail");
      const r = await gitcli.mergeCheck(dir, sha, "main", null);
      assert.equal(r.clean, true);
      assert.deepEqual(r.overlapping, ["a/f.txt"]);
    } finally {
      o.cleanup();
    }
  });
});
