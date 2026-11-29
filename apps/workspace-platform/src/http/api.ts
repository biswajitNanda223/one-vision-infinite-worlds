import { AppError } from "@ovw/common";
import { Router, requireHeader, requireString } from "@ovw/http";
import type { Reply, RequestContext } from "@ovw/http";
import type {
  Access,
  PermissionRecord,
  Principal,
  Provider,
  WorkspaceRecord,
} from "../domain/types.ts";
import type { Platform } from "../platform.ts";

type Authed = (ctx: RequestContext, p: Principal) => Promise<Reply> | Reply;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const optString = (v: unknown, key: string): string | undefined => {
  const x = obj(v)[key];
  if (x === undefined || x === null) return undefined;
  if (typeof x !== "string") throw new AppError("INVALID", `${key} must be a string`);
  return x;
};
const strings = (v: unknown, key: string, required = false): string[] => {
  const x = obj(v)[key];
  if (x === undefined) {
    if (required) throw new AppError("INVALID", `${key} is required`);
    return [];
  }
  if (!Array.isArray(x) || x.some((s) => typeof s !== "string"))
    throw new AppError("INVALID", `${key} must be an array of strings`);
  return x as string[];
};
const oneOf = <T extends string>(v: string, allowed: readonly T[], what: string): T => {
  if (!allowed.includes(v as T))
    throw new AppError("INVALID", `${what} must be one of ${allowed.join(", ")}`);
  return v as T;
};

/** The API shape of a workspace: never exposes the server-side storage location. */
function workspaceDto(w: WorkspaceRecord) {
  const { dir: _dir, ...rest } = w;
  return rest;
}

export function buildRouter(
  platform: Platform,
  opts: { ready?: () => Promise<void> } = {},
): Router {
  const {
    repos,
    workspaces,
    builds,
    changeRequests,
    policy,
    audit,
    store,
    verifier,
    metrics,
  } = platform;

  const principalOf = async (ctx: RequestContext): Promise<Principal> => {
    const header = requireHeader(ctx, "authorization");
    if (!/^Bearer\s+\S+$/i.test(header))
      throw new AppError("UNAUTHENTICATED", "send 'Authorization: Bearer <token>'");
    return verifier.verify(header.replace(/^Bearer\s+/i, ""));
  };
  const authed =
    (fn: Authed) =>
    async (ctx: RequestContext): Promise<Reply> =>
      fn(ctx, await principalOf(ctx));
  const adminOnly = (p: Principal): void => {
    if (!policy.isAdmin(p)) throw new AppError("FORBIDDEN", "admin only");
  };
  const id = (ctx: RequestContext): string => ctx.params["id"] as string;

  return (
    new Router()
      .get("/health", () => ({ body: { ok: true } }))
      .get("/ready", async () => {
        try {
          await opts.ready?.();
          return { body: { ready: true } };
        } catch {
          return { status: 503, body: { ready: false } };
        }
      })
      .get("/metrics", async () => ({
        contentType: "text/plain; version=0.0.4",
        body: metrics.render({ audit_write_failures_total: audit.failures }),
      }))
      .get(
        "/v1/me",
        authed((_c, p) => ({
          body: {
            id: p.id,
            email: p.email,
            name: p.name,
            roles: p.roles,
            groups: p.groups,
          },
        })),
      )

      // ---- repositories (Phase 1) ----
      .post(
        "/v1/repositories",
        authed(async (c, p) => {
          const b = c.body;
          const provider = oneOf(
            requireString(b, "provider"),
            ["github", "gitlab", "local"] as const satisfies readonly Provider[],
            "provider",
          );
          const rec = await repos.register(p, {
            name: requireString(b, "name"),
            provider,
            remoteUrl: requireString(b, "remoteUrl"),
            projectRef: requireString(b, "projectRef"),
            ...(optString(b, "defaultBranch")
              ? { defaultBranch: optString(b, "defaultBranch")! }
              : {}),
            credentialRef: optString(b, "credentialRef") ?? null,
          });
          return { status: 201, body: rec };
        }),
      )
      .get(
        "/v1/repositories",
        authed(async (_c, p) => ({
          body: (await repos.list(p)).map(({ credentialRef: _x, ...r }) => r),
        })),
      )
      .post(
        "/v1/repositories/:id/sync",
        authed(async (c, p) => {
          const repo = await repos.get(p, id(c), "write");
          await repos.sync(repo);
          return { body: { synced: true } };
        }),
      )
      .get(
        "/v1/repositories/:id/projects",
        authed(async (c, p) => ({
          body: await repos.projects(p, id(c), c.query.get("ref") ?? undefined),
        })),
      )
      .post(
        "/v1/repositories/:id/plan",
        authed(async (c, p) => {
          const ref = optString(c.body, "ref");
          return {
            body: await repos.plan(p, id(c), {
              ...(ref ? { ref } : {}),
              select: strings(c.body, "select", true),
              extraPaths: strings(c.body, "extraPaths"),
            }),
          };
        }),
      )

      // ---- permissions & audit ----
      .get(
        "/v1/permissions",
        authed(async (_c, p) => {
          adminOnly(p);
          return { body: await store.permissions.list() };
        }),
      )
      .post(
        "/v1/permissions",
        authed(async (c, p) => {
          adminOnly(p);
          const grant: Omit<PermissionRecord, "id"> = {
            subjectType: oneOf(
              requireString(c.body, "subjectType"),
              ["user", "group"] as const,
              "subjectType",
            ),
            subject: requireString(c.body, "subject"),
            resourceType: oneOf(
              requireString(c.body, "resourceType"),
              ["repository", "project"] as const,
              "resourceType",
            ),
            resource: requireString(c.body, "resource"),
            access: oneOf(
              requireString(c.body, "access"),
              ["read", "write", "admin"] as const satisfies readonly Access[],
              "access",
            ),
          };
          const rec = await policy.grant(grant);
          await audit.record({
            actor: p.id,
            action: "permission.grant",
            resourceType: "permission",
            resourceId: rec.id,
            detail: grant,
          });
          return { status: 201, body: rec };
        }),
      )
      .delete(
        "/v1/permissions/:id",
        authed(async (c, p) => {
          adminOnly(p);
          await store.permissions.delete(id(c));
          await audit.record({
            actor: p.id,
            action: "permission.revoke",
            resourceType: "permission",
            resourceId: id(c),
          });
          return { body: { revoked: true } };
        }),
      )
      .get(
        "/v1/audit",
        authed(async (c, p) => {
          adminOnly(p);
          const q = c.query;
          return {
            body: await store.audit.query({
              limit: Math.min(Number(q.get("limit") ?? 100) || 100, 500),
              ...(q.get("repositoryId") ? { repositoryId: q.get("repositoryId")! } : {}),
              ...(q.get("actor") ? { actor: q.get("actor")! } : {}),
              ...(q.get("resourceId") ? { resourceId: q.get("resourceId")! } : {}),
            }),
          };
        }),
      )

      // ---- workspaces (Phases 2-4) ----
      .post(
        "/v1/workspaces",
        authed(async (c, p) => {
          const ref = optString(c.body, "ref");
          const ttl = obj(c.body)["ttlHours"];
          if (ttl !== undefined && (typeof ttl !== "number" || !(ttl > 0)))
            throw new AppError("INVALID", "ttlHours must be a positive number");
          const ws = await workspaces.create(p, {
            repositoryId: requireString(c.body, "repositoryId"),
            name: requireString(c.body, "name"),
            ...(ref ? { ref } : {}),
            select: strings(c.body, "select", true),
            extraPaths: strings(c.body, "extraPaths"),
            ...(typeof ttl === "number" ? { ttlHours: ttl } : {}),
          });
          metrics.inc("workspaces_created_total");
          return { status: 202, body: workspaceDto(ws) };
        }),
      )
      .get(
        "/v1/workspaces",
        authed(async (_c, p) => ({ body: (await workspaces.list(p)).map(workspaceDto) })),
      )
      .get(
        "/v1/workspaces/:id",
        authed(async (c, p) => ({ body: workspaceDto(await workspaces.load(p, id(c))) })),
      )
      .delete(
        "/v1/workspaces/:id",
        authed(async (c, p) => ({ body: await workspaces.remove(p, id(c)) })),
      )
      .get(
        "/v1/workspaces/:id/stats",
        authed(async (c, p) => ({ body: await workspaces.stats(p, id(c)) })),
      )
      .get(
        "/v1/workspaces/:id/tree",
        authed(async (c, p) => ({
          body: await workspaces.tree(p, id(c), c.query.get("path") ?? ""),
        })),
      )
      .post(
        "/v1/workspaces/:id/expand",
        authed(async (c, p) => ({
          body: workspaceDto(
            await workspaces.expand(p, id(c), {
              select: strings(c.body, "select"),
              extraPaths: strings(c.body, "extraPaths"),
            }),
          ),
        })),
      )
      .post(
        "/v1/workspaces/:id/extend",
        authed(async (c, p) => {
          const hours = obj(c.body)["hours"];
          if (typeof hours !== "number" || !(hours > 0) || hours > 24 * 30)
            throw new AppError("INVALID", "hours must be between 0 and 720");
          return { body: workspaceDto(await workspaces.extend(p, id(c), hours)) };
        }),
      )
      .get(
        "/v1/workspaces/:id/changes",
        authed(async (c, p) => ({ body: await workspaces.changes(p, id(c)) })),
      )
      .post(
        "/v1/workspaces/:id/conflicts",
        authed(async (c, p) => ({
          body: await workspaces.conflicts(p, id(c), optString(c.body, "targetBranch")),
        })),
      )
      .get(
        "/v1/workspaces/:id/content",
        authed(async (c, p) => ({
          body: await workspaces.readFile(p, id(c), c.query.get("path") ?? ""),
        })),
      )
      .add(
        "PUT",
        "/v1/workspaces/:id/content",
        authed(async (c, p) => ({
          body: await workspaces.writeFile(
            p,
            id(c),
            requireString(c.body, "path"),
            (obj(c.body)["content"] as string | undefined) ?? "",
          ),
        })),
      )
      .get(
        "/v1/workspaces/:id/audit",
        authed(async (c, p) => {
          await workspaces.load(p, id(c));
          return { body: await store.audit.query({ resourceId: id(c), limit: 100 }) };
        }),
      )
      .post(
        "/v1/workspaces/:id/snapshots",
        authed(async (c, p) => {
          const snap = await workspaces.snapshot(p, id(c));
          return snap
            ? { status: 201, body: snap }
            : { body: { snapshot: null, message: "no changes to snapshot" } };
        }),
      )
      .get(
        "/v1/snapshots",
        authed(async (_c, p) => ({ body: await workspaces.listSnapshots(p) })),
      )
      .post(
        "/v1/snapshots/:id/restore",
        authed(async (c, p) => ({
          status: 202,
          body: workspaceDto(
            await workspaces.restore(p, id(c), requireString(c.body, "name")),
          ),
        })),
      )

      // ---- build & test (Phase 5) ----
      .post(
        "/v1/workspaces/:id/builds",
        authed(async (c, p) => {
          const scope = oneOf(
            optString(c.body, "scope") ?? "affected",
            ["affected", "selected"] as const,
            "scope",
          );
          const run = await builds.start(p, id(c), {
            tasks: strings(c.body, "tasks", true),
            scope,
          });
          metrics.inc("builds_started_total", { scope });
          return { status: 202, body: run };
        }),
      )
      .get(
        "/v1/workspaces/:id/builds",
        authed(async (c, p) => ({ body: await builds.list(p, id(c)) })),
      )
      .get(
        "/v1/builds/:id",
        authed(async (c, p) => ({ body: await builds.get(p, id(c)) })),
      )

      // ---- change requests (workflow steps 9-11) ----
      .post(
        "/v1/workspaces/:id/change-requests",
        authed(async (c, p) => {
          const rec = await changeRequests.submit(p, id(c), {
            title: requireString(c.body, "title"),
            ...(optString(c.body, "description")
              ? { description: optString(c.body, "description")! }
              : {}),
            ...(optString(c.body, "message")
              ? { message: optString(c.body, "message")! }
              : {}),
            ...(optString(c.body, "targetBranch")
              ? { targetBranch: optString(c.body, "targetBranch")! }
              : {}),
          });
          metrics.inc("change_requests_submitted_total");
          return { status: 201, body: rec };
        }),
      )
      .get(
        "/v1/workspaces/:id/change-requests",
        authed(async (c, p) => ({
          body: await changeRequests.list(p, id(c), c.query.get("refresh") === "1"),
        })),
      )

      // ---- operations ----
      .post(
        "/v1/admin/expire",
        authed(async (_c, p) => {
          adminOnly(p);
          return { body: { expired: await workspaces.expireDue() } };
        }),
      )
  );
}
