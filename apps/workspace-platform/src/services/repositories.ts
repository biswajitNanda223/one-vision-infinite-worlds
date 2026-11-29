import { join } from "node:path";
import { AppError, newId } from "@ovw/common";
import type { Clock, Logger } from "@ovw/common";
import {
  collapsePaths,
  discoverGraph,
  resolveSelection,
  SelectionError,
} from "@ovw/depgraph";
import type { DependencyGraph, Project, ResolutionPlan } from "@ovw/depgraph";
import type { PlatformConfig } from "../config.ts";
import type { Principal, Provider, RepositoryRecord } from "../domain/types.ts";
import type { CredentialProvider, GitOperations, Store } from "../ports.ts";
import type { AuditService } from "./audit.ts";
import type { PolicyEngine } from "./policy.ts";

export interface PlanRequest {
  /** Branch, tag or commit SHA. Defaults to the repository's default branch. */
  ref?: string;
  select: string[];
  extraPaths?: string[];
}

export interface PlanResult {
  repositoryId: string;
  baseRef: string;
  baseSha: string;
  plan: ResolutionPlan;
  /** What the sparse set will download, from tree metadata, versus the whole repository. */
  estimate: { files: number; bytes: number };
  repository: { files: number; bytes: number };
}

export interface ProjectSummary {
  name: string;
  path: string;
  language: string;
  kind: string;
  dependsOn: string[];
  dependents: string[];
  tasks: string[];
  restricted: boolean;
}

const GRAPH_CACHE_SIZE = 64;

/** Repository registry, mirror management, discovery and plan resolution (Phases 1 and 3). */
export class RepositoryService {
  private readonly graphs = new Map<string, Promise<DependencyGraph>>();
  private readonly syncing = new Map<string, Promise<void>>();
  private readonly sizes = new Map<string, Promise<Map<string, number>>>();
  private readonly d: {
    store: Store;
    git: GitOperations;
    creds: CredentialProvider;
    policy: PolicyEngine;
    audit: AuditService;
    clock: Clock;
    config: PlatformConfig;
    log: Logger;
  };

  constructor(deps: RepositoryService["d"]) {
    this.d = deps;
  }

  mirrorDir(repoId: string): string {
    return join(this.d.config.storageRoot, "mirrors", `${repoId}.git`);
  }

  async register(
    p: Principal,
    input: {
      name: string;
      provider: Provider;
      remoteUrl: string;
      defaultBranch?: string;
      projectRef: string;
      credentialRef?: string | null;
    },
  ): Promise<RepositoryRecord> {
    if (!this.d.policy.isAdmin(p)) {
      await this.d.audit.record({
        actor: p.id,
        action: "repository.register",
        resourceType: "repository",
        resourceId: input.name,
        outcome: "denied",
      });
      throw new AppError("FORBIDDEN", "only admins can register repositories");
    }
    if (!/^[a-z0-9][a-z0-9._-]{1,62}$/.test(input.name))
      throw new AppError(
        "INVALID",
        "repository name must be lowercase letters, digits, . _ -",
      );
    if (/\/\/[^/@]*@/.test(input.remoteUrl))
      throw new AppError(
        "INVALID",
        "remoteUrl must not embed credentials; use credentialRef",
      );
    const rec: RepositoryRecord = {
      id: newId("rep"),
      name: input.name,
      provider: input.provider,
      remoteUrl: input.remoteUrl,
      defaultBranch: input.defaultBranch ?? "main",
      projectRef: input.projectRef,
      credentialRef: input.credentialRef ?? null,
      lastSyncedAt: null,
      lastSyncedSha: null,
      createdAt: this.d.clock.now(),
    };
    await this.d.store.repositories.insert(rec);
    await this.d.audit.record({
      actor: p.id,
      action: "repository.register",
      resourceType: "repository",
      resourceId: rec.id,
      repositoryId: rec.id,
      detail: { name: rec.name, provider: rec.provider },
    });
    return rec;
  }

  /** Repositories the principal may read. Others are invisible, not "forbidden". */
  async list(p: Principal): Promise<RepositoryRecord[]> {
    const all = await this.d.store.repositories.list();
    const visible: RepositoryRecord[] = [];
    for (const r of all)
      if (await this.d.policy.canAccessRepository(p, r.id, "read")) visible.push(r);
    return visible;
  }

  async get(
    p: Principal,
    id: string,
    need: "read" | "write" = "read",
  ): Promise<RepositoryRecord> {
    const repo = await this.d.store.repositories.get(id);
    if (!repo || !(await this.d.policy.canAccessRepository(p, id, "read")))
      throw new AppError("NOT_FOUND", `repository ${id} not found`);
    if (need === "write") await this.d.policy.assertRepository(p, id, "write");
    return repo;
  }

  /** Fetch the latest commits into the bare, blobless mirror. Coalesces concurrent syncs. */
  sync(repo: RepositoryRecord): Promise<void> {
    const running = this.syncing.get(repo.id);
    if (running) return running;
    const job = (async () => {
      const creds = await this.d.creds.get(repo.credentialRef);
      await this.d.git.syncMirror(this.mirrorDir(repo.id), repo.remoteUrl, creds);
      const sha = await this.d.git.resolveSha(
        this.mirrorDir(repo.id),
        repo.defaultBranch,
      );
      await this.d.store.repositories.update({
        ...repo,
        lastSyncedAt: this.d.clock.now(),
        lastSyncedSha: sha,
      });
      this.d.log.info("mirror synced", { repositoryId: repo.id, sha });
    })().finally(() => this.syncing.delete(repo.id));
    this.syncing.set(repo.id, job);
    return job;
  }

  private async fresh(repo: RepositoryRecord): Promise<RepositoryRecord> {
    const age =
      repo.lastSyncedAt === null ? Infinity : this.d.clock.now() - repo.lastSyncedAt;
    if (age > this.d.config.mirrorMaxAgeMs) {
      await this.sync(repo);
      return (await this.d.store.repositories.get(repo.id)) ?? repo;
    }
    return repo;
  }

  /** The dependency graph at a commit, built from manifests only and cached by (repo, sha). */
  graphAt(repo: RepositoryRecord, sha: string): Promise<DependencyGraph> {
    const key = `${repo.id}:${sha}`;
    let g = this.graphs.get(key);
    if (!g) {
      const mirror = this.mirrorDir(repo.id);
      g = discoverGraph({
        listFiles: () => this.d.git.listFiles(mirror, sha),
        read: (path) => this.d.git.readFile(mirror, sha, path),
      });
      g.catch(() => this.graphs.delete(key));
      this.graphs.set(key, g);
      if (this.graphs.size > GRAPH_CACHE_SIZE)
        this.graphs.delete(this.graphs.keys().next().value as string);
    }
    return g;
  }

  /** Per-file sizes at a commit, from the full mirror. Cached: the same commit is asked for repeatedly. */
  blobSizes(repoId: string, sha: string): Promise<ReadonlyMap<string, number>> {
    const key = `${repoId}:${sha}`;
    let hit = this.sizes.get(key);
    if (!hit) {
      hit = this.d.git.blobSizes(this.mirrorDir(repoId), sha);
      hit.catch(() => this.sizes.delete(key));
      this.sizes.set(key, hit);
      if (this.sizes.size > 8)
        this.sizes.delete(this.sizes.keys().next().value as string);
    }
    return hit;
  }

  async resolveRef(
    repo: RepositoryRecord,
    ref: string | undefined,
  ): Promise<{ ref: string; sha: string }> {
    const fresh = await this.fresh(repo);
    const wanted = ref ?? fresh.defaultBranch;
    return {
      ref: wanted,
      sha: await this.d.git.resolveSha(this.mirrorDir(repo.id), wanted),
    };
  }

  async projects(
    p: Principal,
    repoId: string,
    ref?: string,
  ): Promise<{
    baseSha: string;
    baseRef: string;
    projects: ProjectSummary[];
    cycles: string[][];
    warnings: string[];
  }> {
    const repo = await this.get(p, repoId);
    const { ref: baseRef, sha } = await this.resolveRef(repo, ref);
    const graph = await this.graphAt(repo, sha);
    const all = [...graph.projects.values()].filter((x) => x.kind !== "path");
    const readable = await this.d.policy.readableProjects(
      p,
      repo.id,
      all.map((x) => x.name),
    );
    const restrictedNames = new Set(
      all.filter((x) => !readable.has(x.name)).map((x) => x.name),
    );
    const summaries = all
      .filter((x) => readable.has(x.name))
      .map((x): ProjectSummary => ({
        name: x.name,
        path: x.path,
        language: x.language,
        kind: x.kind,
        dependsOn: graph
          .dependenciesOf(x.name)
          .map((e) => e.to)
          .filter((n) => !restrictedNames.has(n)),
        dependents: graph
          .dependentsOf(x.name)
          .map((e) => e.from)
          .filter((n) => !restrictedNames.has(n)),
        tasks: Object.keys(x.tasks).sort(),
        restricted: false,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    // Hide cycles/warnings that mention projects the caller may not even know exist.
    const visible = (names: string[]): boolean =>
      names.every((n) => !restrictedNames.has(n));
    return {
      baseSha: sha,
      baseRef,
      projects: summaries,
      cycles: graph.findCycles().filter(visible),
      warnings: graph.warnings.filter(
        (w) => ![...restrictedNames].some((n) => w.includes(n)),
      ),
    };
  }

  /**
   * Resolve a selection to a download plan, enforcing authorization on EVERY path it would
   * retrieve: unreadable dependencies are dropped with a warning (never retrieved), and an
   * unreadable root or manual path is rejected outright.
   */
  async plan(
    p: Principal,
    repoId: string,
    req: PlanRequest,
    pinnedSha?: string,
  ): Promise<PlanResult> {
    if (req.select.length === 0)
      throw new AppError("INVALID", "select at least one project or directory");
    if (req.select.length > 50 || (req.extraPaths?.length ?? 0) > 200)
      throw new AppError("INVALID", "selection is too large");
    const repo = await this.get(p, repoId);
    const resolved = pinnedSha
      ? { ref: pinnedSha, sha: pinnedSha }
      : await this.resolveRef(repo, req.ref);
    const graph = await this.graphAt(repo, resolved.sha);
    const names = [...graph.projects.values()]
      .filter((x) => x.kind !== "path")
      .map((x) => x.name);
    const readable = await this.d.policy.readableProjects(p, repo.id, names);

    const plan = await this.resolveAuthorized(
      { p, repoId: repo.id, graph, readable },
      req,
    );
    const mirror = this.mirrorDir(repo.id);
    const [estimate, repository] = await Promise.all([
      this.d.git.sizeOf(mirror, resolved.sha, plan.paths),
      this.d.git.totalSize(mirror, resolved.sha),
    ]);
    return {
      repositoryId: repo.id,
      baseRef: resolved.ref,
      baseSha: resolved.sha,
      plan,
      estimate,
      repository,
    };
  }

  /** Reject unreadable roots/manual paths outright; drop (with a warning) unreadable dependencies. */
  private async resolveAuthorized(
    ctx: { p: Principal; repoId: string; graph: DependencyGraph; readable: Set<string> },
    req: PlanRequest,
  ): Promise<ResolutionPlan> {
    const { p, repoId, graph, readable } = ctx;
    const deny = async (what: string): Promise<never> => {
      await this.d.audit.record({
        actor: p.id,
        action: "plan.resolve",
        resourceType: "repository",
        resourceId: repoId,
        repositoryId: repoId,
        outcome: "denied",
        detail: { what },
      });
      throw new AppError("FORBIDDEN", `not allowed to retrieve ${what}`);
    };
    const isHidden = (x: Project | undefined): boolean =>
      x !== undefined && x.kind !== "path" && !readable.has(x.name);
    let plan: ResolutionPlan;
    try {
      for (const s of req.select) {
        const project = graph.get(s) ?? graph.projectAtPath(s.replace(/^\/+|\/+$/g, ""));
        if (isHidden(project)) await deny(project!.name);
      }
      for (const extra of req.extraPaths ?? []) {
        if (isHidden(graph.projectForFile(collapsePaths([extra])[0] ?? "")))
          await deny(extra);
      }
      plan = resolveSelection(graph, {
        select: req.select,
        extraPaths: req.extraPaths ?? [],
      });
    } catch (err) {
      if (err instanceof SelectionError) throw new AppError("INVALID", err.message);
      if (err instanceof RangeError)
        throw new AppError("INVALID", "path escapes the repository"); // "../" in a selection
      throw err;
    }
    const kept = plan.inclusions.filter(
      (i) =>
        !i.project || graph.get(i.project)?.kind === "path" || readable.has(i.project),
    );
    const dropped = plan.inclusions.filter((i) => !kept.includes(i));
    return {
      ...plan,
      inclusions: kept,
      paths: collapsePaths(kept.map((i) => i.path)),
      warnings: [
        ...plan.warnings,
        ...dropped.map((i) => `${i.path} was excluded: you do not have access`),
      ],
    };
  }
}
