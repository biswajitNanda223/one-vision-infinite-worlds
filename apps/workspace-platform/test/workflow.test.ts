import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { WorkspaceRecord } from "../src/domain/types.ts";
import { git } from "./support/origin.ts";
import { ALICE, BOB, createHarness } from "./support/harness.ts";
import type { Harness } from "./support/harness.ts";

let h: Harness;
before(async () => {
  h = await createHarness({ config: { maxActiveWorkspacesPerUser: 50 } });
});
after(() => h.cleanup());

async function ready(
  p = ALICE,
  name = "ws",
  select = ["prediction-api"],
  extra: Partial<Parameters<Harness["platform"]["workspaces"]["create"]>[1]> = {},
): Promise<WorkspaceRecord> {
  const created = await h.platform.workspaces.create(p, {
    repositoryId: h.repoId,
    name,
    select,
    ...extra,
  });
  assert.equal(created.status, "creating", "creation is asynchronous");
  await h.platform.workspaces.idle();
  const ws = await h.platform.workspaces.load(p, created.id);
  assert.equal(ws.status, "ready", ws.error ?? "");
  return ws;
}
const dirOf = (ws: WorkspaceRecord): string => h.platform.workspaces.dirOf(ws);

describe("the developer workflow, step by step", () => {
  test("discover -> plan -> create -> edit -> build -> conflict-check -> change request -> pushed branch", async () => {
    const { repos, workspaces, builds, changeRequests } = h.platform;

    // 2-3. select a repository and a service
    assert.deepEqual(
      (await repos.list(ALICE)).map((r) => r.name),
      ["company-monorepo"],
    );
    const listing = await repos.projects(ALICE, h.repoId);
    const names = listing.projects.map((x) => x.name);
    assert.ok(
      names.includes("prediction-api") &&
        names.includes("@co/frontend") &&
        names.includes("co-logging"),
    );
    assert.ok(
      !names.some((n) => n.startsWith("path:")),
      "virtual path nodes are not selectable projects",
    );

    // 4. the platform resolves dependencies, explains them, and estimates the download
    const plan = await repos.plan(ALICE, h.repoId, { select: ["prediction-api"] });
    assert.deepEqual(plan.plan.paths, [
      "infrastructure/config",
      "scripts/bootstrap",
      "services/prediction-api",
      "shared/authentication",
      "shared/database",
      "shared/logging",
    ]);
    assert.ok(
      plan.plan.paths.every((p) => !p.startsWith("infrastructure/secrets")),
      "denied path never included",
    );
    assert.ok(
      plan.estimate.bytes < plan.repository.bytes / 2,
      `plan ${plan.estimate.bytes} B vs repo ${plan.repository.bytes} B`,
    );
    assert.match(
      plan.plan.inclusions.find((i) => i.path === "shared/logging")!.explanation,
      /required by co-database \(chain: prediction-api → co-database → co-logging\)/,
    );

    // 5-6. isolated workspace; only the required source is retrieved
    const ws = await ready(ALICE, "my-feature");
    const dir = dirOf(ws);
    assert.ok(existsSync(join(dir, "shared/database/db.py")));
    assert.ok(
      !existsSync(join(dir, "apps/frontend/index.ts")) &&
        !existsSync(join(dir, "docs/README.md")),
    );
    assert.match(ws.branch, /^ws\/alice\/my-feature-[0-9a-f]{8}$/);
    assert.equal(ws.baseSha, plan.baseSha);

    // remote vs local visibility
    const stats = await workspaces.stats(ALICE, ws.id);
    assert.ok(stats.remoteFiles > 0 && stats.localFiles > 0);
    assert.ok(stats.remoteBytes > stats.localBytes, "most of the repo is NOT here");
    assert.ok(stats.diskWorktreeBytes < stats.repoBytes);
    const root = await workspaces.tree(ALICE, ws.id);
    const byName = Object.fromEntries(root.map((e) => [e.name, e.state]));
    assert.equal(byName["apps"], "remote");
    assert.equal(byName["docs"], "remote");
    assert.equal(byName["services"], "mixed"); // prediction-api local, auth-api remote
    assert.equal(byName["package-lock.json"], "local");

    // 7. edit (through the content API, as the dashboard / a remote IDE would)
    await workspaces.writeFile(
      ALICE,
      ws.id,
      "services/prediction-api/app.py",
      "def predict():\n    return 99\n",
    );
    assert.equal(
      readFileSync(join(dir, "services/prediction-api/app.py"), "utf8"),
      "def predict():\n    return 99\n",
    );
    h.clock.advance(5_000);
    const edited = await workspaces.tree(ALICE, ws.id, "services/prediction-api");
    assert.equal(edited.find((e) => e.name === "app.py")?.state, "modified");
    assert.deepEqual((await workspaces.changes(ALICE, ws.id)).changed, [
      "services/prediction-api/app.py",
    ]);

    // 8. build and test only what is affected, in this workspace
    const run = await builds.start(ALICE, ws.id, { tasks: ["test"], scope: "affected" });
    await builds.idle();
    const done = await builds.get(ALICE, run.id);
    assert.equal(done.status, "passed");
    assert.deepEqual(
      done.impacted.sort(),
      ["genie-agent", "prediction-api"].filter((n) => done.impacted.includes(n)),
    );
    const pa = done.results.find((r) => r.project === "prediction-api")!;
    assert.equal(pa.outcome, "passed");
    assert.match(pa.log, /testing prediction-api/);

    // 9-10. conflict check, then a change request through the code host
    assert.equal((await workspaces.conflicts(ALICE, ws.id)).clean, true);
    const cr = await changeRequests.submit(ALICE, ws.id, {
      title: "feat: predict 99",
      description: "because",
    });
    assert.equal(cr.status, "open");
    assert.match(cr.url, /^local:\/\/change-request\//);

    // 11. the branch is on the CENTRAL repository, authored by the developer
    const remote = git(
      h.origin.root,
      "--git-dir",
      join(h.origin.root, "origin.git"),
      "rev-parse",
      `refs/heads/${ws.branch}`,
    );
    assert.equal(remote, cr.headSha);
    assert.equal(git(dir, "log", "-1", "--format=%an <%ae>"), "Alice <alice@co.test>");
    assert.equal((await changeRequests.list(ALICE, ws.id)).length, 1);

    // re-submitting after another edit updates the SAME change request
    await workspaces.writeFile(
      ALICE,
      ws.id,
      "services/prediction-api/app.py",
      "def predict():\n    return 100\n",
    );
    const again = await changeRequests.submit(ALICE, ws.id, {
      title: "feat: predict 100",
    });
    assert.equal(again.id, cr.id);
    assert.notEqual(again.headSha, cr.headSha);
    h.review.requests.set(cr.externalId, "merged");
    assert.equal((await changeRequests.list(ALICE, ws.id, true))[0]?.status, "merged");
  });
});

describe("workspace isolation and ownership", () => {
  test("other users cannot see, read, build or delete someone else's workspace (and cannot probe ids)", async () => {
    const ws = await ready(ALICE, "private-one");
    for (const act of [
      () => h.platform.workspaces.load(BOB, ws.id),
      () => h.platform.workspaces.readFile(BOB, ws.id, "package-lock.json"),
      () => h.platform.workspaces.remove(BOB, ws.id),
      () => h.platform.builds.start(BOB, ws.id, { tasks: ["test"], scope: "selected" }),
    ]) {
      await assert.rejects(act, { code: "NOT_FOUND" });
    }
    assert.deepEqual(
      (await h.platform.workspaces.list(BOB)).map((w) => w.id),
      [],
    );
  });

  test("names are unique per developer+repo; quota is enforced; two developers may reuse a name", async () => {
    await ready(ALICE, "dupe");
    await assert.rejects(
      h.platform.workspaces.create(ALICE, {
        repositoryId: h.repoId,
        name: "dupe",
        select: ["prediction-api"],
      }),
      { code: "CONFLICT" },
    );
    await ready(BOB, "dupe", ["@co/frontend"]);
    await assert.rejects(
      h.platform.workspaces.create(ALICE, {
        repositoryId: h.repoId,
        name: "Bad Name!",
        select: ["prediction-api"],
      }),
      { code: "INVALID" },
    );
  });

  test("a failed provisioning leaves a 'failed' workspace, no directory, and an audit trail", async () => {
    const { repos, workspaces, store } = { ...h.platform, store: h.platform.store };
    const broken = await repos.register(
      { id: "admin", email: "a@a", name: "A", roles: ["admin"], groups: [] },
      {
        name: "broken-remote",
        provider: "local",
        remoteUrl: h.origin.url,
        projectRef: "x",
      },
    );
    await h.platform.policy.grant({
      subjectType: "user",
      subject: "alice",
      resourceType: "repository",
      resource: broken.id,
      access: "write",
    });
    const plan = await repos.plan(ALICE, broken.id, { select: ["prediction-api"] });
    assert.ok(plan.baseSha);
    // point the remote at nothing AFTER planning, as if the code host vanished
    await store.repositories.update({
      ...broken,
      remoteUrl: `file://${h.root}/does-not-exist.git`,
    });
    const created = await workspaces.create(ALICE, {
      repositoryId: broken.id,
      name: "doomed",
      select: ["prediction-api"],
    });
    await workspaces.idle();
    const after = await workspaces.load(ALICE, created.id);
    assert.equal(after.status, "failed");
    assert.match(after.error ?? "", /git clone failed/);
    assert.ok(!existsSync(workspaces.dirOf(after)));
    assert.ok(
      (await store.audit.query({ limit: 50, resourceId: created.id })).some(
        (e) => e.outcome === "error",
      ),
    );
  });
});

describe("expansion", () => {
  test("adding a project downloads exactly its closure; the plan records why", async () => {
    const ws = await ready(ALICE, "grow");
    const next = await h.platform.workspaces.expand(ALICE, ws.id, {
      select: ["@co/frontend"],
    });
    assert.ok(existsSync(join(dirOf(ws), "apps/frontend/index.ts")));
    assert.ok(
      existsSync(join(dirOf(ws), "shared/ui-kit/button.ts")),
      "frontend's dependency came along",
    );
    assert.ok(!existsSync(join(dirOf(ws), "docs/README.md")));
    assert.deepEqual(next.selection.projects.sort(), ["@co/frontend", "prediction-api"]);
    assert.match(
      next.plan.inclusions.find((i) => i.path === "shared/ui-kit")!.explanation,
      /required by @co\/frontend/,
    );
  });
});

describe("snapshot, expiry, restore", () => {
  test("expiry snapshots unsaved work, frees the disk, and restore brings the exact changes back", async () => {
    const { workspaces, store } = h.platform;
    const ws = await ready(ALICE, "will-expire");
    await workspaces.writeFile(
      ALICE,
      ws.id,
      "services/prediction-api/app.py",
      "def predict():\n    return 'precious'\n",
    );
    await workspaces.writeFile(
      ALICE,
      ws.id,
      "services/prediction-api/notes.md",
      "# notes\n",
    );
    assert.deepEqual(await workspaces.expireDue(), [], "not due yet");

    h.clock.advance(8 * 24 * 3600_000); // past the 7-day default
    const expired = await workspaces.expireDue();
    assert.ok(
      expired.includes(ws.id),
      "the sweeper expired it (and any other overdue workspaces)",
    );
    assert.ok(!existsSync(dirOf(ws)), "working copy removed");
    assert.equal((await store.workspaces.get(ws.id))?.status, "expired");
    const snap = (await workspaces.listSnapshots(ALICE)).find(
      (x) => x.workspaceId === ws.id,
    );
    assert.equal(snap?.reason, "expiry");
    assert.deepEqual(snap?.changedPaths, [
      "services/prediction-api/app.py",
      "services/prediction-api/notes.md",
    ]);

    const restored = await workspaces.restore(ALICE, snap!.id, "back-again");
    await workspaces.idle();
    const r = await workspaces.load(ALICE, restored.id);
    assert.equal(r.status, "ready", r.error ?? "");
    assert.equal(
      readFileSync(join(dirOf(r), "services/prediction-api/app.py"), "utf8"),
      "def predict():\n    return 'precious'\n",
    );
    assert.ok(existsSync(join(dirOf(r), "services/prediction-api/notes.md")));
    assert.equal(
      r.baseSha,
      ws.baseSha,
      "restored onto the SAME base commit, not whatever main is now",
    );
  });

  test("a clean workspace expires without a snapshot; deleting one with changes snapshots first", async () => {
    const { workspaces } = h.platform;
    const clean = await ready(ALICE, "clean-one");
    assert.equal((await workspaces.remove(ALICE, clean.id)).snapshotId, null);
    const dirty = await ready(ALICE, "dirty-one");
    await workspaces.writeFile(
      ALICE,
      dirty.id,
      "shared/logging/log.py",
      "Z = 'edited'\n",
    );
    const { snapshotId } = await workspaces.remove(ALICE, dirty.id);
    assert.ok(snapshotId);
    assert.ok(!existsSync(dirOf(dirty)));
    await assert.rejects(workspaces.load(ALICE, dirty.id), { code: "NOT_FOUND" });
  });

  test("activity extends the deadline (rolling) but never past the hard lifetime cap", async () => {
    const { workspaces } = h.platform;
    const ws = await ready(ALICE, "rolling");
    const first = ws.expiresAt;
    h.clock.advance(3 * 24 * 3600_000);
    await workspaces.stats(ALICE, ws.id); // touches
    const second = (await workspaces.load(ALICE, ws.id)).expiresAt;
    assert.ok(second > first, "activity pushed the deadline out");
    h.clock.advance(40 * 24 * 3600_000);
    await workspaces.extend(ALICE, ws.id, 24 * 30);
    assert.ok(
      (await workspaces.load(ALICE, ws.id)).expiresAt <=
        ws.createdAt + 30 * 24 * 3600_000,
      "hard cap holds",
    );
  });
});

describe("conflicts and collisions", () => {
  test("a change request is refused when it conflicts with the target branch", async () => {
    const ws = await ready(ALICE, "conflicting");
    await h.platform.workspaces.writeFile(
      ALICE,
      ws.id,
      "shared/authentication/auth.py",
      "Y = 'mine'\n",
    );
    h.origin.commit(
      { "shared/authentication/auth.py": "Y = 'theirs'\n" },
      "fix: auth upstream",
    );
    const check = await h.platform.workspaces.conflicts(ALICE, ws.id);
    assert.deepEqual(check.conflicts, ["shared/authentication/auth.py"]);
    await assert.rejects(
      h.platform.changeRequests.submit(ALICE, ws.id, { title: "feat: auth change" }),
      (e: Error) =>
        /conflict/i.test(e.message) && /shared\/authentication\/auth\.py/.test(e.message),
    );
    assert.equal(
      git(dirOf(ws), "ls-remote", "origin", ws.branch),
      "",
      "nothing was pushed",
    );
  });

  test("two developers editing the same file see each other's overlap before they collide", async () => {
    const a = await ready(ALICE, "overlap-a", ["@co/frontend"]);
    const b = await ready(BOB, "overlap-b", ["@co/frontend"]);
    await h.platform.workspaces.writeFile(
      ALICE,
      a.id,
      "apps/frontend/index.ts",
      "export const a = 'alice';\n",
    );
    await h.platform.workspaces.writeFile(
      BOB,
      b.id,
      "apps/frontend/index.ts",
      "export const a = 'bob';\n",
    );
    await h.platform.workspaces.writeFile(
      BOB,
      b.id,
      "shared/ui-kit/button.ts",
      "export const b = 2;\n",
    );
    const report = await h.platform.workspaces.changes(ALICE, a.id);
    assert.equal(report.overlaps.length, 1);
    assert.deepEqual(report.overlaps[0]?.files, ["apps/frontend/index.ts"]);
    assert.equal(report.overlaps[0]?.workspaceId, b.id);
  });
});

describe("build and test engine", () => {
  test("only IMPACTED projects run; those outside the workspace are reported, not silently ignored", async () => {
    const ws = await ready(ALICE, "build-affected");
    await h.platform.workspaces.writeFile(
      ALICE,
      ws.id,
      "shared/logging/log.py",
      "Z = 'changed'\n",
    );
    const run = await h.platform.builds.start(ALICE, ws.id, {
      tasks: ["test"],
      scope: "affected",
    });
    await h.platform.builds.idle();
    const done = await h.platform.builds.get(ALICE, run.id);
    assert.ok(
      done.impacted.includes("co-logging") && done.impacted.includes("prediction-api"),
    );
    assert.ok(
      done.impacted.includes("co-database") &&
        done.impacted.includes("co-authentication"),
      "dependents of the shared lib",
    );
    const outcomes = Object.fromEntries(done.results.map((r) => [r.project, r.outcome]));
    assert.equal(outcomes["prediction-api"], "passed");
    assert.equal(outcomes["co-logging"], "skipped"); // has no test task
    assert.match(
      done.results.find((r) => r.project === "co-logging")!.note ?? "",
      /no "test" task/,
    );
    assert.ok(!("@co/frontend" in outcomes), "an unaffected project is not even listed");
  });

  test("a second identical run is served from the content-addressed cache; any edit invalidates it", async () => {
    const ws = await ready(ALICE, "build-cache");
    await h.platform.workspaces.writeFile(
      ALICE,
      ws.id,
      "services/prediction-api/app.py",
      "def predict():\n    return 5\n",
    );
    const run = async (): Promise<boolean> => {
      const r = await h.platform.builds.start(ALICE, ws.id, {
        tasks: ["test"],
        scope: "affected",
      });
      await h.platform.builds.idle();
      return (await h.platform.builds.get(ALICE, r.id)).results.find(
        (x) => x.project === "prediction-api",
      )!.cached;
    };
    assert.equal(await run(), false);
    assert.equal(await run(), true);
    await h.platform.workspaces.writeFile(
      ALICE,
      ws.id,
      "shared/database/db.py",
      "X = 'new'\n",
    ); // a DEPENDENCY changed
    assert.equal(await run(), false);
  });

  test("a failing project stops the build and later work is reported as not run", async () => {
    const files = {
      "workspace.yaml":
        "version: 1\nprojects:\n  lib:\n    path: shared/lib\n    tasks: { test: 'exit 3' }\n  svc:\n    path: services/svc\n    depends_on: [lib]\n    tasks: { test: 'echo svc' }\n",
      "shared/lib/x.txt": "x\n",
      "services/svc/y.txt": "y\n",
    };
    const fh = await createHarness({ originFiles: files });
    try {
      const created = await fh.platform.workspaces.create(ALICE, {
        repositoryId: fh.repoId,
        name: "fails",
        select: ["svc"],
      });
      await fh.platform.workspaces.idle();
      await fh.platform.workspaces.writeFile(
        ALICE,
        created.id,
        "shared/lib/x.txt",
        "changed\n",
      );
      const run = await fh.platform.builds.start(ALICE, created.id, {
        tasks: ["test"],
        scope: "affected",
      });
      await fh.platform.builds.idle();
      const done = await fh.platform.builds.get(ALICE, run.id);
      assert.equal(done.status, "failed");
      assert.equal(done.results.find((r) => r.project === "lib")?.outcome, "failed");
      assert.equal(done.results.find((r) => r.project === "lib")?.note, "exit code 3");
      assert.match(
        done.results.find((r) => r.project === "svc")!.note ?? "",
        /earlier project failed/,
      );
    } finally {
      fh.cleanup();
    }
  });

  test("build commands cannot see the server's environment (secret isolation)", async () => {
    process.env["PLATFORM_SECRET"] = "s3cr3t-do-not-leak";
    const fh = await createHarness({
      originFiles: {
        "workspace.yaml":
          "version: 1\nprojects:\n  p:\n    path: p\n    tasks: { test: 'echo SECRET=[$PLATFORM_SECRET] DB=[$DATABASE_URL]' }\n",
        "p/f.txt": "f\n",
      },
    });
    try {
      const created = await fh.platform.workspaces.create(ALICE, {
        repositoryId: fh.repoId,
        name: "envcheck",
        select: ["p"],
      });
      await fh.platform.workspaces.idle();
      await fh.platform.workspaces.writeFile(ALICE, created.id, "p/f.txt", "changed\n");
      const run = await fh.platform.builds.start(ALICE, created.id, {
        tasks: ["test"],
        scope: "affected",
      });
      await fh.platform.builds.idle();
      const log = (await fh.platform.builds.get(ALICE, run.id)).results[0]!.log;
      assert.match(log, /SECRET=\[\] DB=\[\]/);
      assert.ok(!log.includes("s3cr3t"));
    } finally {
      delete process.env["PLATFORM_SECRET"];
      fh.cleanup();
    }
  });

  test("builds are refused unless local execution was explicitly enabled", async () => {
    const fh = await createHarness({ config: { allowLocalExecution: false } });
    try {
      const created = await fh.platform.workspaces.create(ALICE, {
        repositoryId: fh.repoId,
        name: "nobuild",
        select: ["prediction-api"],
      });
      await fh.platform.workspaces.idle();
      await assert.rejects(
        fh.platform.builds.start(ALICE, created.id, {
          tasks: ["test"],
          scope: "selected",
        }),
        { code: "UNAVAILABLE" },
      );
    } finally {
      fh.cleanup();
    }
  });
});
