import { createHash } from "node:crypto";
import { join } from "node:path";
import { AppError, newId } from "@ovw/common";
import type { Clock, Logger } from "@ovw/common";
import { affectedBy, buildBatches, isWithin } from "@ovw/depgraph";
import type { DependencyGraph, Project } from "@ovw/depgraph";
import type { PlatformConfig } from "../config.ts";
import type {
  BuildRunRecord,
  Principal,
  TaskResult,
  WorkspaceRecord,
} from "../domain/types.ts";
import type { BuildCache, CommandRunner, GitOperations, Store } from "../ports.ts";
import type { AuditService } from "./audit.ts";
import type { RepositoryService } from "./repositories.ts";
import type { WorkspaceService } from "./workspaces.ts";

export interface StartBuildInput {
  tasks: string[];
  /** `affected`: projects impacted by your changes. `selected`: everything in the workspace. */
  scope: "affected" | "selected";
}

/** Everything a single task execution needs about the workspace it runs in. */
interface BuildContext {
  graph: DependencyGraph;
  ws: WorkspaceRecord;
  dir: string;
  /** Tree object of the working state: the source of every cache key. */
  treeSha: string;
}

interface Deps {
  store: Store;
  git: GitOperations;
  runner: CommandRunner;
  cache: BuildCache;
  repos: RepositoryService;
  workspaces: WorkspaceService;
  audit: AuditService;
  clock: Clock;
  config: PlatformConfig;
  log: Logger;
}

/** Affected-only, dependency-ordered, parallel, cached builds and tests (Phase 5). */
export class BuildService {
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled(this.jobs);
  }

  async start(
    p: Principal,
    workspaceId: string,
    input: StartBuildInput,
  ): Promise<BuildRunRecord> {
    if (!this.d.config.allowLocalExecution) {
      throw new AppError(
        "UNAVAILABLE",
        "builds are disabled on this server (no sandboxed runner configured)",
      );
    }
    if (
      input.tasks.length === 0 ||
      input.tasks.some((t) => !/^[a-z][a-z0-9:_-]{0,30}$/.test(t))
    )
      throw new AppError("INVALID", "tasks must be short names like test, build, lint");
    const ws = await this.d.workspaces.load(p, workspaceId);
    if (ws.status !== "ready")
      throw new AppError("CONFLICT", `workspace is ${ws.status}`);
    const run: BuildRunRecord = {
      id: newId("bld"),
      workspaceId,
      createdBy: p.id,
      tasks: input.tasks,
      scope: input.scope,
      status: "queued",
      impacted: [],
      results: [],
      createdAt: this.d.clock.now(),
      finishedAt: null,
    };
    await this.d.store.builds.insert(run);
    await this.d.audit.record({
      actor: p.id,
      action: "build.start",
      resourceType: "workspace",
      resourceId: workspaceId,
      repositoryId: ws.repositoryId,
      detail: { buildId: run.id, ...input },
    });
    const job = this.execute(ws, run, input).finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return run;
  }

  async get(p: Principal, buildId: string): Promise<BuildRunRecord> {
    const run = await this.d.store.builds.get(buildId);
    if (!run) throw new AppError("NOT_FOUND", `build ${buildId} not found`);
    await this.d.workspaces.load(p, run.workspaceId); // ownership check
    return run;
  }

  async list(p: Principal, workspaceId: string): Promise<BuildRunRecord[]> {
    await this.d.workspaces.load(p, workspaceId);
    return this.d.store.builds.listByWorkspace(workspaceId);
  }

  private async execute(
    ws: WorkspaceRecord,
    run: BuildRunRecord,
    input: StartBuildInput,
  ): Promise<void> {
    let current: BuildRunRecord = { ...run, status: "running" };
    const save = (patch: Partial<BuildRunRecord>): Promise<void> => {
      current = { ...current, ...patch };
      return this.d.store.builds.update(current);
    };
    try {
      await save({});
      const plan = await this.targets(ws, input);
      await save({ impacted: plan.impacted });
      if (plan.nothingChanged) {
        await save({
          status: "passed",
          results: [
            skipped(
              "(workspace)",
              input.tasks.join(","),
              "no changes: nothing is affected",
            ),
          ],
          finishedAt: this.d.clock.now(),
        });
        return;
      }
      const results = [...plan.notHere];
      const failed = await this.runTasks(
        plan.ctx,
        { present: plan.present, tasks: input.tasks },
        results,
        (r) => save({ results: [...r] }),
      );
      await save({
        status: failed ? "failed" : "passed",
        results,
        finishedAt: this.d.clock.now(),
      });
    } catch (err) {
      this.d.log.error("build crashed", { buildId: run.id, err: String(err) });
      const crash: TaskResult = {
        project: "(platform)",
        task: "-",
        outcome: "failed",
        note: "internal error while running the build",
        cached: false,
        durationMs: 0,
        log: String(err).slice(0, 500),
      };
      await save({
        status: "failed",
        results: [...current.results, crash],
        finishedAt: this.d.clock.now(),
      });
    }
  }

  /** Decide WHAT to build: impacted projects, split into those present here and those only CI can build. */
  private async targets(ws: WorkspaceRecord, input: StartBuildInput) {
    const repo = (await this.d.store.repositories.get(ws.repositoryId))!;
    const graph = await this.d.repos.graphAt(repo, ws.baseSha);
    const dir = this.d.workspaces.dirOf(ws);
    const diff = await this.d.git.diff(dir, ws.baseSha);
    const { impacted } = affectedBy(graph, diff.changed);
    const here = (name: string): boolean =>
      ws.plan.paths.some((d) => isWithin(graph.get(name)!.path, d));
    const target =
      input.scope === "affected"
        ? impacted
        : [...graph.projects.values()]
            .filter((x) => x.kind !== "path" && here(x.name))
            .map((x) => x.name);
    const note =
      "not in this workspace: it will be built by CI (add it to the workspace to run it here)";
    return {
      impacted,
      nothingChanged: input.scope === "affected" && diff.changed.length === 0,
      present: target.filter(here),
      notHere: target
        .filter((n) => !here(n))
        .flatMap((n) => input.tasks.map((t) => skipped(n, t, note))),
      ctx: { graph, ws, dir, treeSha: diff.treeSha } satisfies BuildContext,
    };
  }

  /** Run every task over dependency-ordered batches; stop scheduling after the first failure. Returns whether any failed. */
  private async runTasks(
    ctx: BuildContext,
    job: { present: string[]; tasks: string[] },
    results: TaskResult[],
    progress: (r: TaskResult[]) => Promise<void>,
  ): Promise<boolean> {
    const { present, tasks } = job;
    const { batches } = buildBatches(ctx.graph, present);
    let failed = false;
    for (const task of tasks) {
      for (const batch of batches) {
        if (failed) {
          results.push(
            ...batch.map((n) => skipped(n, task, "not run: an earlier project failed")),
          );
          continue;
        }
        const batchResults = await this.runBatch(ctx, batch, task);
        results.push(...batchResults);
        failed = batchResults.some((r) => r.outcome === "failed");
        await progress(results);
      }
    }
    return failed;
  }

  /** Run one dependency-free batch with bounded parallelism. */
  private async runBatch(
    ctx: BuildContext,
    batch: string[],
    task: string,
  ): Promise<TaskResult[]> {
    const out: TaskResult[] = [];
    const queue = [...batch];
    const worker = async (): Promise<void> => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
        out.push(await this.runOne(ctx, ctx.graph.get(n)!, task));
      }
    };
    const width = Math.max(1, Math.min(this.d.config.buildConcurrency, batch.length));
    await Promise.all(Array.from({ length: width }, worker));
    return out.sort((a, b) => a.project.localeCompare(b.project));
  }

  /** Everything whose content can change this project's result: itself, its deps, declared includes. */
  private async inputsHash(
    ctx: BuildContext,
    project: Project,
    task: string,
    command: string,
  ): Promise<string> {
    const seen = new Set<string>([project.name]);
    const stack = [project.name];
    while (stack.length > 0) {
      for (const e of ctx.graph.dependenciesOf(stack.pop()!)) {
        if (!seen.has(e.to)) {
          seen.add(e.to);
          stack.push(e.to);
        }
      }
    }
    const paths = [...seen]
      .flatMap((n) => [ctx.graph.get(n)!.path, ...ctx.graph.get(n)!.include])
      .sort();
    const hashes = await Promise.all(
      paths.map(
        async (p) => `${p}=${await this.d.git.pathHashAt(ctx.dir, ctx.treeSha, p)}`,
      ),
    );
    return createHash("sha256")
      .update(JSON.stringify({ task, command, hashes }))
      .digest("hex");
  }

  private async runOne(
    ctx: BuildContext,
    project: Project,
    task: string,
  ): Promise<TaskResult> {
    const command = project.tasks[task];
    if (!command)
      return skipped(project.name, task, `${project.name} has no "${task}" task`);
    const key = await this.inputsHash(ctx, project, task, command);
    const hit = await this.d.cache.get(key);
    if (hit) {
      return {
        project: project.name,
        task,
        outcome: "passed",
        note: "restored from build cache (identical inputs)",
        cached: true,
        durationMs: 0,
        log: hit.log,
      };
    }

    // Minimal environment: NONE of the server's variables (tokens, DB URLs) reach the command.
    const env = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: join(ctx.dir, ".home"),
      CI: "1",
      WORKSPACE_ID: ctx.ws.id,
    };
    const r = await this.d.runner.run({
      cwd: join(ctx.dir, project.path),
      command,
      env,
      timeoutMs: this.d.config.buildTimeoutMs,
    });
    const outcome = r.exitCode === 0 ? "passed" : "failed";
    if (outcome === "passed")
      await this.d.cache
        .put(key, { log: r.output, durationMs: r.durationMs })
        .catch(() => undefined);
    return {
      project: project.name,
      task,
      outcome,
      note: outcome === "failed" ? `exit code ${r.exitCode}` : null,
      cached: false,
      durationMs: r.durationMs,
      log: r.output,
    };
  }
}

const skipped = (project: string, task: string, note: string): TaskResult => ({
  project,
  task,
  outcome: "skipped",
  note,
  cached: false,
  durationMs: 0,
  log: "",
});
