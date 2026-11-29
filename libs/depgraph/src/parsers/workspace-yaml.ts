import { parse } from "yaml";
import { normalizePath } from "../paths.ts";
import type { Language, ParsedManifest, ProjectKind, RepoConfig } from "../types.ts";

const LANGUAGES: readonly Language[] = [
  "typescript",
  "javascript",
  "python",
  "go",
  "bazel",
  "other",
];
const KINDS: readonly ProjectKind[] = ["app", "service", "agent", "library", "infra"];

export interface WorkspaceYaml {
  config: RepoConfig;
  /** Explicit projects, keyed by the directory they live in. */
  projects: (ParsedManifest & { path: string })[];
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * Repo-level `workspace.yaml`. Everything is optional: the file only ADDS information that
 * cannot be inferred from package/pyproject/BUILD manifests (cross-language deps, config dirs).
 *
 *   version: 1
 *   always_include: [scripts/bootstrap]
 *   denied_paths: [infrastructure/secrets]
 *   global_files: [package-lock.json, .gitlab-ci.yml]
 *   projects:
 *     prediction-api:
 *       path: services/prediction-api
 *       language: python
 *       kind: service
 *       depends_on: [database, "path:infrastructure/config"]
 *       include: [infrastructure/config]
 *       tasks: { test: "pytest -q" }
 */
export function parseWorkspaceYaml(text: string, file = "workspace.yaml"): WorkspaceYaml {
  const doc = (parse(text) ?? {}) as Record<string, unknown>;
  const config: RepoConfig = {
    alwaysInclude: strings(doc["always_include"]).map(normalizePath),
    deniedPaths: strings(doc["denied_paths"]).map(normalizePath),
    globalFiles: strings(doc["global_files"]).map(normalizePath),
  };
  const projects: WorkspaceYaml["projects"] = [];
  const raw = (doc["projects"] ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, p] of Object.entries(raw)) {
    if (typeof p?.["path"] !== "string") {
      throw new Error(`${file}: project "${name}" needs a string "path"`);
    }
    const kind = KINDS.find((k) => k === p["kind"]);
    const language = LANGUAGES.find((l) => l === p["language"]);
    projects.push({
      kind: "workspace.yaml",
      file,
      path: normalizePath(p["path"]),
      name,
      ...(language ? { language } : {}),
      ...(kind ? { projectKind: kind } : {}),
      tags: strings(p["tags"]),
      tasks: (p["tasks"] ?? {}) as Record<string, string>,
      include: strings(p["include"]).map(normalizePath),
      refs: strings(p["depends_on"]).map((d) =>
        d.startsWith("path:")
          ? {
              by: "root-path" as const,
              value: normalizePath(d.slice(5)),
              edge: "declared" as const,
              detail: `workspace.yaml depends_on ${d}`,
            }
          : {
              by: "name" as const,
              value: d,
              edge: "declared" as const,
              detail: `workspace.yaml depends_on ${d}`,
            },
      ),
    });
  }
  return { config, projects };
}
