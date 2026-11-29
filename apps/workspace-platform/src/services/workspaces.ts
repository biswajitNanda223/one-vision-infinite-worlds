import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { AppError, newId } from "@ovw/common";
import type { Clock, Logger } from "@ovw/common";
import { collapsePaths, isWithin, normalizePath } from "@ovw/depgraph";
import type { PlatformConfig } from "../config.ts";
import type {
  Principal,
  SnapshotRecord,
  TreeEntry,
  WorkspaceRecord,
  WorkspaceSelection,
  WorkspaceStats,
} from "../domain/types.ts";
import type {
  CredentialProvider,
  FileEntry,
  GitOperations,
  MergeCheck,
  Store,
} from "../ports.ts";
import { KeyedMutex } from "../util/mutex.ts";
import { resolveInside, resolveInsideReal } from "../util/safe-path.ts";
import type { AuditService } from "./audit.ts";
import type { PolicyEngine } from "./policy.ts";
import type { PlanResult, RepositoryService } from "./repositories.ts";
import { listDirectory, summarize } from "./tree.ts";

const NAME = /^[a-z0-9][a-z0-9-]{1,40}$/;

/** Normalise a user-supplied repository path; traversal is a client error, not a server crash. */
function repoPath(raw: string): string {
  if (raw.includes("\0")) throw new AppError("INVALID", "invalid path");
  try {
    return normalizePath(raw);
  } catch {
    throw new AppError("INVALID", "path escapes the repository");
  }
}
const MAX_TEXT_BYTES = 1024 * 1024;
const TOUCH_INTERVAL_MS = 60_000;
const STATES_TTL_MS = 2_000;

export interface CreateWorkspaceInput {
  repositoryId: string;
  name: string;
  ref?: string;
  select: string[];
  extraPaths?: string[];
  ttlHours?: number;
}

export interface OverlapReport {
  changed: string[];
  overlaps: { workspaceId: string; owner: string; name: string; files: string[] }[];
}

interface Deps {
  store: Store;
  git: GitOperations;
  creds: CredentialProvider;
  policy: PolicyEngine;
  audit: AuditService;
  repos: RepositoryService;
  clock: Clock;
  config: PlatformConfig;
  log: Logger;
}

/** Workspace lifecycle: create, inspect, expand, snapshot, restore, expire, delete (Phases 2 and 4). */
export class WorkspaceService {
  private readonly locks = new KeyedMutex();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly states = new Map<string, { at: number; entries: FileEntry[] }>();
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  /** Resolves when all background provisioning has finished (graceful shutdown, tests). */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled(this.jobs);
  }

  dirOf(ws: Pick<WorkspaceRecord, "dir">): string {
    return resolveInside(this.d.config.storageRoot, ws.dir);
  }

  // ---------- create / restore ----------

  async create(p: Principal, input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    if (!NAME.test(input.name))
      throw new AppError(
        "INVALID",
        "workspace name must be 2-41 chars: lowercase letters, digits, '-'",
      );
    if (!p.roles.some((r) => r === "developer" || r === "admin"))
      throw new AppError("FORBIDDEN", "your role cannot create workspaces");
    const active = (await this.d.store.workspaces.listByOwner(p.id)).filter(
      (w) => w.status === "creating" || w.status === "ready",
    );
    if (active.length >= this.d.config.maxActiveWorkspacesPerUser) {
      throw new AppError(
        "CONFLICT",
        `workspace quota reached (${this.d.config.maxActiveWorkspacesPerUser}); delete one first`,
      );
    }
    const plan = await this.d.repos.plan(p, input.repositoryId, {
      ...(input.ref ? { ref: input.ref } : {}),
      select: input.select,
      extraPaths: input.extraPaths ?? [],
    });
    return this.provision(p, {
      name: input.name,
      plan,
      selection: { projects: input.select, extraPaths: input.extraPaths ?? [] },
      ttlHours: input.ttlHours,
    });
  }

  private async provision(
    p: Principal,
    o: {
      name: string;
      plan: PlanResult;
      selection: WorkspaceSelection;
      ttlHours?: number | undefined;
      afterCreate?: (dir: string) => Promise<void>;
    },
  ): Promise<WorkspaceRecord> {
    const { config, clock } = this.d;
    if (o.plan.estimate.bytes > config.maxWorkspaceBytes) {
      throw new AppError(
        "INVALID",
        `this selection would download ${o.plan.estimate.bytes} bytes, above the ${config.maxWorkspaceBytes} byte limit; select less or ask an admin`,
      );
    }
    const id = newId("wsp");
    const now = clock.now();
    const ttl = Math.min(
      (o.ttlHours ?? config.workspaceTtlMs / 3600_000) * 3600_000,
      config.maxWorkspaceLifetimeMs,
    );
    const slug =
      (p.email.split("@")[0] ?? "dev")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "dev";
    const ws: WorkspaceRecord = {
      id,
      ownerId: p.id,
      repositoryId: o.plan.repositoryId,
      name: o.name,
      status: "creating",
      baseRef: o.plan.baseRef,
      baseSha: o.plan.baseSha,
      branch: `ws/${slug}/${o.name}-${id.slice(4, 12)}`,
      selection: o.selection,
      plan: o.plan.plan,
      dir: `workspaces/${id}`,
      error: null,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
      expiresAt: now + ttl,
    };
    await this.d.store.workspaces.insert(ws); // enforces unique live name
    await this.d.audit.record({
      actor: p.id,
      action: "workspace.create",
      resourceType: "workspace",
      resourceId: id,
      repositoryId: ws.repositoryId,
      detail: {
        name: ws.name,
        baseSha: ws.baseSha,
        paths: ws.plan.paths,
        estimateBytes: o.plan.estimate.bytes,
      },
    });

    const job = this.runProvision(p, ws, o.afterCreate).finally(() =>
      this.jobs.delete(job),
    );
    this.jobs.add(job);
    return ws;
  }

  private async runProvision(
    p: Principal,
    ws: WorkspaceRecord,
    afterCreate?: (dir: string) => Promise<void>,
  ): Promise<void> {
    const dir = this.dirOf(ws);
    try {
      const repo = await this.d.store.repositories.get(ws.repositoryId);
      if (!repo) throw new AppError("NOT_FOUND", "repository vanished");
      const creds = await this.d.creds.get(repo.credentialRef);
      await this.d.git.createWorkspace({
        dir,
        remoteUrl: repo.remoteUrl,
        baseSha: ws.baseSha,
        branch: ws.branch,
        paths: ws.plan.paths,
        identity: { name: p.name, email: p.email },
        creds,
      });
      if (afterCreate) await afterCreate(dir);
      await this.d.store.workspaces.update({
        ...ws,
        status: "ready",
        updatedAt: this.d.clock.now(),
      });
    } catch (err) {
      await this.d.git.remove(dir).catch(() => undefined);
      const message = err instanceof Error ? err.message : String(err);
      this.d.log.error("workspace provisioning failed", {
        workspaceId: ws.id,
        err: message,
      });
      await this.d.store.workspaces.update({
        ...ws,
        status: "failed",
        error: message.slice(0, 500),
        updatedAt: this.d.clock.now(),
      });
      await this.d.audit.record({
        actor: p.id,
        action: "workspace.provision",
        resourceType: "workspace",
        resourceId: ws.id,
        repositoryId: ws.repositoryId,
        outcome: "error",
        detail: { error: message.slice(0, 500) },
      });
    }
  }

  // ---------- read ----------

  /** Owner (or admin) only. Anyone else gets NOT_FOUND so workspace ids cannot be probed. */
  async load(p: Principal, id: string): Promise<WorkspaceRecord> {
    const ws = await this.d.store.workspaces.get(id);
    if (
      !ws ||
      ws.status === "deleted" ||
      (ws.ownerId !== p.id && !this.d.policy.isAdmin(p))
    )
      throw new AppError("NOT_FOUND", `workspace ${id} not found`);
    return ws;
  }

  async list(p: Principal): Promise<WorkspaceRecord[]> {
    return this.d.store.workspaces.listByOwner(p.id);
  }

  private async ready(p: Principal, id: string): Promise<WorkspaceRecord> {
    const ws = await this.load(p, id);
    if (ws.status === "creating")
      throw new AppError("CONFLICT", "workspace is still being created");
    if (ws.status !== "ready")
      throw new AppError("CONFLICT", `workspace is ${ws.status}`);
    return this.touch(ws);
  }

  /** Rolling expiry: activity pushes the deadline out, up to the hard lifetime cap. */
  private async touch(ws: WorkspaceRecord): Promise<WorkspaceRecord> {
    const now = this.d.clock.now();
    if (now - ws.lastActiveAt < TOUCH_INTERVAL_MS) return ws;
    const next = {
      ...ws,
      lastActiveAt: now,
      updatedAt: now,
      expiresAt: Math.min(
        now + this.d.config.workspaceTtlMs,
        ws.createdAt + this.d.config.maxWorkspaceLifetimeMs,
      ),
    };
    if (next.expiresAt > ws.expiresAt) await this.d.store.workspaces.update(next);
    return next.expiresAt > ws.expiresAt ? next : ws;
  }

  private async entries(ws: WorkspaceRecord): Promise<FileEntry[]> {
    const hit = this.states.get(ws.id);
    if (hit && this.d.clock.now() - hit.at < STATES_TTL_MS) return hit.entries;
    const entries = await this.d.git.fileStates(
      this.dirOf(ws),
      await this.d.repos.blobSizes(ws.repositoryId, ws.baseSha),
    );
    this.states.set(ws.id, { at: this.d.clock.now(), entries });
    return entries;
  }

  private invalidate(id: string): void {
    this.states.delete(id);
  }

  async stats(p: Principal, id: string): Promise<WorkspaceStats> {
    const ws = await this.ready(p, id);
    const [entries, disk] = await Promise.all([
      this.entries(ws),
      this.d.git.diskUsage(this.dirOf(ws)),
    ]);
    return {
      ...summarize(entries),
      diskWorktreeBytes: disk.worktreeBytes,
      diskGitBytes: disk.gitBytes,
    };
  }

  async tree(p: Principal, id: string, path = ""): Promise<TreeEntry[]> {
    const ws = await this.ready(p, id);
    const dir = path === "" ? "" : repoPath(path);
    return listDirectory(await this.entries(ws), dir);
  }

  // ---------- change the workspace ----------

  async expand(
    p: Principal,
    id: string,
    req: { select?: string[]; extraPaths?: string[] },
  ): Promise<WorkspaceRecord> {
    const ws = await this.ready(p, id);
    return this.locks.run(id, async () => {
      const selection: WorkspaceSelection = {
        projects: [...new Set([...ws.selection.projects, ...(req.select ?? [])])],
        extraPaths: [...new Set([...ws.selection.extraPaths, ...(req.extraPaths ?? [])])],
      };
      const plan = await this.d.repos.plan(
        p,
        ws.repositoryId,
        { select: selection.projects, extraPaths: selection.extraPaths },
        ws.baseSha,
      );
      const repo = (await this.d.store.repositories.get(ws.repositoryId))!;
      const creds = await this.d.creds.get(repo.credentialRef);
      await this.d.git.setSparsePaths(this.dirOf(ws), plan.plan.paths, creds);
      this.invalidate(id);
      const next = { ...ws, selection, plan: plan.plan, updatedAt: this.d.clock.now() };
      await this.d.store.workspaces.update(next);
      await this.d.audit.record({
        actor: p.id,
        action: "workspace.expand",
        resourceType: "workspace",
        resourceId: id,
        repositoryId: ws.repositoryId,
        detail: { added: req, paths: plan.plan.paths },
      });
      return next;
    });
  }

  async extend(p: Principal, id: string, hours: number): Promise<WorkspaceRecord> {
    const ws = await this.ready(p, id);
    const next = {
      ...ws,
      expiresAt: Math.min(
        this.d.clock.now() + hours * 3600_000,
        ws.createdAt + this.d.config.maxWorkspaceLifetimeMs,
      ),
      updatedAt: this.d.clock.now(),
    };
    await this.d.store.workspaces.update(next);
    return next;
  }

  /** What changed here, and which OTHER live workspaces of the repository touch the same files. */
  async changes(p: Principal, id: string): Promise<OverlapReport> {
    const ws = await this.ready(p, id);
    const mine = (await this.d.git.diff(this.dirOf(ws), ws.baseSha)).changed;
    const overlaps: OverlapReport["overlaps"] = [];
    if (mine.length > 0) {
      for (const other of (
        await this.d.store.workspaces.listActiveByRepository(ws.repositoryId)
      )
        .filter((o) => o.id !== id && o.status === "ready")
        .slice(0, 50)) {
        const theirs = new Set(
          (
            await this.d.git
              .diff(this.dirOf(other), other.baseSha)
              .catch(() => ({ changed: [] as string[] }))
          ).changed,
        );
        const files = mine.filter((f) => theirs.has(f));
        if (files.length > 0)
          overlaps.push({
            workspaceId: other.id,
            owner: other.ownerId,
            name: other.name,
            files,
          });
      }
    }
    return { changed: mine, overlaps };
  }

  async conflicts(
    p: Principal,
    id: string,
    targetBranch?: string,
  ): Promise<MergeCheck & { targetBranch: string }> {
    const ws = await this.ready(p, id);
    const repo = (await this.d.store.repositories.get(ws.repositoryId))!;
    const target = targetBranch ?? repo.defaultBranch;
    const creds = await this.d.creds.get(repo.credentialRef);
    const result = await this.locks.run(id, () =>
      this.d.git.mergeCheck(this.dirOf(ws), ws.baseSha, target, creds),
    );
    await this.d.audit.record({
      actor: p.id,
      action: "workspace.conflict-check",
      resourceType: "workspace",
      resourceId: id,
      repositoryId: ws.repositoryId,
      detail: { target, clean: result.clean, conflicts: result.conflicts },
    });
    return { ...result, targetBranch: target };
  }

  // ---------- snapshots ----------

  async snapshot(
    p: Principal,
    id: string,
    reason: SnapshotRecord["reason"] = "manual",
  ): Promise<SnapshotRecord | null> {
    const ws = reason === "manual" ? await this.ready(p, id) : await this.load(p, id);
    return this.snapshotOf(ws, reason);
  }

  /** Persist uncommitted + committed changes as a binary patch against the base commit. */
  private async snapshotOf(
    ws: WorkspaceRecord,
    reason: SnapshotRecord["reason"],
  ): Promise<SnapshotRecord | null> {
    return this.locks.run(ws.id, async () => {
      const diff = await this.d.git.diff(this.dirOf(ws), ws.baseSha);
      if (diff.changed.length === 0) return null;
      const snapId = newId("snp");
      const patchFile = `snapshots/${snapId}.patch`;
      const full = resolveInside(this.d.config.storageRoot, patchFile);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, diff.patch, { mode: 0o600 });
      const rec: SnapshotRecord = {
        id: snapId,
        workspaceId: ws.id,
        repositoryId: ws.repositoryId,
        ownerId: ws.ownerId,
        baseSha: ws.baseSha,
        selection: ws.selection,
        patchFile,
        changedPaths: diff.changed,
        reason,
        createdAt: this.d.clock.now(),
      };
      await this.d.store.snapshots.insert(rec);
      await this.d.audit.record({
        actor: ws.ownerId,
        action: "workspace.snapshot",
        resourceType: "workspace",
        resourceId: ws.id,
        repositoryId: ws.repositoryId,
        detail: { snapshotId: snapId, reason, files: diff.changed.length },
      });
      return rec;
    });
  }

  async listSnapshots(p: Principal): Promise<SnapshotRecord[]> {
    return this.d.store.snapshots.listByOwner(p.id);
  }

  /** Recreate a workspace at the snapshot's base commit and re-apply its changes. */
  async restore(
    p: Principal,
    snapshotId: string,
    name: string,
  ): Promise<WorkspaceRecord> {
    const snap = await this.d.store.snapshots.get(snapshotId);
    if (!snap || (snap.ownerId !== p.id && !this.d.policy.isAdmin(p)))
      throw new AppError("NOT_FOUND", `snapshot ${snapshotId} not found`);
    if (!NAME.test(name)) throw new AppError("INVALID", "invalid workspace name");
    // Changed files may live outside the original selection (manual edits): include their directories.
    const extra = collapsePaths(
      snap.changedPaths.map((f) => dirname(f)).filter((d) => d !== "."),
    );
    const selection = {
      projects: snap.selection.projects,
      extraPaths: [...new Set([...snap.selection.extraPaths, ...extra])],
    };
    const plan = await this.d.repos.plan(
      p,
      snap.repositoryId,
      { select: selection.projects, extraPaths: selection.extraPaths },
      snap.baseSha,
    );
    const patch = await readFile(
      resolveInside(this.d.config.storageRoot, snap.patchFile),
    );
    return this.provision(p, {
      name,
      plan,
      selection,
      afterCreate: (dir) => this.d.git.applyPatch(dir, patch),
    });
  }

  // ---------- delete / expire ----------

  /** Remove the working copy. Unsaved work is snapshotted first so deletion is never data loss. */
  async remove(p: Principal, id: string): Promise<{ snapshotId: string | null }> {
    const ws = await this.load(p, id);
    return this.retire(ws, "deleted", "delete", p.id);
  }

  private async retire(
    ws: WorkspaceRecord,
    status: "deleted" | "expired",
    reason: SnapshotRecord["reason"],
    actor: string,
  ): Promise<{ snapshotId: string | null }> {
    let snapshotId: string | null = null;
    if (ws.status === "ready") {
      snapshotId =
        (
          await this.snapshotOf(ws, reason).catch((err: unknown) => {
            this.d.log.error("snapshot before cleanup failed", {
              workspaceId: ws.id,
              err: String(err),
            });
            return null;
          })
        )?.id ?? null;
    }
    await this.locks.run(ws.id, () => this.d.git.remove(this.dirOf(ws)));
    this.invalidate(ws.id);
    await this.d.store.workspaces.update({
      ...ws,
      status,
      updatedAt: this.d.clock.now(),
    });
    await this.d.audit.record({
      actor,
      action: status === "deleted" ? "workspace.delete" : "workspace.expire",
      resourceType: "workspace",
      resourceId: ws.id,
      repositoryId: ws.repositoryId,
      detail: { snapshotId },
    });
    return { snapshotId };
  }

  /** Sweeper: expire every workspace past its deadline (snapshotting unsaved work first). */
  async expireDue(): Promise<string[]> {
    const due = await this.d.store.workspaces.listExpiredBefore(this.d.clock.now());
    const done: string[] = [];
    for (const ws of due) {
      try {
        await this.retire(ws, "expired", "expiry", "system");
        done.push(ws.id);
      } catch (err) {
        this.d.log.error("expiring workspace failed", {
          workspaceId: ws.id,
          err: String(err),
        });
      }
    }
    return done;
  }

  // ---------- file content (remote IDE / dashboard editor) ----------

  private async inPlan(ws: WorkspaceRecord, path: string): Promise<void> {
    if (path === ".git" || path.startsWith(".git/"))
      throw new AppError("FORBIDDEN", "the .git directory is not accessible");
    const local = path.indexOf("/") < 0 || ws.plan.paths.some((d) => isWithin(path, d));
    if (!local)
      throw new AppError(
        "NOT_FOUND",
        `${path} is remote-only; add its directory to the workspace first`,
      );
  }

  async readFile(
    p: Principal,
    id: string,
    rawPath: string,
  ): Promise<{ path: string; content: string; bytes: number }> {
    const ws = await this.ready(p, id);
    const path = repoPath(rawPath);
    await this.inPlan(ws, path);
    const full = await resolveInsideReal(this.dirOf(ws), path);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) throw new AppError("NOT_FOUND", `${path} not found`);
    if (info.size > MAX_TEXT_BYTES)
      throw new AppError("INVALID", "file is larger than 1 MiB; use a remote IDE");
    const buf = await readFile(full);
    if (buf.includes(0)) throw new AppError("INVALID", "binary files cannot be shown");
    return { path, content: buf.toString("utf8"), bytes: info.size };
  }

  async writeFile(
    p: Principal,
    id: string,
    rawPath: string,
    content: string,
  ): Promise<{ path: string; bytes: number }> {
    const ws = await this.ready(p, id);
    const path = repoPath(rawPath);
    await this.inPlan(ws, path);
    if (Buffer.byteLength(content) > MAX_TEXT_BYTES)
      throw new AppError("INVALID", "content larger than 1 MiB");
    const full = await resolveInsideReal(this.dirOf(ws), path);
    await mkdir(dirname(full), { recursive: true });
    const tmp = join(dirname(full), `.${randomUUID()}.tmp`);
    await writeFile(tmp, content, "utf8");
    await rename(tmp, full); // atomic: a crash never leaves a half-written file
    this.invalidate(id);
    await this.d.audit.record({
      actor: p.id,
      action: "workspace.write",
      resourceType: "workspace",
      resourceId: id,
      repositoryId: ws.repositoryId,
      detail: { path },
    });
    return { path, bytes: Buffer.byteLength(content) };
  }
}
