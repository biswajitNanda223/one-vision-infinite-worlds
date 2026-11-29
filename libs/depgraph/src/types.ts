/** Language/ecosystem a project belongs to. Used for display and tool selection only. */
export type Language = "typescript" | "javascript" | "python" | "go" | "bazel" | "other";

/** `path` nodes are directories that are not projects (e.g. infrastructure/config). */
export type ProjectKind =
  | "app"
  | "service"
  | "agent"
  | "library"
  | "infra"
  | "path"
  | "unknown";

export type ManifestKind =
  | "workspace.yaml"
  | "project.json"
  | "package.json"
  | "pyproject.toml"
  | "BUILD.bazel"
  | "go.mod";

export interface Project {
  name: string;
  /** Repo-relative POSIX directory, no leading/trailing slash. "" is never a project. */
  path: string;
  language: Language;
  kind: ProjectKind;
  tags: string[];
  /** Manifests this project was assembled from (a dir may have several). */
  manifests: ManifestKind[];
  /** task name -> shell command (from workspace.yaml or package.json scripts). */
  tasks: Record<string, string>;
  /** Extra directories this project always needs, regardless of dependencies. */
  include: string[];
}

export interface Evidence {
  file: string;
  detail: string;
}

export type EdgeKind = "declared" | "package" | "python" | "go" | "bazel" | "implicit";

/** `from` depends on `to`. Both are project names. */
export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  evidence: Evidence;
}

export interface RepoConfig {
  /** Directories every workspace gets (bootstrap scripts, root tooling). */
  alwaysInclude: string[];
  /** Paths no workspace may ever contain (secrets, restricted code). */
  deniedPaths: string[];
  /** Files that, when changed, affect every project (lockfiles, CI config). */
  globalFiles: string[];
}

export interface RepoSource {
  /** Every file path at the commit, repo-relative POSIX. */
  listFiles(): Promise<string[]>;
  read(path: string): Promise<string>;
}

/** What a manifest parser reports about one project, before names are resolved to edges. */
export interface ParsedManifest {
  kind: ManifestKind;
  file: string;
  /** Declared project name, if any. */
  name?: string;
  language?: Language;
  projectKind?: ProjectKind;
  tags?: string[];
  tasks?: Record<string, string>;
  include?: string[];
  /** Raw references to other projects: by name, by relative path, or by Bazel package. */
  refs: Ref[];
}

export type Ref =
  | { by: "name"; value: string; edge: EdgeKind; detail: string }
  | { by: "path"; value: string; edge: EdgeKind; detail: string } // relative to the manifest dir
  | { by: "root-path"; value: string; edge: EdgeKind; detail: string }; // relative to repo root

export type InclusionReason =
  | "selected"
  | "dependency"
  | "manual"
  | "always"
  | "declared-include";

export interface Inclusion {
  path: string;
  project: string | null;
  reason: InclusionReason;
  /** Project names from a selected root to this inclusion (inclusive). */
  via: string[];
  evidence: Evidence | null;
  explanation: string;
}

export interface ResolutionPlan {
  roots: string[];
  inclusions: Inclusion[];
  /** Minimal directory set for a sparse checkout (nested paths collapsed, sorted). */
  paths: string[];
  /** Strongly connected components with more than one project (or a self loop). */
  cycles: string[][];
  warnings: string[];
}
