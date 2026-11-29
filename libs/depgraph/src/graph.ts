import { isWithin } from "./paths.ts";
import type { Edge, Project, RepoConfig } from "./types.ts";

export const EMPTY_CONFIG: RepoConfig = {
  alwaysInclude: [],
  deniedPaths: [],
  globalFiles: [],
};

export interface GraphJSON {
  projects: Project[];
  edges: Edge[];
  config: RepoConfig;
  warnings: string[];
}

/** Immutable-ish dependency graph over projects. `from` depends on `to`. */
export class DependencyGraph {
  readonly projects: ReadonlyMap<string, Project>;
  readonly edges: readonly Edge[];
  readonly config: RepoConfig;
  readonly warnings: readonly string[];
  private readonly out = new Map<string, Edge[]>();
  private readonly inn = new Map<string, Edge[]>();
  private readonly byPathLongestFirst: Project[];

  constructor(
    projects: Project[],
    edges: Edge[],
    config: RepoConfig = EMPTY_CONFIG,
    warnings: string[] = [],
  ) {
    this.projects = new Map(projects.map((p) => [p.name, p]));
    this.edges = edges;
    this.config = config;
    this.warnings = warnings;
    for (const e of edges) {
      if (!this.projects.has(e.from) || !this.projects.has(e.to)) {
        throw new Error(`edge ${e.from} -> ${e.to} references an unknown project`);
      }
      (this.out.get(e.from) ?? this.out.set(e.from, []).get(e.from)!).push(e);
      (this.inn.get(e.to) ?? this.inn.set(e.to, []).get(e.to)!).push(e);
    }
    this.byPathLongestFirst = [...projects].sort((a, b) => b.path.length - a.path.length);
  }

  get(name: string): Project | undefined {
    return this.projects.get(name);
  }

  /** Edges leaving `name` (what it depends on). */
  dependenciesOf(name: string): readonly Edge[] {
    return this.out.get(name) ?? [];
  }

  /** Edges entering `name` (what depends on it). */
  dependentsOf(name: string): readonly Edge[] {
    return this.inn.get(name) ?? [];
  }

  /** The project owning a file: the one with the longest matching directory prefix. */
  projectForFile(file: string): Project | undefined {
    return this.byPathLongestFirst.find((p) => isWithin(file, p.path));
  }

  projectAtPath(path: string): Project | undefined {
    return [...this.projects.values()].find((p) => p.path === path);
  }

  /**
   * Strongly connected components with more than one member, or a self-loop (Tarjan, iterative so
   * a 10k-project chain cannot overflow the stack).
   */
  findCycles(): string[][] {
    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const result: string[][] = [];
    let counter = 0;
    const visit = (n: string): void => {
      index.set(n, counter);
      low.set(n, counter++);
      stack.push(n);
      onStack.add(n);
    };
    const popComponent = (root: string): string[] => {
      const comp: string[] = [];
      let n: string;
      do {
        n = stack.pop()!;
        onStack.delete(n);
        comp.push(n);
      } while (n !== root);
      return comp;
    };

    for (const root of this.projects.keys()) {
      if (index.has(root)) continue;
      const work: { node: string; i: number }[] = [{ node: root, i: 0 }];
      visit(root);
      while (work.length > 0) {
        const frame = work[work.length - 1]!;
        const edges = this.dependenciesOf(frame.node);
        if (frame.i < edges.length) {
          const next = edges[frame.i++]!.to;
          if (!index.has(next)) {
            visit(next);
            work.push({ node: next, i: 0 });
          } else if (onStack.has(next)) {
            low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
          }
          continue;
        }
        work.pop();
        const parent = work[work.length - 1];
        if (parent)
          low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
        if (low.get(frame.node) !== index.get(frame.node)) continue;
        const comp = popComponent(frame.node);
        if (comp.length > 1) result.push(comp.sort());
      }
    }
    return result.sort((a, b) => a[0]!.localeCompare(b[0]!));
  }

  toJSON(): GraphJSON {
    return {
      projects: [...this.projects.values()],
      edges: [...this.edges],
      config: this.config,
      warnings: [...this.warnings],
    };
  }

  static fromJSON(j: GraphJSON): DependencyGraph {
    return new DependencyGraph(j.projects, j.edges, j.config, j.warnings);
  }
}
