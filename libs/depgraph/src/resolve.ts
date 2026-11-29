import type { DependencyGraph } from "./graph.ts";
import { collapsePaths, isWithin, normalizePath } from "./paths.ts";
import type { Evidence, Inclusion, Project, ResolutionPlan } from "./types.ts";

export class SelectionError extends Error {
  readonly code = "UNKNOWN_SELECTION";
}

export interface ResolveOptions {
  /** Project names or directories the developer picked. */
  select: string[];
  /** Directories added by hand ("manual include"). */
  extraPaths?: string[];
}

/** First reason for a path wins, so explanations are stable and the shortest chain is kept. */
class InclusionSet {
  readonly byPath = new Map<string, Inclusion>();
  add(i: Inclusion): void {
    if (!this.byPath.has(i.path)) this.byPath.set(i.path, i);
  }
}

function pickRoots(graph: DependencyGraph, select: string[]): Project[] {
  return select.map((s) => {
    const hit = graph.get(s) ?? graph.projectAtPath(normalizePath(s));
    if (!hit) throw new SelectionError(`unknown project or path "${s}"`);
    return hit;
  });
}

/**
 * Breadth-first walk from the roots, so every inclusion carries the SHORTEST dependency chain
 * ("database is needed because prediction-api -> database" beats a longer route through auth).
 */
function walkDependencies(
  graph: DependencyGraph,
  roots: Project[],
  into: InclusionSet,
): void {
  const visited = new Set<string>();
  const queue: { name: string; via: string[] }[] = [];
  for (const r of roots) {
    visited.add(r.name);
    queue.push({ name: r.name, via: [r.name] });
    into.add({
      path: r.path,
      project: r.name,
      reason: "selected",
      via: [r.name],
      evidence: null,
      explanation: `${r.path} was selected`,
    });
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    addDeclaredIncludes(graph.get(cur.name)!, cur.via, into);
    for (const edge of graph.dependenciesOf(cur.name)) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      const via = [...cur.via, edge.to];
      into.add(dependencyInclusion(graph.get(edge.to)!, cur.name, via, edge.evidence));
      queue.push({ name: edge.to, via });
    }
  }
}

function addDeclaredIncludes(project: Project, via: string[], into: InclusionSet): void {
  for (const inc of project.include) {
    into.add({
      path: inc,
      project: null,
      reason: "declared-include",
      via,
      evidence: {
        file: project.manifests[0] ?? "workspace.yaml",
        detail: `include: ${inc}`,
      },
      explanation: `${inc} is always required by ${project.name} (declared include)`,
    });
  }
}

function dependencyInclusion(
  target: Project,
  requiredBy: string,
  via: string[],
  evidence: Evidence,
): Inclusion {
  const chain = via.length > 2 ? ` (chain: ${via.join(" → ")})` : "";
  return {
    path: target.path,
    project: target.name,
    reason: "dependency",
    via,
    evidence,
    explanation: `${target.path} is required by ${requiredBy}${chain} — ${evidence.detail}`,
  };
}

function addFixedInclusions(
  graph: DependencyGraph,
  extraPaths: string[],
  into: InclusionSet,
): void {
  for (const p of graph.config.alwaysInclude) {
    into.add({
      path: p,
      project: null,
      reason: "always",
      via: [],
      evidence: null,
      explanation: `${p} is included in every workspace (workspace.yaml always_include)`,
    });
  }
  for (const raw of extraPaths) {
    const p = normalizePath(raw);
    if (p === "") continue;
    into.add({
      path: p,
      project: graph.projectAtPath(p)?.name ?? null,
      reason: "manual",
      via: [],
      evidence: null,
      explanation: `${p} was added manually`,
    });
  }
}

/**
 * Compute the minimal set of directories a workspace needs, and WHY each one is there.
 * Denied paths are dropped with a warning instead of failing: a service that depends on a
 * restricted directory should still be usable, just without that directory.
 */
export function resolveSelection(
  graph: DependencyGraph,
  opts: ResolveOptions,
): ResolutionPlan {
  const inclusions = new InclusionSet();
  const roots = pickRoots(graph, opts.select);
  walkDependencies(graph, roots, inclusions);
  addFixedInclusions(graph, opts.extraPaths ?? [], inclusions);

  const warnings: string[] = [];
  const kept: Inclusion[] = [];
  for (const i of inclusions.byPath.values()) {
    if (graph.config.deniedPaths.some((d) => isWithin(i.path, d))) {
      warnings.push(
        `${i.path} is denied by repository policy and was NOT included (${i.explanation})`,
      );
    } else kept.push(i);
  }

  const included = new Set(kept.flatMap((i) => (i.project ? [i.project] : [])));
  const cycles = graph.findCycles().filter((c) => c.some((n) => included.has(n)));
  for (const c of cycles)
    warnings.push(`circular dependency: ${[...c, c[0]!].join(" → ")}`);

  kept.sort((a, b) => a.path.localeCompare(b.path));
  return {
    roots: roots.map((r) => r.name),
    inclusions: kept,
    paths: collapsePaths(kept.map((i) => i.path)),
    cycles,
    warnings,
  };
}
