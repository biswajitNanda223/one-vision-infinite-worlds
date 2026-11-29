import type { DependencyGraph } from "./graph.ts";
import { isWithin } from "./paths.ts";

export interface AffectedResult {
  /** Projects containing a changed file. */
  changed: string[];
  /** `changed` plus everything that transitively depends on it, sorted. */
  impacted: string[];
  /** Changed files that belong to no project (repo-level files). */
  unmapped: string[];
  /** A configured global file changed, so everything is impacted. */
  global: boolean;
}

/** Which projects must be rebuilt/retested for a set of changed files. */
export function affectedBy(
  graph: DependencyGraph,
  changedFiles: string[],
): AffectedResult {
  const changed = new Set<string>();
  const unmapped: string[] = [];
  let global = false;
  for (const file of changedFiles) {
    if (graph.config.globalFiles.some((g) => isWithin(file, g))) global = true;
    const owner = graph.projectForFile(file);
    if (owner) changed.add(owner.name);
    else unmapped.push(file);
  }
  const impacted = new Set<string>(global ? [...graph.projects.keys()] : changed);
  const queue = [...impacted];
  for (let head = 0; head < queue.length; head++) {
    for (const edge of graph.dependentsOf(queue[head]!)) {
      if (!impacted.has(edge.from)) {
        impacted.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  // virtual `path:` nodes are not buildable; callers care about real projects
  const real = (names: Iterable<string>): string[] =>
    [...names].filter((n) => graph.get(n)?.kind !== "path").sort();
  return {
    changed: real(changed),
    impacted: real(impacted),
    unmapped: unmapped.sort(),
    global,
  };
}

/**
 * Order `names` for execution: batches of projects that can run IN PARALLEL, dependencies
 * before dependents. Cycles cannot be ordered, so each cycle becomes one batch entry group
 * (reported via `cyclic`) and is run together rather than failing the whole build.
 */
export function buildBatches(
  graph: DependencyGraph,
  names: string[],
): { batches: string[][]; cyclic: string[][] } {
  const set = new Set(names);
  const remaining = new Map<string, Set<string>>();
  for (const n of set) {
    remaining.set(
      n,
      new Set(
        graph
          .dependenciesOf(n)
          .map((e) => e.to)
          .filter((t) => set.has(t) && t !== n),
      ),
    );
  }
  const batches: string[][] = [];
  const cyclic: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter(([, deps]) => deps.size === 0).map(([n]) => n);
    let batch = ready;
    if (ready.length === 0) {
      // everything left is in or behind a cycle: take the cycle(s) with no outside dependencies
      const cycles = graph.findCycles().filter((c) => c.every((n) => remaining.has(n)));
      const free = cycles.find((c) =>
        c.every((n) => [...remaining.get(n)!].every((d) => c.includes(d))),
      );
      batch = free ?? [remaining.keys().next().value as string];
      cyclic.push(batch);
    }
    batches.push(batch.sort());
    for (const n of batch) remaining.delete(n);
    for (const deps of remaining.values()) for (const n of batch) deps.delete(n);
  }
  return { batches, cyclic };
}
