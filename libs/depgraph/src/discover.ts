import { DependencyGraph, EMPTY_CONFIG } from "./graph.ts";
import { basename, dirname, isWithin, joinPath } from "./paths.ts";
import { parseBuildBazel } from "./parsers/bazel.ts";
import { parseGoMod } from "./parsers/go-mod.ts";
import { parsePackageJson } from "./parsers/package-json.ts";
import { parseProjectJson } from "./parsers/project-json.ts";
import { normalizePyName, parsePyproject } from "./parsers/pyproject.ts";
import { parseWorkspaceYaml } from "./parsers/workspace-yaml.ts";
import type {
  Edge,
  Language,
  ParsedManifest,
  Project,
  ProjectKind,
  Ref,
  RepoConfig,
  RepoSource,
} from "./types.ts";

const IGNORED =
  /(^|\/)(node_modules|\.git|vendor|dist|build|\.venv|__pycache__|\.turbo)(\/|$)/;
const MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "project.json",
  "BUILD.bazel",
  "BUILD",
  "go.mod",
]);

/** Conventional top-level directory -> kind, used only when no manifest says otherwise. */
const KIND_BY_ROOT: Record<string, ProjectKind> = {
  apps: "app",
  services: "service",
  agents: "agent",
  shared: "library",
  libs: "library",
  packages: "library",
  infrastructure: "infra",
  infra: "infra",
};

interface Draft {
  path: string;
  manifests: ParsedManifest[];
  explicit?: ParsedManifest & { path: string };
}

/**
 * Build the dependency graph of a repository at one commit, from manifests ONLY. It reads a few
 * small files and never needs the source tree, so it runs on a blobless mirror in milliseconds
 * per manifest. One bad manifest becomes a warning, never a failure of the whole repo.
 */
export async function discoverGraph(source: RepoSource): Promise<DependencyGraph> {
  const files = (await source.listFiles()).filter((f) => !IGNORED.test(f));
  const warnings: string[] = [];
  let config: RepoConfig = EMPTY_CONFIG;
  const drafts = new Map<string, Draft>();
  const draft = (path: string): Draft =>
    drafts.get(path) ?? drafts.set(path, { path, manifests: [] }).get(path)!;

  const rootYaml = files.find((f) => f === "workspace.yaml" || f === "workspace.yml");
  if (rootYaml) {
    try {
      const parsed = parseWorkspaceYaml(await source.read(rootYaml), rootYaml);
      config = parsed.config;
      for (const p of parsed.projects) draft(p.path).explicit = p;
    } catch (err) {
      warnings.push(`${rootYaml}: ${(err as Error).message}`);
    }
  }

  for (const file of files) {
    const base = basename(file);
    const dir = dirname(file);
    if (!MANIFEST_NAMES.has(base) || dir === "") continue; // root manifests are not projects
    try {
      const text = await source.read(file);
      const parsed =
        base === "package.json"
          ? parsePackageJson(text, file)
          : base === "pyproject.toml"
            ? parsePyproject(text, file)
            : base === "project.json"
              ? parseProjectJson(text, file)
              : base === "go.mod"
                ? parseGoMod(text, file)
                : parseBuildBazel(text, file, dir);
      if (parsed) draft(dir).manifests.push(parsed);
    } catch (err) {
      warnings.push(`${file}: ${(err as Error).message}`);
    }
  }

  return assemble([...drafts.values()], files, config, warnings);
}

interface Registry {
  projects: Map<string, Project>;
  /** any known name (declared, normalised, or path) -> canonical project name */
  aliases: Map<string, string>;
  pathToName: Map<string, string>;
}

const allManifests = (d: Draft): ParsedManifest[] =>
  d.explicit ? [d.explicit, ...d.manifests] : d.manifests;

function buildProject(d: Draft, name: string): Project {
  const all = allManifests(d);
  const first = <T>(pick: (m: ParsedManifest) => T | undefined): T | undefined =>
    all.map(pick).find((v) => v !== undefined);
  return {
    name,
    path: d.path,
    language: first((m) => m.language) ?? ("other" as Language),
    kind:
      first((m) => m.projectKind) ??
      KIND_BY_ROOT[d.path.split("/")[0] ?? ""] ??
      "unknown",
    tags: [...new Set(all.flatMap((m) => m.tags ?? []))],
    manifests: [...new Set(all.map((m) => m.kind))],
    // earlier manifests (workspace.yaml) win on conflicting task names
    tasks: Object.assign({}, ...[...all].reverse().map((m) => m.tasks ?? {})) as Record<
      string,
      string
    >,
    include: [...new Set(all.flatMap((m) => m.include ?? []))],
  };
}

function registerProjects(drafts: Draft[], warnings: string[]): Registry {
  const reg: Registry = {
    projects: new Map(),
    aliases: new Map(),
    pathToName: new Map(),
  };
  for (const d of [...drafts].sort((a, b) => a.path.localeCompare(b.path))) {
    const all = allManifests(d);
    if (all.length === 0) continue;
    const declared = all.map((m) => m.name).filter((n): n is string => Boolean(n));
    let name = declared[0] ?? d.path;
    if (reg.projects.has(name)) {
      warnings.push(
        `duplicate project name "${name}" at ${d.path}; using the path as its name`,
      );
      name = d.path;
    }
    reg.projects.set(name, buildProject(d, name));
    reg.pathToName.set(d.path, name);
    for (const a of [...declared, name, d.path]) {
      reg.aliases.set(a, name);
      reg.aliases.set(normalizePyName(a), name);
    }
  }
  return reg;
}

function assemble(
  drafts: Draft[],
  files: string[],
  config: RepoConfig,
  warnings: string[],
): DependencyGraph {
  const reg = registerProjects(drafts, warnings);
  const { projects, aliases, pathToName } = reg;

  /** A directory that is not a project but is referenced (infrastructure/config). */
  const virtual = (path: string): string | null => {
    if (!files.some((f) => isWithin(f, path))) return null; // path does not exist at this commit
    const name = `path:${path}`;
    if (!projects.has(name)) {
      projects.set(name, {
        name,
        path,
        language: "other",
        kind: "path",
        tags: [],
        manifests: [],
        tasks: {},
        include: [],
      });
      pathToName.set(path, name);
    }
    return name;
  };
  const targetForPath = (path: string): string | null => {
    const exact = pathToName.get(path);
    if (exact) return exact;
    const owner = [...projects.values()]
      .filter((p) => p.kind !== "path" && isWithin(path, p.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return owner?.name ?? virtual(path);
  };
  const resolveRef = (ref: Ref, dir: string, file: string): string | null => {
    if (ref.by === "name")
      return aliases.get(ref.value) ?? aliases.get(normalizePyName(ref.value)) ?? null;
    try {
      return targetForPath(ref.by === "root-path" ? ref.value : joinPath(dir, ref.value));
    } catch {
      warnings.push(`${file}: path reference "${ref.value}" escapes the repository`);
      return null;
    }
  };

  const edges: Edge[] = [];
  const seen = new Set<string>();
  const declarations = drafts.flatMap((d) =>
    allManifests(d).flatMap((m) =>
      m.refs.map((ref) => ({ d, m, ref, from: pathToName.get(d.path) })),
    ),
  );
  for (const { d, m, ref, from } of declarations) {
    if (!from) continue;
    const to = resolveRef(ref, d.path, m.file);
    if (!to) {
      // Unknown NAMES are normal (third-party packages); unknown PATHS are worth a warning.
      if (ref.by !== "name")
        warnings.push(`${m.file}: ${ref.detail} does not match any directory`);
      continue;
    }
    const key = `${from}>${to}`; // one edge per pair: the FIRST declaration is its evidence
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    edges.push({
      from,
      to,
      kind: ref.edge,
      evidence: { file: m.file, detail: ref.detail },
    });
  }
  return new DependencyGraph([...projects.values()], edges, config, warnings);
}
