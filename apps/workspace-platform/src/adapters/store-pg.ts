import { AppError } from "@ovw/common";
import type { Pool } from "pg";
import type { Store } from "../ports.ts";
import type {
  AuditEvent,
  BuildRunRecord,
  ChangeRequestRecord,
  PermissionRecord,
  RepositoryRecord,
  SnapshotRecord,
  WorkspaceRecord,
} from "../domain/types.ts";

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);

/** Map unique-violation (23505) to a domain CONFLICT; everything else propagates. */
async function guarded<T>(fn: () => Promise<T>, message: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if ((err as { code?: string }).code === "23505")
      throw new AppError("CONFLICT", message);
    throw err;
  }
}

const repo = (r: Row): RepositoryRecord => ({
  id: r["id"] as string,
  name: r["name"] as string,
  provider: r["provider"] as RepositoryRecord["provider"],
  remoteUrl: r["remote_url"] as string,
  defaultBranch: r["default_branch"] as string,
  projectRef: r["project_ref"] as string,
  credentialRef: (r["credential_ref"] as string | null) ?? null,
  lastSyncedAt: numOrNull(r["last_synced_at"]),
  lastSyncedSha: (r["last_synced_sha"] as string | null) ?? null,
  createdAt: num(r["created_at"]),
});

const ws = (r: Row): WorkspaceRecord => ({
  id: r["id"] as string,
  ownerId: r["owner_id"] as string,
  repositoryId: r["repository_id"] as string,
  name: r["name"] as string,
  status: r["status"] as WorkspaceRecord["status"],
  baseRef: r["base_ref"] as string,
  baseSha: r["base_sha"] as string,
  branch: r["branch"] as string,
  selection: r["selection"] as WorkspaceRecord["selection"],
  plan: r["plan"] as WorkspaceRecord["plan"],
  dir: r["dir"] as string,
  error: (r["error"] as string | null) ?? null,
  createdAt: num(r["created_at"]),
  updatedAt: num(r["updated_at"]),
  lastActiveAt: num(r["last_active_at"]),
  expiresAt: num(r["expires_at"]),
});

const snap = (r: Row): SnapshotRecord => ({
  id: r["id"] as string,
  workspaceId: r["workspace_id"] as string,
  repositoryId: r["repository_id"] as string,
  ownerId: r["owner_id"] as string,
  baseSha: r["base_sha"] as string,
  selection: r["selection"] as SnapshotRecord["selection"],
  patchFile: r["patch_file"] as string,
  changedPaths: r["changed_paths"] as string[],
  reason: r["reason"] as SnapshotRecord["reason"],
  createdAt: num(r["created_at"]),
});

const cr = (r: Row): ChangeRequestRecord => ({
  id: r["id"] as string,
  workspaceId: r["workspace_id"] as string,
  repositoryId: r["repository_id"] as string,
  externalId: r["external_id"] as string,
  url: r["url"] as string,
  title: r["title"] as string,
  sourceBranch: r["source_branch"] as string,
  targetBranch: r["target_branch"] as string,
  headSha: r["head_sha"] as string,
  status: r["status"] as ChangeRequestRecord["status"],
  createdBy: r["created_by"] as string,
  createdAt: num(r["created_at"]),
  updatedAt: num(r["updated_at"]),
});

const build = (r: Row): BuildRunRecord => ({
  id: r["id"] as string,
  workspaceId: r["workspace_id"] as string,
  createdBy: r["created_by"] as string,
  tasks: r["tasks"] as string[],
  scope: r["scope"] as BuildRunRecord["scope"],
  status: r["status"] as BuildRunRecord["status"],
  impacted: r["impacted"] as string[],
  results: r["results"] as BuildRunRecord["results"],
  createdAt: num(r["created_at"]),
  finishedAt: numOrNull(r["finished_at"]),
});

const audit = (r: Row): AuditEvent => ({
  id: r["id"] as string,
  at: num(r["at"]),
  actor: r["actor"] as string,
  action: r["action"] as string,
  resourceType: r["resource_type"] as string,
  resourceId: r["resource_id"] as string,
  repositoryId: (r["repository_id"] as string | null) ?? null,
  outcome: r["outcome"] as AuditEvent["outcome"],
  detail: r["detail"] as Record<string, unknown>,
});

/** PostgreSQL `Store`. Same contract as the in-memory store (see test/store.contract.test.ts). */
export function createPgStore(pool: Pool): Store {
  const q = async <T>(sql: string, params: unknown[], map: (r: Row) => T): Promise<T[]> =>
    (await pool.query(sql, params)).rows.map(map);
  const one = async <T>(
    sql: string,
    params: unknown[],
    map: (r: Row) => T,
  ): Promise<T | undefined> => (await q(sql, params, map))[0];

  const wsParams = (w: WorkspaceRecord): unknown[] => [
    w.id,
    w.ownerId,
    w.repositoryId,
    w.name,
    w.status,
    w.baseRef,
    w.baseSha,
    w.branch,
    JSON.stringify(w.selection),
    JSON.stringify(w.plan),
    w.dir,
    w.error,
    w.createdAt,
    w.updatedAt,
    w.lastActiveAt,
    w.expiresAt,
  ];

  return {
    repositories: {
      insert: (r) =>
        guarded(
          () =>
            pool.query(
              `INSERT INTO repositories (id,name,provider,remote_url,default_branch,project_ref,credential_ref,last_synced_at,last_synced_sha,created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [
                r.id,
                r.name,
                r.provider,
                r.remoteUrl,
                r.defaultBranch,
                r.projectRef,
                r.credentialRef,
                r.lastSyncedAt,
                r.lastSyncedSha,
                r.createdAt,
              ],
            ),
          `repository "${r.name}" exists`,
        ).then(() => undefined),
      update: async (r) => {
        await pool.query(
          `UPDATE repositories SET name=$2, provider=$3, remote_url=$4, default_branch=$5, project_ref=$6, credential_ref=$7,
                  last_synced_at=$8, last_synced_sha=$9 WHERE id=$1`,
          [
            r.id,
            r.name,
            r.provider,
            r.remoteUrl,
            r.defaultBranch,
            r.projectRef,
            r.credentialRef,
            r.lastSyncedAt,
            r.lastSyncedSha,
          ],
        );
      },
      get: (id) => one("SELECT * FROM repositories WHERE id=$1", [id], repo),
      list: () => q("SELECT * FROM repositories ORDER BY name", [], repo),
    },
    workspaces: {
      insert: (w) =>
        guarded(
          () =>
            pool.query(
              `INSERT INTO workspaces (id,owner_id,repository_id,name,status,base_ref,base_sha,branch,selection,plan,dir,error,created_at,updated_at,last_active_at,expires_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
              wsParams(w),
            ),
          `you already have a workspace named "${w.name}" in this repository`,
        ).then(() => undefined),
      update: (w) =>
        guarded(
          () =>
            pool.query(
              `UPDATE workspaces SET owner_id=$2, repository_id=$3, name=$4, status=$5, base_ref=$6, base_sha=$7, branch=$8,
                      selection=$9, plan=$10, dir=$11, error=$12, created_at=$13, updated_at=$14, last_active_at=$15, expires_at=$16
                WHERE id=$1`,
              wsParams(w),
            ),
          `you already have a workspace named "${w.name}" in this repository`,
        ).then(() => undefined),
      get: (id) => one("SELECT * FROM workspaces WHERE id=$1", [id], ws),
      listByOwner: (o) =>
        q(
          "SELECT * FROM workspaces WHERE owner_id=$1 AND status<>'deleted' ORDER BY created_at DESC",
          [o],
          ws,
        ),
      listActiveByRepository: (r) =>
        q(
          "SELECT * FROM workspaces WHERE repository_id=$1 AND status IN ('creating','ready')",
          [r],
          ws,
        ),
      listExpiredBefore: (at) =>
        q(
          "SELECT * FROM workspaces WHERE status IN ('creating','ready') AND expires_at<=$1",
          [at],
          ws,
        ),
    },
    snapshots: {
      insert: async (s) => {
        await pool.query(
          `INSERT INTO snapshots (id,workspace_id,repository_id,owner_id,base_sha,selection,patch_file,changed_paths,reason,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            s.id,
            s.workspaceId,
            s.repositoryId,
            s.ownerId,
            s.baseSha,
            JSON.stringify(s.selection),
            s.patchFile,
            JSON.stringify(s.changedPaths),
            s.reason,
            s.createdAt,
          ],
        );
      },
      get: (id) => one("SELECT * FROM snapshots WHERE id=$1", [id], snap),
      listByWorkspace: (id) =>
        q(
          "SELECT * FROM snapshots WHERE workspace_id=$1 ORDER BY created_at DESC",
          [id],
          snap,
        ),
      listByOwner: (id) =>
        q(
          "SELECT * FROM snapshots WHERE owner_id=$1 ORDER BY created_at DESC",
          [id],
          snap,
        ),
    },
    changeRequests: {
      insert: async (c) => {
        await pool.query(
          `INSERT INTO change_requests (id,workspace_id,repository_id,external_id,url,title,source_branch,target_branch,head_sha,status,created_by,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            c.id,
            c.workspaceId,
            c.repositoryId,
            c.externalId,
            c.url,
            c.title,
            c.sourceBranch,
            c.targetBranch,
            c.headSha,
            c.status,
            c.createdBy,
            c.createdAt,
            c.updatedAt,
          ],
        );
      },
      update: async (c) => {
        await pool.query(
          "UPDATE change_requests SET head_sha=$2, status=$3, title=$4, updated_at=$5 WHERE id=$1",
          [c.id, c.headSha, c.status, c.title, c.updatedAt],
        );
      },
      listByWorkspace: (id) =>
        q(
          "SELECT * FROM change_requests WHERE workspace_id=$1 ORDER BY created_at DESC",
          [id],
          cr,
        ),
    },
    builds: {
      insert: async (b) => {
        await pool.query(
          `INSERT INTO build_runs (id,workspace_id,created_by,tasks,scope,status,impacted,results,created_at,finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            b.id,
            b.workspaceId,
            b.createdBy,
            JSON.stringify(b.tasks),
            b.scope,
            b.status,
            JSON.stringify(b.impacted),
            JSON.stringify(b.results),
            b.createdAt,
            b.finishedAt,
          ],
        );
      },
      update: async (b) => {
        await pool.query(
          "UPDATE build_runs SET status=$2, impacted=$3, results=$4, finished_at=$5 WHERE id=$1",
          [
            b.id,
            b.status,
            JSON.stringify(b.impacted),
            JSON.stringify(b.results),
            b.finishedAt,
          ],
        );
      },
      get: (id) => one("SELECT * FROM build_runs WHERE id=$1", [id], build),
      listByWorkspace: (id) =>
        q(
          "SELECT * FROM build_runs WHERE workspace_id=$1 ORDER BY created_at DESC",
          [id],
          build,
        ),
    },
    permissions: {
      insert: (p) =>
        guarded(
          () =>
            pool.query(
              "INSERT INTO permissions (id,subject_type,subject,resource_type,resource,access) VALUES ($1,$2,$3,$4,$5,$6)",
              [p.id, p.subjectType, p.subject, p.resourceType, p.resource, p.access],
            ),
          "permission already granted",
        ).then(() => undefined),
      delete: async (id) => {
        await pool.query("DELETE FROM permissions WHERE id=$1", [id]);
      },
      list: () =>
        q("SELECT * FROM permissions", [], (r) => ({
          id: r["id"] as string,
          subjectType: r["subject_type"] as PermissionRecord["subjectType"],
          subject: r["subject"] as string,
          resourceType: r["resource_type"] as PermissionRecord["resourceType"],
          resource: r["resource"] as string,
          access: r["access"] as PermissionRecord["access"],
        })),
    },
    audit: {
      append: async (e) => {
        await pool.query(
          "INSERT INTO audit_log (id,at,actor,action,resource_type,resource_id,repository_id,outcome,detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            e.id,
            e.at,
            e.actor,
            e.action,
            e.resourceType,
            e.resourceId,
            e.repositoryId,
            e.outcome,
            JSON.stringify(e.detail),
          ],
        );
      },
      query: (f) =>
        q(
          `SELECT * FROM audit_log
            WHERE ($1::text IS NULL OR repository_id=$1) AND ($2::text IS NULL OR actor=$2) AND ($3::text IS NULL OR resource_id=$3)
            ORDER BY at DESC LIMIT $4`,
          [f.repositoryId ?? null, f.actor ?? null, f.resourceId ?? null, f.limit],
          audit,
        ),
    },
  };
}
