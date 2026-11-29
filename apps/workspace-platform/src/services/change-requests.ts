import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import { isWithin } from "@ovw/depgraph";
import type {
  ChangeRequestRecord,
  Principal,
  RepositoryRecord,
  WorkspaceRecord,
} from "../domain/types.ts";
import type {
  CredentialProvider,
  GitOperations,
  ReviewProvider,
  Store,
} from "../ports.ts";
import type { AuditService } from "./audit.ts";
import type { PolicyEngine } from "./policy.ts";
import type { RepositoryService } from "./repositories.ts";
import type { WorkspaceService } from "./workspaces.ts";

export interface SubmitInput {
  title: string;
  description?: string;
  /** Commit message; defaults to the title. */
  message?: string;
  targetBranch?: string;
}

interface Deps {
  store: Store;
  git: GitOperations;
  creds: CredentialProvider;
  review: ReviewProvider;
  policy: PolicyEngine;
  audit: AuditService;
  repos: RepositoryService;
  workspaces: WorkspaceService;
  clock: Clock;
}

/** Workspace -> reviewed change (workflow steps 9-11). Merging stays with the code host. */
export class ChangeRequestService {
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  async submit(
    p: Principal,
    workspaceId: string,
    input: SubmitInput,
  ): Promise<ChangeRequestRecord> {
    if (input.title.trim().length < 3 || input.title.length > 200)
      throw new AppError("INVALID", "title must be 3-200 characters");
    const ws = await this.d.workspaces.load(p, workspaceId);
    if (ws.status !== "ready")
      throw new AppError("CONFLICT", `workspace is ${ws.status}`);
    const repo = (await this.d.store.repositories.get(ws.repositoryId))!;

    // Writing back needs WRITE on the repository, and on every project the change touches.
    if (!(await this.d.policy.canAccessRepository(p, repo.id, "write"))) {
      await this.d.audit.record({
        actor: p.id,
        action: "change-request.submit",
        resourceType: "workspace",
        resourceId: ws.id,
        repositoryId: repo.id,
        outcome: "denied",
        detail: { reason: "no write access" },
      });
      throw new AppError("FORBIDDEN", "you do not have write access to this repository");
    }
    const diff = await this.d.git.diff(this.d.workspaces.dirOf(ws), ws.baseSha);
    if (diff.changed.length === 0)
      throw new AppError("INVALID", "there are no changes to submit");
    await this.assertMayWrite({
      principal: p,
      repositoryId: repo.id,
      sha: ws.baseSha,
      changed: diff.changed,
      workspaceId: ws.id,
    });

    const target = input.targetBranch ?? repo.defaultBranch;
    const check = await this.d.workspaces.conflicts(p, ws.id, target);
    if (!check.clean) {
      throw new AppError(
        "CONFLICT",
        `your changes conflict with ${target} in: ${check.conflicts.join(", ")}. Resolve them in the workspace and retry`,
      );
    }
    return this.publish({ p, ws, repo, input, target, files: diff.changed.length });
  }

  /** Commit, push, and create (or update) the change request on the code host. */
  private async publish(o: {
    p: Principal;
    ws: WorkspaceRecord;
    repo: RepositoryRecord;
    input: SubmitInput;
    target: string;
    files: number;
  }): Promise<ChangeRequestRecord> {
    const { p, ws, repo, input, target, files } = o;
    const creds = await this.d.creds.get(repo.credentialRef);
    const dir = this.d.workspaces.dirOf(ws);
    const headSha = await this.d.git.commitAll(dir, input.message ?? input.title);
    await this.d.git.push(dir, ws.branch, creds);

    // Re-submitting after more edits just updates the open change request (the push already did).
    const existing = (await this.d.store.changeRequests.listByWorkspace(ws.id)).find(
      (c) => c.status === "open" && c.targetBranch === target,
    );
    const now = this.d.clock.now();
    let record: ChangeRequestRecord;
    if (existing) {
      record = { ...existing, headSha, title: input.title, updatedAt: now };
      await this.d.store.changeRequests.update(record);
    } else {
      const created = await this.d.review.create({
        repo,
        sourceBranch: ws.branch,
        targetBranch: target,
        title: input.title,
        description: input.description ?? "",
        creds,
      });
      record = {
        id: newId("chr"),
        workspaceId: ws.id,
        repositoryId: repo.id,
        externalId: created.externalId,
        url: created.url,
        title: input.title,
        sourceBranch: ws.branch,
        targetBranch: target,
        headSha,
        status: "open",
        createdBy: p.id,
        createdAt: now,
        updatedAt: now,
      };
      await this.d.store.changeRequests.insert(record);
    }
    await this.d.audit.record({
      actor: p.id,
      action: existing ? "change-request.update" : "change-request.create",
      resourceType: "workspace",
      resourceId: ws.id,
      repositoryId: repo.id,
      detail: { changeRequestId: record.id, url: record.url, files, headSha },
    });
    return record;
  }

  private async assertMayWrite(o: {
    principal: Principal;
    repositoryId: string;
    sha: string;
    changed: string[];
    workspaceId: string;
  }): Promise<void> {
    const repo = (await this.d.store.repositories.get(o.repositoryId))!;
    const graph = await this.d.repos.graphAt(repo, o.sha);
    const owners = new Set(
      o.changed
        .flatMap((f) =>
          graph.projectForFile(f)?.kind !== "path"
            ? [graph.projectForFile(f)?.name ?? ""]
            : [],
        )
        .filter(Boolean),
    );
    const writable = await this.d.policy.readableProjects(
      o.principal,
      o.repositoryId,
      [...owners],
      "write",
    );
    const blocked = [...owners].filter((n) => !writable.has(n));
    const denied = o.changed.filter((f) =>
      graph.config.deniedPaths.some((d) => isWithin(f, d)),
    );
    if (blocked.length > 0 || denied.length > 0) {
      await this.d.audit.record({
        actor: o.principal.id,
        action: "change-request.submit",
        resourceType: "workspace",
        resourceId: o.workspaceId,
        repositoryId: o.repositoryId,
        outcome: "denied",
        detail: { projects: blocked, denied },
      });
      throw new AppError(
        "FORBIDDEN",
        `you may not change: ${[...blocked, ...denied].join(", ")}`,
      );
    }
  }

  /** Change requests of a workspace; `refresh` asks the code host for the current status. */
  async list(
    p: Principal,
    workspaceId: string,
    refresh = false,
  ): Promise<ChangeRequestRecord[]> {
    const ws = await this.d.workspaces.load(p, workspaceId);
    const records = await this.d.store.changeRequests.listByWorkspace(ws.id);
    if (!refresh) return records;
    const repo = (await this.d.store.repositories.get(ws.repositoryId))!;
    const creds = await this.d.creds.get(repo.credentialRef);
    const out: ChangeRequestRecord[] = [];
    for (const r of records) {
      if (r.status !== "open") {
        out.push(r);
        continue;
      }
      const status = await this.d.review
        .status({ repo, externalId: r.externalId, creds })
        .catch(() => r.status);
      const next =
        status === r.status ? r : { ...r, status, updatedAt: this.d.clock.now() };
      if (next !== r) await this.d.store.changeRequests.update(next);
      out.push(next);
    }
    return out;
  }
}
