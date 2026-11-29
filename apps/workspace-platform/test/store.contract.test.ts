import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  AuditEvent,
  RepositoryRecord,
  WorkspaceRecord,
} from "../src/domain/types.ts";
import type { Store } from "../src/ports.ts";
import { storeBackends } from "./support/stores.ts";

const repo = (id = "rep_1", name = "mono"): RepositoryRecord => ({
  id,
  name,
  provider: "gitlab",
  remoteUrl: "https://gitlab.example.com/co/mono.git",
  defaultBranch: "main",
  projectRef: "co/mono",
  credentialRef: "mono-token",
  lastSyncedAt: null,
  lastSyncedSha: null,
  createdAt: 1,
});

const workspace = (id: string, over: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({
  id,
  ownerId: "u1",
  repositoryId: "rep_1",
  name: "my-ws",
  status: "ready",
  baseRef: "main",
  baseSha: "a".repeat(40),
  branch: `ws/u1/${id}`,
  selection: { projects: ["prediction-api"], extraPaths: [] },
  plan: {
    roots: ["prediction-api"],
    inclusions: [],
    paths: ["services/prediction-api"],
    cycles: [],
    warnings: [],
  },
  dir: `u1/${id}`,
  error: null,
  createdAt: 10,
  updatedAt: 10,
  lastActiveAt: 10,
  expiresAt: 1000,
  ...over,
});

const audit = (id: string, at: number, over: Partial<AuditEvent> = {}): AuditEvent => ({
  id,
  at,
  actor: "u1",
  action: "workspace.create",
  resourceType: "workspace",
  resourceId: "wsp_1",
  repositoryId: "rep_1",
  outcome: "success",
  detail: { n: 1 },
  ...over,
});

for (const backend of storeBackends) {
  describe(`Store contract: ${backend.name}`, { skip: !backend.available }, () => {
    async function withStore(fn: (s: Store) => Promise<void>): Promise<void> {
      const { store, close } = await backend.make();
      try {
        await store.repositories.insert(repo());
        await fn(store);
      } finally {
        await close();
      }
    }

    test("repositories: round trip, update, unique name", () =>
      withStore(async (s) => {
        assert.deepEqual(await s.repositories.get("rep_1"), repo());
        await s.repositories.update({
          ...repo(),
          lastSyncedAt: 5,
          lastSyncedSha: "b".repeat(40),
        });
        assert.equal((await s.repositories.get("rep_1"))?.lastSyncedAt, 5);
        await assert.rejects(s.repositories.insert(repo("rep_2", "mono")), {
          code: "CONFLICT",
        });
        await s.repositories.insert(repo("rep_2", "another"));
        assert.deepEqual(
          (await s.repositories.list()).map((r) => r.name),
          ["another", "mono"],
        );
        assert.equal(await s.repositories.get("nope"), undefined);
      }));

    test("workspaces: JSON fields survive, ownership listing excludes deleted", () =>
      withStore(async (s) => {
        await s.workspaces.insert(workspace("wsp_1"));
        await s.workspaces.insert(workspace("wsp_2", { name: "other", createdAt: 20 }));
        await s.workspaces.insert(
          workspace("wsp_3", { name: "gone", status: "deleted", createdAt: 30 }),
        );
        assert.deepEqual((await s.workspaces.get("wsp_1"))?.plan.paths, [
          "services/prediction-api",
        ]);
        assert.deepEqual(
          (await s.workspaces.listByOwner("u1")).map((w) => w.id),
          ["wsp_2", "wsp_1"],
        );
        assert.deepEqual(await s.workspaces.listByOwner("u2"), []);
      }));

    test("workspaces: a live name is unique per owner+repo, but a deleted one can be reused", () =>
      withStore(async (s) => {
        await s.workspaces.insert(workspace("wsp_1"));
        await assert.rejects(s.workspaces.insert(workspace("wsp_2")), {
          code: "CONFLICT",
        });
        await s.workspaces.update(workspace("wsp_1", { status: "deleted" }));
        await s.workspaces.insert(workspace("wsp_2")); // name free again
        await assert.rejects(
          s.workspaces.insert(workspace("wsp_3", { branch: "ws/u1/wsp_2", name: "x" })),
          { code: "CONFLICT" },
        );
      }));

    test("workspaces: active-by-repository and expiry queries use live statuses only", () =>
      withStore(async (s) => {
        await s.workspaces.insert(workspace("wsp_1", { name: "a", expiresAt: 100 }));
        await s.workspaces.insert(workspace("wsp_2", { name: "b", expiresAt: 500 }));
        await s.workspaces.insert(
          workspace("wsp_3", { name: "c", expiresAt: 100, status: "expired" }),
        );
        assert.deepEqual(
          (await s.workspaces.listActiveByRepository("rep_1")).map((w) => w.id).sort(),
          ["wsp_1", "wsp_2"],
        );
        assert.deepEqual(
          (await s.workspaces.listExpiredBefore(200)).map((w) => w.id),
          ["wsp_1"],
        );
      }));

    test("snapshots, change requests, builds round-trip with JSON columns", () =>
      withStore(async (s) => {
        await s.workspaces.insert(workspace("wsp_1"));
        await s.snapshots.insert({
          id: "snp_1",
          workspaceId: "wsp_1",
          repositoryId: "rep_1",
          ownerId: "u1",
          baseSha: "a".repeat(40),
          selection: { projects: ["p"], extraPaths: ["x"] },
          patchFile: "u1/snp_1.patch",
          changedPaths: ["a", "b"],
          reason: "manual",
          createdAt: 5,
        });
        assert.deepEqual((await s.snapshots.get("snp_1"))?.changedPaths, ["a", "b"]);
        assert.equal((await s.snapshots.listByOwner("u1")).length, 1);

        const cr = {
          id: "chr_1",
          workspaceId: "wsp_1",
          repositoryId: "rep_1",
          externalId: "7",
          url: "https://x/mr/7",
          title: "t",
          sourceBranch: "ws/u1/wsp_1",
          targetBranch: "main",
          headSha: "c".repeat(40),
          status: "open" as const,
          createdBy: "u1",
          createdAt: 1,
          updatedAt: 1,
        };
        await s.changeRequests.insert(cr);
        await s.changeRequests.update({ ...cr, status: "merged", updatedAt: 9 });
        assert.equal(
          (await s.changeRequests.listByWorkspace("wsp_1"))[0]?.status,
          "merged",
        );

        const b = {
          id: "bld_1",
          workspaceId: "wsp_1",
          createdBy: "u1",
          tasks: ["test"],
          scope: "affected" as const,
          status: "running" as const,
          impacted: ["p"],
          results: [],
          createdAt: 1,
          finishedAt: null,
        };
        await s.builds.insert(b);
        const result = {
          project: "p",
          task: "test",
          outcome: "passed" as const,
          note: null,
          cached: false,
          durationMs: 3,
          log: "ok",
        };
        await s.builds.update({
          ...b,
          status: "passed",
          results: [result],
          finishedAt: 4,
        });
        const got = await s.builds.get("bld_1");
        assert.equal(got?.status, "passed");
        assert.deepEqual(got?.results, [result]);
        assert.equal(got?.finishedAt, 4);
      }));

    test("permissions: grant, reject duplicates, revoke", () =>
      withStore(async (s) => {
        const p = {
          id: "prm_1",
          subjectType: "group" as const,
          subject: "ml-team",
          resourceType: "project" as const,
          resource: "rep_1:prediction-api",
          access: "write" as const,
        };
        await s.permissions.insert(p);
        await assert.rejects(s.permissions.insert({ ...p, id: "prm_2" }), {
          code: "CONFLICT",
        });
        assert.deepEqual(await s.permissions.list(), [p]);
        await s.permissions.delete("prm_1");
        assert.deepEqual(await s.permissions.list(), []);
      }));

    test("audit: append-only, filtered, newest first, limited", () =>
      withStore(async (s) => {
        await s.audit.append(audit("a1", 1));
        await s.audit.append(audit("a2", 2, { actor: "u2" }));
        await s.audit.append(
          audit("a3", 3, {
            resourceId: "wsp_9",
            repositoryId: null,
            detail: { nested: { x: [1] } },
          }),
        );
        assert.deepEqual(
          (await s.audit.query({ limit: 10 })).map((e) => e.id),
          ["a3", "a2", "a1"],
        );
        assert.deepEqual(
          (await s.audit.query({ limit: 10, actor: "u2" })).map((e) => e.id),
          ["a2"],
        );
        assert.deepEqual(
          (await s.audit.query({ limit: 10, repositoryId: "rep_1" })).map((e) => e.id),
          ["a2", "a1"],
        );
        assert.equal((await s.audit.query({ limit: 1 })).length, 1);
        assert.deepEqual(
          (await s.audit.query({ limit: 1, resourceId: "wsp_9" }))[0]?.detail,
          { nested: { x: [1] } },
        );
      }));
  });
}
