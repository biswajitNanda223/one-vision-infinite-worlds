import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { DevTokenVerifier, OidcTokenVerifier } from "../src/adapters/auth.ts";
import {
  GitHubReviewProvider,
  GitLabReviewProvider,
  LocalReviewProvider,
  RoutingReviewProvider,
} from "../src/adapters/review-providers.ts";
import type { RepositoryRecord } from "../src/domain/types.ts";

const ISSUER = "https://sso.co.test";
const AUDIENCE = "workspace-platform";

async function oidc() {
  const good = await generateKeyPair("RS256");
  const evil = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(good.publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  const verifier = new OidcTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    keys: createLocalJWKSet({ keys: [jwk] }),
    adminGroups: ["platform-admins"],
    developerGroups: ["engineering"],
  });
  const sign = (
    claims: Record<string, unknown>,
    o: {
      key?: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
      iss?: string;
      aud?: string;
      exp?: string | number;
      alg?: string;
    } = {},
  ) =>
    new SignJWT({ email: "dev@co.test", name: "Dev", groups: ["engineering"], ...claims })
      .setProtectedHeader({ alg: o.alg ?? "RS256", kid: "k1" })
      .setSubject("u-123")
      .setIssuer(o.iss ?? ISSUER)
      .setAudience(o.aud ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(o.exp ?? "5m")
      .sign(o.key ?? good.privateKey);
  return { verifier, sign, evilKey: evil.privateKey };
}

describe("OIDC token verification", () => {
  test("a valid token yields a principal whose roles come from GROUP claims", async () => {
    const { verifier, sign } = await oidc();
    const dev = await verifier.verify(await sign({}));
    assert.deepEqual(
      { id: dev.id, email: dev.email, roles: dev.roles.sort(), groups: dev.groups },
      {
        id: "u-123",
        email: "dev@co.test",
        roles: ["developer", "viewer"],
        groups: ["engineering"],
      },
    );
    assert.deepEqual(
      (await verifier.verify(await sign({ groups: ["platform-admins"] }))).roles.sort(),
      ["admin", "developer", "viewer"],
    );
    assert.deepEqual(
      (await verifier.verify(await sign({ groups: [] }))).roles,
      ["viewer"],
      "no group => least privilege",
    );
  });

  test("a client cannot grant itself a role through a custom claim", async () => {
    const { verifier, sign } = await oidc();
    const p = await verifier.verify(
      await sign({ roles: ["admin"], role: "admin", is_admin: true, groups: [] }),
    );
    assert.deepEqual(p.roles, ["viewer"]);
  });

  test("forged, expired, wrong-issuer, wrong-audience and unsigned tokens are all rejected as UNAUTHENTICATED", async () => {
    const { verifier, sign, evilKey } = await oidc();
    const bad = [
      await sign({}, { key: evilKey }), // signed by someone else
      await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 }), // expired
      await sign({}, { iss: "https://evil.example" }),
      await sign({}, { aud: "some-other-service" }),
      `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"x","iss":"' + ISSUER + '","aud":"' + AUDIENCE + '"}').toString("base64url")}.`,
      "not-a-jwt",
      "",
    ];
    for (const token of bad)
      await assert.rejects(verifier.verify(token), {
        code: "UNAUTHENTICATED",
        message: "invalid or expired token",
      });
  });

  test("dev tokens parse, and malformed ones are rejected", async () => {
    const v = new DevTokenVerifier();
    assert.deepEqual(
      (await v.verify("dev:alice:alice@co.test:developer:ml,web")).groups,
      ["ml", "web"],
    );
    await assert.rejects(v.verify("prod:alice"), { code: "UNAUTHENTICATED" });
  });
});

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

async function fakeHost(handler: (req: Seen) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const s: Seen = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      seen.push(s);
      const r = handler(s);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => server.close(),
  };
}

const repo = (provider: "github" | "gitlab", projectRef: string): RepositoryRecord => ({
  id: "rep_1",
  name: "mono",
  provider,
  remoteUrl: `https://${provider}.example.com/${projectRef}.git`,
  defaultBranch: "main",
  projectRef,
  credentialRef: "t",
  lastSyncedAt: null,
  lastSyncedSha: null,
  createdAt: 0,
});

describe("change-request providers", () => {
  test("GitLab: creates a merge request with the PRIVATE-TOKEN header and maps states", async () => {
    const host = await fakeHost((r) =>
      r.method === "POST"
        ? {
            status: 201,
            body: {
              iid: 42,
              web_url: "https://gitlab.example.com/co/mono/-/merge_requests/42",
            },
          }
        : { status: 200, body: { state: "merged" } },
    );
    try {
      const gl = new GitLabReviewProvider({ apiBase: host.base });
      const created = await gl.create({
        repo: repo("gitlab", "co/mono"),
        sourceBranch: "ws/a/x",
        targetBranch: "main",
        title: "feat: x",
        description: "d",
        creds: { username: "oauth2", token: "glpat-abc" },
      });
      assert.deepEqual(created, {
        externalId: "42",
        url: "https://gitlab.example.com/co/mono/-/merge_requests/42",
      });
      const post = host.seen[0]!;
      assert.equal(
        post.url,
        "/projects/co%2Fmono/merge_requests",
        "project path is URL-encoded",
      );
      assert.equal(post.headers["private-token"], "glpat-abc");
      assert.deepEqual(post.body, {
        source_branch: "ws/a/x",
        target_branch: "main",
        title: "feat: x",
        description: "d",
        remove_source_branch: true,
      });
      assert.equal(
        await gl.status({
          repo: repo("gitlab", "co/mono"),
          externalId: "42",
          creds: { username: "u", token: "glpat-abc" },
        }),
        "merged",
      );
    } finally {
      host.close();
    }
  });

  test("GitHub: creates a pull request with a Bearer token and maps merged/closed/open", async () => {
    let state: Record<string, unknown> = { state: "open" };
    const host = await fakeHost((r) =>
      r.method === "POST"
        ? {
            status: 201,
            body: { number: 7, html_url: "https://github.example.com/co/mono/pull/7" },
          }
        : { status: 200, body: state },
    );
    try {
      const gh = new GitHubReviewProvider({ apiBase: host.base });
      const created = await gh.create({
        repo: repo("github", "co/mono"),
        sourceBranch: "ws/a/x",
        targetBranch: "main",
        title: "feat: x",
        description: "d",
        creds: { username: "x", token: "ghp_abc" },
      });
      assert.equal(created.externalId, "7");
      assert.equal(host.seen[0]!.url, "/repos/co/mono/pulls");
      assert.equal(host.seen[0]!.headers["authorization"], "Bearer ghp_abc");
      assert.deepEqual(host.seen[0]!.body, {
        title: "feat: x",
        head: "ws/a/x",
        base: "main",
        body: "d",
      });
      const ask = (): Promise<string> =>
        gh.status({ repo: repo("github", "co/mono"), externalId: "7", creds: null });
      assert.equal(await ask(), "open");
      state = { state: "closed", merged: false };
      assert.equal(await ask(), "closed");
      state = { state: "closed", merged: true };
      assert.equal(await ask(), "merged");
    } finally {
      host.close();
    }
  });

  test("errors never leak the token; 401 maps to FORBIDDEN and 5xx/unreachable to UNAVAILABLE", async () => {
    const host = await fakeHost((r) =>
      r.url.includes("bad")
        ? { status: 500, body: { message: "boom" } }
        : { status: 401, body: { message: "401 Unauthorized" } },
    );
    try {
      const gl = new GitLabReviewProvider({ apiBase: host.base });
      const args = {
        repo: repo("gitlab", "co/mono"),
        sourceBranch: "a",
        targetBranch: "main",
        title: "t",
        description: "",
        creds: { username: "u", token: "glpat-TOPSECRET" },
      };
      await assert.rejects(
        gl.create(args),
        (e: Error & { code: string }) =>
          e.code === "FORBIDDEN" && !e.message.includes("TOPSECRET"),
      );
      await assert.rejects(
        gl.status({ repo: repo("gitlab", "bad"), externalId: "1", creds: args.creds }),
        { code: "UNAVAILABLE" },
      );
      const dead = new GitLabReviewProvider({ apiBase: "http://127.0.0.1:1" });
      await assert.rejects(
        dead.create(args),
        (e: Error & { code: string }) =>
          e.code === "UNAVAILABLE" && !e.message.includes("TOPSECRET"),
      );
    } finally {
      host.close();
    }
  });

  test("routing picks the provider from the repository", async () => {
    const local = new LocalReviewProvider();
    const router = new RoutingReviewProvider({
      github: new GitHubReviewProvider(),
      gitlab: new GitLabReviewProvider(),
      local,
    });
    const r = { ...repo("gitlab", "x"), provider: "local" as const };
    const cr = await router.create({
      repo: r,
      sourceBranch: "a",
      targetBranch: "b",
      title: "t",
      description: "",
      creds: null,
    });
    assert.match(cr.url, /^local:\/\//);
    assert.equal(
      await router.status({ repo: r, externalId: cr.externalId, creds: null }),
      "open",
    );
  });
});
