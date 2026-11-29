import { AppError } from "@ovw/common";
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

const clone = <T>(v: T): T => structuredClone(v);
const LIVE = new Set(["creating", "ready"]);

/** Generic id-keyed table that stores copies, so callers cannot mutate stored state by accident. */
class Table<T extends { id: string }> {
  readonly rows = new Map<string, T>();
  insert(r: T): void {
    if (this.rows.has(r.id)) throw new AppError("CONFLICT", `duplicate id ${r.id}`);
    this.rows.set(r.id, clone(r));
  }
  update(r: T): void {
    if (!this.rows.has(r.id)) throw new AppError("NOT_FOUND", `${r.id} not found`);
    this.rows.set(r.id, clone(r));
  }
  get(id: string): T | undefined {
    const r = this.rows.get(id);
    return r && clone(r);
  }
  all(): T[] {
    return [...this.rows.values()].map(clone);
  }
}

/** In-memory `Store`: tests and single-process demos. Enforces the same uniqueness rules as SQL. */
export function createMemoryStore(): Store {
  const repos = new Table<RepositoryRecord>();
  const workspaces = new Table<WorkspaceRecord>();
  const snapshots = new Table<SnapshotRecord>();
  const crs = new Table<ChangeRequestRecord>();
  const builds = new Table<BuildRunRecord>();
  const perms = new Table<PermissionRecord>();
  const audit: AuditEvent[] = [];

  const assertUniqueWorkspace = (w: WorkspaceRecord): void => {
    for (const o of workspaces.rows.values()) {
      if (o.id === w.id) continue;
      if (o.branch === w.branch || o.dir === w.dir)
        throw new AppError("CONFLICT", "workspace branch/dir already exists");
      if (
        LIVE.has(w.status) &&
        LIVE.has(o.status) &&
        o.ownerId === w.ownerId &&
        o.repositoryId === w.repositoryId &&
        o.name === w.name
      ) {
        throw new AppError(
          "CONFLICT",
          `you already have a workspace named "${w.name}" in this repository`,
        );
      }
    }
  };

  return {
    repositories: {
      async insert(r) {
        if ([...repos.rows.values()].some((o) => o.name === r.name))
          throw new AppError("CONFLICT", `repository "${r.name}" exists`);
        repos.insert(r);
      },
      async update(r) {
        repos.update(r);
      },
      async get(id) {
        return repos.get(id);
      },
      async list() {
        return repos.all().sort((a, b) => a.name.localeCompare(b.name));
      },
    },
    workspaces: {
      async insert(w) {
        assertUniqueWorkspace(w);
        workspaces.insert(w);
      },
      async update(w) {
        assertUniqueWorkspace(w);
        workspaces.update(w);
      },
      async get(id) {
        return workspaces.get(id);
      },
      async listByOwner(ownerId) {
        return workspaces
          .all()
          .filter((w) => w.ownerId === ownerId && w.status !== "deleted")
          .sort((a, b) => b.createdAt - a.createdAt);
      },
      async listActiveByRepository(repositoryId) {
        return workspaces
          .all()
          .filter((w) => w.repositoryId === repositoryId && LIVE.has(w.status));
      },
      async listExpiredBefore(at) {
        return workspaces.all().filter((w) => LIVE.has(w.status) && w.expiresAt <= at);
      },
    },
    snapshots: {
      async insert(s) {
        snapshots.insert(s);
      },
      async get(id) {
        return snapshots.get(id);
      },
      async listByWorkspace(id) {
        return snapshots
          .all()
          .filter((s) => s.workspaceId === id)
          .sort((a, b) => b.createdAt - a.createdAt);
      },
      async listByOwner(id) {
        return snapshots
          .all()
          .filter((s) => s.ownerId === id)
          .sort((a, b) => b.createdAt - a.createdAt);
      },
    },
    changeRequests: {
      async insert(c) {
        crs.insert(c);
      },
      async update(c) {
        crs.update(c);
      },
      async listByWorkspace(id) {
        return crs
          .all()
          .filter((c) => c.workspaceId === id)
          .sort((a, b) => b.createdAt - a.createdAt);
      },
    },
    builds: {
      async insert(b) {
        builds.insert(b);
      },
      async update(b) {
        builds.update(b);
      },
      async get(id) {
        return builds.get(id);
      },
      async listByWorkspace(id) {
        return builds
          .all()
          .filter((b) => b.workspaceId === id)
          .sort((a, b) => b.createdAt - a.createdAt);
      },
    },
    permissions: {
      async insert(p) {
        const dup = [...perms.rows.values()].some(
          (o) =>
            o.subjectType === p.subjectType &&
            o.subject === p.subject &&
            o.resourceType === p.resourceType &&
            o.resource === p.resource,
        );
        if (dup) throw new AppError("CONFLICT", "permission already granted");
        perms.insert(p);
      },
      async delete(id) {
        perms.rows.delete(id);
      },
      async list() {
        return perms.all();
      },
    },
    audit: {
      async append(e) {
        audit.push(clone(e));
      },
      async query(f) {
        return audit
          .filter(
            (e) =>
              (!f.repositoryId || e.repositoryId === f.repositoryId) &&
              (!f.actor || e.actor === f.actor) &&
              (!f.resourceId || e.resourceId === f.resourceId),
          )
          .sort((a, b) => b.at - a.at)
          .slice(0, f.limit)
          .map(clone);
      },
    },
  };
}
