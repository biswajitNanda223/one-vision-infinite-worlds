import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN, ALICE, BOB, createHarness, token } from "./support/harness.ts";
import type { Harness } from "./support/harness.ts";

let h: Harness;
let api: { base: string; close(): void };
before(async () => {
  h = await createHarness();
  api = await h.serve();
});
after(() => {
  api.close();
  h.cleanup();
});

// oxlint-disable-next-line typescript/no-explicit-any -- test helper: responses are asserted structurally
type Json = any;

async function call(
  path: string,
  o: { who?: Parameters<typeof token>[0] | null; method?: string; body?: unknown } = {},
): Promise<{ status: number; json: Json; text: string }> {
  const res = await fetch(api.base + path, {
    method: o.method ?? (o.body ? "POST" : "GET"),
    headers: {
      "content-type": "application/json",
      ...(o.who === null ? {} : { authorization: `Bearer ${token(o.who ?? ALICE)}` }),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

describe("authentication", () => {
  test("every /v1 route requires a bearer token; health, readiness and metrics do not", async () => {
    for (const path of [
      "/v1/me",
      "/v1/repositories",
      "/v1/workspaces",
      "/v1/snapshots",
    ]) {
      assert.equal(
        (await call(path, { who: null })).status,
        400,
        `${path}: missing header is a client error`,
      );
    }
    const bad = await fetch(`${api.base}/v1/me`, {
      headers: { authorization: "Bearer nonsense" },
    });
    assert.equal(bad.status, 401);
    const malformed = await fetch(`${api.base}/v1/me`, {
      headers: { authorization: "Basic abc" },
    });
    assert.equal(malformed.status, 401);
    assert.equal((await call("/health", { who: null })).status, 200);
    assert.equal((await call("/ready", { who: null })).status, 200);
    assert.match(
      (await call("/metrics", { who: null })).text,
      /audit_write_failures_total 0/,
    );
    assert.deepEqual((await call("/v1/me")).json.roles, ["developer"]);
  });
});

describe("the whole workflow over HTTP", () => {
  test("register -> grant -> discover -> plan -> create -> poll -> inspect -> edit -> build -> submit -> delete", async () => {
    const admin = (path: string, body?: unknown, method?: string) =>
      call(path, {
        who: ADMIN,
        ...(body !== undefined ? { body } : {}),
        ...(method ? { method } : {}),
      });

    // admin onboards a second repository and grants a group access
    const reg = await admin("/v1/repositories", {
      name: "second-repo",
      provider: "local",
      remoteUrl: h.origin.url,
      projectRef: "co/second",
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.credentialRef, null);
    const grant = await admin("/v1/permissions", {
      subjectType: "group",
      subject: "ml-team",
      resourceType: "repository",
      resource: reg.json.id,
      access: "write",
    });
    assert.equal(grant.status, 201);

    // developers cannot do admin things
    assert.equal((await call("/v1/permissions", { who: ALICE })).status, 403);
    assert.equal(
      (
        await call("/v1/repositories", {
          who: ALICE,
          body: {
            name: "x1",
            provider: "local",
            remoteUrl: "file:///x",
            projectRef: "x",
          },
        })
      ).status,
      403,
    );
    assert.equal((await call("/v1/audit", { who: ALICE })).status, 403);

    // repository list contains ONLY what Alice may see, and never exposes credential references
    const repos = await call("/v1/repositories");
    assert.deepEqual(repos.json.map((r: { name: string }) => r.name).sort(), [
      "company-monorepo",
      "second-repo",
    ]);
    assert.ok(!repos.text.includes("credentialRef"));

    const projects = await call(`/v1/repositories/${h.repoId}/projects`);
    assert.ok(
      projects.json.projects
        .find((p: { name: string }) => p.name === "prediction-api")
        .dependsOn.includes("co-database"),
    );

    const plan = await call(`/v1/repositories/${h.repoId}/plan`, {
      body: { select: ["prediction-api"] },
    });
    assert.equal(plan.status, 200);
    assert.ok(plan.json.estimate.bytes < plan.json.repository.bytes);

    // creation is asynchronous: 202 now, 'ready' shortly
    const created = await call("/v1/workspaces", {
      body: { repositoryId: h.repoId, name: "http-flow", select: ["prediction-api"] },
    });
    assert.equal(created.status, 202);
    assert.equal(created.json.status, "creating");
    assert.ok(
      !("dir" in created.json) && !created.text.includes(h.root),
      "the server's storage path is never exposed",
    );
    const id = created.json.id as string;
    await h.platform.workspaces.idle();
    assert.equal((await call(`/v1/workspaces/${id}`)).json.status, "ready");

    // another user can neither see it nor tell that it exists
    assert.equal((await call(`/v1/workspaces/${id}`, { who: BOB })).status, 404);
    assert.equal((await call(`/v1/workspaces/${id}/tree`, { who: BOB })).status, 404);

    // remote vs local, over the wire
    const tree = await call(`/v1/workspaces/${id}/tree`);
    assert.equal(
      tree.json.find((e: { name: string }) => e.name === "apps").state,
      "remote",
    );
    const stats = await call(`/v1/workspaces/${id}/stats`);
    assert.ok(stats.json.remoteBytes > stats.json.localBytes);

    // edit through the API, then build and submit
    assert.equal(
      (
        await call(`/v1/workspaces/${id}/content`, {
          method: "PUT",
          body: {
            path: "services/prediction-api/app.py",
            content: "def predict():\n    return 'http'\n",
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (await call(`/v1/workspaces/${id}/content?path=services/prediction-api/app.py`))
        .json.content,
      "def predict():\n    return 'http'\n",
    );
    assert.equal(
      (await call(`/v1/workspaces/${id}/content?path=../../etc/passwd`)).status,
      400,
    );
    assert.equal(
      (await call(`/v1/workspaces/${id}/content?path=.git/config`)).status,
      403,
    );

    const build = await call(`/v1/workspaces/${id}/builds`, {
      body: { tasks: ["test"] },
    });
    assert.equal(build.status, 202);
    await h.platform.builds.idle();
    assert.equal((await call(`/v1/builds/${build.json.id}`)).json.status, "passed");
    assert.equal((await call(`/v1/builds/${build.json.id}`, { who: BOB })).status, 404);

    const cr = await call(`/v1/workspaces/${id}/change-requests`, {
      body: { title: "feat: http flow" },
    });
    assert.equal(cr.status, 201, cr.text);
    assert.equal((await call(`/v1/workspaces/${id}/change-requests`)).json.length, 1);

    // lifecycle: snapshot, delete, and the audit trail records all of it
    assert.equal(
      (await call(`/v1/workspaces/${id}/snapshots`, { body: {} })).status,
      201,
    );
    assert.equal((await call(`/v1/workspaces/${id}`, { method: "DELETE" })).status, 200);
    assert.equal((await call(`/v1/workspaces/${id}`)).status, 404);
    const actions = (await call("/v1/audit?limit=200", { who: ADMIN })).json
      .filter((e: { resourceId: string }) => e.resourceId === id)
      .map((e: { action: string }) => e.action);
    for (const a of [
      "workspace.create",
      "workspace.write",
      "build.start",
      "change-request.create",
      "workspace.snapshot",
      "workspace.delete",
    ])
      assert.ok(actions.includes(a), `audit has ${a}`);
    assert.match(
      (await call("/metrics", { who: null })).text,
      /workspaces_created_total 1/,
    );
  });

  test("input validation returns 400 with a reason, never a 500", async () => {
    const cases: [string, unknown][] = [
      [
        "/v1/workspaces",
        { repositoryId: h.repoId, name: "BAD NAME", select: ["prediction-api"] },
      ],
      [
        "/v1/workspaces",
        { repositoryId: h.repoId, name: "ok-name", select: "prediction-api" },
      ],
      [
        "/v1/workspaces",
        { repositoryId: h.repoId, name: "ok-name", select: ["no-such-project"] },
      ],
      [
        "/v1/workspaces",
        {
          repositoryId: h.repoId,
          name: "ok-name",
          select: ["prediction-api"],
          extraPaths: ["../../etc"],
        },
      ],
      [
        "/v1/workspaces",
        {
          repositoryId: h.repoId,
          name: "ok-name",
          select: ["prediction-api"],
          ttlHours: -3,
        },
      ],
      [`/v1/repositories/${h.repoId}/plan`, { select: [] }],
      [
        `/v1/repositories/${h.repoId}/plan`,
        { select: ["prediction-api"], ref: "--upload-pack=evil" },
      ],
    ];
    for (const [path, body] of cases) {
      const r = await call(path, { body });
      assert.equal(
        r.status,
        400,
        `${path} ${JSON.stringify(body)} -> ${r.status} ${r.text}`,
      );
      assert.ok(r.json.error.message);
    }
    assert.equal(
      (
        await call(`/v1/repositories/${h.repoId}/plan`, {
          body: { select: ["prediction-api"], ref: "no-such-branch" },
        })
      ).status,
      404,
    );
  });
});
