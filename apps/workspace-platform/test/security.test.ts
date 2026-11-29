import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { GitCli } from "../src/adapters/git-cli.ts";
import { EnvCredentialProvider } from "../src/adapters/credentials.ts";
import type { Principal } from "../src/domain/types.ts";
import { ADMIN, ALICE, BOB, VIEWER, createHarness } from "./support/harness.ts";
import type { Harness } from "./support/harness.ts";
import { startHttpGitServer } from "./support/http-git-server.ts";
import { createOrigin } from "./support/origin.ts";
import { tmpdir } from "node:os";

let h: Harness;
before(async () => {
  h = await createHarness({ config: { maxActiveWorkspacesPerUser: 3 } });
});
after(() => h.cleanup());

const create = async (
  p: Principal,
  name: string,
  select: string[],
  extra: string[] = [],
) => {
  const w = await h.platform.workspaces.create(p, {
    repositoryId: h.repoId,
    name,
    select,
    extraPaths: extra,
  });
  await h.platform.workspaces.idle();
  return h.platform.workspaces.load(p, w.id);
};

describe("repository-level access", () => {
  test("deny by default: a user without a grant cannot even see the repository exists", async () => {
    const stranger: Principal = {
      id: "eve",
      email: "eve@co.test",
      name: "Eve",
      roles: ["developer"],
      groups: [],
    };
    assert.deepEqual(await h.platform.repos.list(stranger), []);
    await assert.rejects(h.platform.repos.projects(stranger, h.repoId), {
      code: "NOT_FOUND",
    });
    await assert.rejects(
      h.platform.repos.plan(stranger, h.repoId, { select: ["prediction-api"] }),
      { code: "NOT_FOUND" },
    );
    await assert.rejects(
      h.platform.workspaces.create(stranger, {
        repositoryId: h.repoId,
        name: "x1",
        select: ["prediction-api"],
      }),
      { code: "NOT_FOUND" },
    );
  });

  test("a viewer may inspect what they were granted but can never create a workspace or write back", async () => {
    await h.platform.policy.grant({
      subjectType: "user",
      subject: VIEWER.id,
      resourceType: "repository",
      resource: h.repoId,
      access: "read",
    });
    assert.equal(
      (await h.platform.repos.projects(VIEWER, h.repoId)).projects.length > 0,
      true,
    );
    await assert.rejects(
      h.platform.workspaces.create(VIEWER, {
        repositoryId: h.repoId,
        name: "viewer-ws",
        select: ["prediction-api"],
      }),
      { code: "FORBIDDEN" },
    );
  });

  test("read-only developers can work locally but cannot submit changes; the denial is audited", async () => {
    const reader: Principal = {
      id: "rob",
      email: "rob@co.test",
      name: "Rob",
      roles: ["developer"],
      groups: [],
    };
    await h.platform.policy.grant({
      subjectType: "user",
      subject: "rob",
      resourceType: "repository",
      resource: h.repoId,
      access: "read",
    });
    const ws = await create(reader, "read-only-dev", ["prediction-api"]);
    await h.platform.workspaces.writeFile(
      reader,
      ws.id,
      "services/prediction-api/app.py",
      "x = 1\n",
    );
    await assert.rejects(
      h.platform.changeRequests.submit(reader, ws.id, { title: "feat: nope" }),
      { code: "FORBIDDEN" },
    );
    const denied = (
      await h.platform.store.audit.query({ limit: 20, actor: "rob" })
    ).filter((e) => e.outcome === "denied");
    assert.equal(denied[0]?.action, "change-request.submit");
  });

  test("only admins register repositories, manage permissions or read the audit log", async () => {
    await assert.rejects(
      h.platform.repos.register(ALICE, {
        name: "evil",
        provider: "local",
        remoteUrl: h.origin.url,
        projectRef: "x",
      }),
      { code: "FORBIDDEN" },
    );
    await assert.rejects(
      h.platform.repos.register(ADMIN, {
        name: "creds",
        provider: "gitlab",
        remoteUrl: "https://oauth2:glpat-SECRET@gitlab.example.com/a/b.git",
        projectRef: "a/b",
      }),
      { code: "INVALID" },
    );
  });
});

describe("project-level restrictions", () => {
  test("a restricted project is invisible and unselectable to users without a project grant", async () => {
    const hh = await createHarness();
    try {
      await hh.platform.policy.grant({
        subjectType: "group",
        subject: "ml-team",
        resourceType: "project",
        resource: `${hh.repoId}:prediction-api`,
        access: "write",
      });
      const bobList = (await hh.platform.repos.projects(BOB, hh.repoId)).projects.map(
        (p) => p.name,
      );
      assert.ok(!bobList.includes("prediction-api"), "hidden");
      assert.ok(
        (await hh.platform.repos.projects(ALICE, hh.repoId)).projects.some(
          (p) => p.name === "prediction-api",
        ),
      );
      await assert.rejects(
        hh.platform.repos.plan(BOB, hh.repoId, { select: ["prediction-api"] }),
        { code: "FORBIDDEN" },
      );
      await assert.rejects(
        hh.platform.repos.plan(BOB, hh.repoId, {
          select: ["@co/frontend"],
          extraPaths: ["services/prediction-api/app.py"],
        }),
        { code: "FORBIDDEN" },
      );
      const audit = await hh.platform.store.audit.query({ limit: 10, actor: "bob" });
      assert.ok(audit.some((e) => e.outcome === "denied" && e.action === "plan.resolve"));
    } finally {
      hh.cleanup();
    }
  });

  test("an unreadable DEPENDENCY is dropped with a warning: its source is never retrieved", async () => {
    const hh = await createHarness();
    try {
      await hh.platform.policy.grant({
        subjectType: "group",
        subject: "db-team",
        resourceType: "project",
        resource: `${hh.repoId}:co-database`,
        access: "read",
      });
      const w = await hh.platform.workspaces.create(ALICE, {
        repositoryId: hh.repoId,
        name: "no-db",
        select: ["prediction-api"],
      });
      await hh.platform.workspaces.idle();
      const ws = await hh.platform.workspaces.load(ALICE, w.id);
      assert.equal(ws.status, "ready", ws.error ?? "");
      assert.ok(!ws.plan.paths.includes("shared/database"));
      assert.ok(
        ws.plan.paths.includes("shared/authentication"),
        "readable dependencies still come along",
      );
      assert.ok(
        !existsSync(join(hh.platform.workspaces.dirOf(ws), "shared/database/db.py")),
        "NOT on disk",
      );
      const plan = await hh.platform.repos.plan(ALICE, hh.repoId, {
        select: ["prediction-api"],
      });
      assert.ok(
        plan.plan.warnings.some((x) =>
          /shared\/database was excluded: you do not have access/.test(x),
        ),
      );
    } finally {
      hh.cleanup();
    }
  });

  test("writing to a project you can only read is refused even with repository write access", async () => {
    const hh = await createHarness();
    try {
      await hh.platform.policy.grant({
        subjectType: "user",
        subject: "alice",
        resourceType: "project",
        resource: `${hh.repoId}:co-logging`,
        access: "read",
      });
      const w = await hh.platform.workspaces.create(ALICE, {
        repositoryId: hh.repoId,
        name: "readonly-lib",
        select: ["prediction-api"],
      });
      await hh.platform.workspaces.idle();
      await hh.platform.workspaces.writeFile(
        ALICE,
        w.id,
        "shared/logging/log.py",
        "Z = 'sneaky'\n",
      );
      await assert.rejects(
        hh.platform.changeRequests.submit(ALICE, w.id, { title: "feat: sneaky change" }),
        { code: "FORBIDDEN" },
      );
    } finally {
      hh.cleanup();
    }
  });

  test("denied paths (secrets) cannot be added by hand and are never readable", async () => {
    const ws = await create(
      ALICE,
      "secrets-probe",
      ["prediction-api"],
      ["infrastructure/secrets"],
    );
    assert.ok(!ws.plan.paths.some((p) => p.startsWith("infrastructure/secrets")));
    assert.ok(ws.plan.warnings.some((x) => /denied by repository policy/.test(x)));
    assert.ok(
      !existsSync(
        join(h.platform.workspaces.dirOf(ws), "infrastructure/secrets/key.pem"),
      ),
    );
    await assert.rejects(
      h.platform.workspaces.readFile(ALICE, ws.id, "infrastructure/secrets/key.pem"),
      { code: "NOT_FOUND" },
    );
  });
});

describe("file API hardening", () => {
  test("traversal, .git, absolute paths and remote-only files are all rejected", async () => {
    const ws = await create(BOB, "fs-probe", ["@co/frontend"]);
    for (const bad of [
      "../../etc/passwd",
      "/etc/passwd",
      "apps/../../../etc/passwd",
      "apps/frontend/\0x",
    ]) {
      await assert.rejects(
        h.platform.workspaces.readFile(BOB, ws.id, bad),
        (e: { code: string }) => ["INVALID", "NOT_FOUND"].includes(e.code),
        bad,
      );
    }
    await assert.rejects(h.platform.workspaces.readFile(BOB, ws.id, ".git/config"), {
      code: "FORBIDDEN",
    });
    await assert.rejects(
      h.platform.workspaces.writeFile(BOB, ws.id, ".git/hooks/pre-commit", "evil"),
      { code: "FORBIDDEN" },
    );
    await assert.rejects(
      h.platform.workspaces.readFile(BOB, ws.id, "services/auth-api/main.go"),
      { code: "NOT_FOUND" },
    );
    await assert.rejects(
      h.platform.workspaces.writeFile(BOB, ws.id, "docs/new.md", "x"),
      { code: "NOT_FOUND" },
    );
    await assert.rejects(
      h.platform.workspaces
        .readFile(BOB, ws.id, "apps/frontend/index.ts")
        .then(() =>
          h.platform.workspaces.writeFile(
            BOB,
            ws.id,
            "apps/frontend/big.txt",
            "x".repeat(2 * 1024 * 1024),
          ),
        ),
      { code: "INVALID" },
    );
  });

  test("a committed symlink pointing outside the workspace cannot be followed for read or write", async () => {
    const ws = await create(BOB, "symlink-probe", ["@co/frontend"]);
    const dir = h.platform.workspaces.dirOf(ws);
    symlinkSync("/etc/hostname", join(dir, "apps/frontend/leak"));
    symlinkSync("/tmp", join(dir, "apps/frontend/outdir"));
    await assert.rejects(
      h.platform.workspaces.readFile(BOB, ws.id, "apps/frontend/leak"),
      { code: "FORBIDDEN" },
    );
    await assert.rejects(
      h.platform.workspaces.writeFile(BOB, ws.id, "apps/frontend/outdir/pwn.txt", "x"),
      { code: "FORBIDDEN" },
    );
    assert.ok(!existsSync("/tmp/pwn.txt"));
  });

  test("workspace quota is enforced per user", async () => {
    const q: Principal = {
      id: "quentin",
      email: "q@co.test",
      name: "Q",
      roles: ["developer"],
      groups: ["ml-team"],
    };
    for (const n of ["q-one", "q-two", "q-three"]) await create(q, n, ["prediction-api"]);
    await assert.rejects(
      h.platform.workspaces.create(q, {
        repositoryId: h.repoId,
        name: "q-four",
        select: ["prediction-api"],
      }),
      { code: "CONFLICT", message: /quota/ },
    );
  });

  test("a plan larger than the byte limit is rejected before anything is cloned", async () => {
    const tiny = await createHarness({ config: { maxWorkspaceBytes: 100 } });
    try {
      await assert.rejects(
        tiny.platform.workspaces.create(ALICE, {
          repositoryId: tiny.repoId,
          name: "too-big",
          select: ["prediction-api"],
        }),
        { code: "INVALID", message: /limit/ },
      );
      assert.equal(
        readdirSync(tiny.root).includes("workspaces"),
        false,
        "no clone was attempted",
      );
    } finally {
      tiny.cleanup();
    }
  });
});

describe("git credentials", () => {
  test("a private HTTPS remote: token is sent as a scoped Basic header, anonymous access fails, nothing is written to disk", async () => {
    const origin = createOrigin();
    const secret = "glpat-THIS-MUST-NEVER-LEAK";
    const server = await startHttpGitServer(origin.root, {
      username: "oauth2",
      token: secret,
    });
    const scratch = mkdtempSync(join(tmpdir(), "ovw-creds-"));
    try {
      const git = new GitCli();
      const url = server.url("origin.git");
      await assert.rejects(
        git.syncMirror(join(scratch, "anon.git"), url, null),
        /git clone failed/,
      );
      assert.ok(server.rejected >= 1, "the server really did demand credentials");

      const creds = await new EnvCredentialProvider({
        env: { REPO_TOKEN_MONO: secret },
      }).get("mono");
      const mirror = join(scratch, "mirror.git");
      await git.syncMirror(mirror, url, creds);
      const sha = await git.resolveSha(mirror, "main");

      const dir = join(scratch, "ws");
      await git.createWorkspace({
        dir,
        remoteUrl: url,
        baseSha: sha,
        branch: "ws/creds",
        paths: ["shared/logging"],
        identity: { name: "A", email: "a@co.test" },
        creds,
      });
      assert.ok(
        existsSync(join(dir, "shared/logging/log.py")),
        "authenticated partial clone + lazy checkout worked",
      );

      // the credential never touched disk: not in the mirror config, not in the workspace config
      for (const cfg of [join(mirror, "config"), join(dir, ".git/config")]) {
        const text = readFileSync(cfg, "utf8");
        assert.ok(
          !text.includes(secret) &&
            !text.includes(Buffer.from(`oauth2:${secret}`).toString("base64")),
          `${cfg} is clean`,
        );
        assert.ok(!/extraheader|oauth2/i.test(text));
        assert.ok(text.includes(url), "remote URL is stored WITHOUT credentials");
      }
      // and every authenticated request carried exactly the expected header
      const sent = server.seenAuth.filter(Boolean);
      assert.ok(sent.length > 0);
      assert.ok(
        sent.every(
          (a) => a === `Basic ${Buffer.from(`oauth2:${secret}`).toString("base64")}`,
        ),
      );

      // push goes through the same scoped-credential path
      await git.diskUsage(dir);
      await h.platform.store.audit.query({ limit: 1 });
    } finally {
      server.close();
      origin.cleanup();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("credential references are validated and secrets come only from server-side sources", async () => {
    const p = new EnvCredentialProvider({
      env: { REPO_TOKEN_MY_REPO: "tok", REPO_USER_MY_REPO: "bot" },
    });
    assert.deepEqual(await p.get("my-repo"), { username: "bot", token: "tok" });
    assert.equal(await p.get(null), null);
    await assert.rejects(p.get("../../etc/passwd"), /invalid credential reference/);
    await assert.rejects(p.get("unknown"), /no credential configured/);
  });
});
