import { parse } from "smol-toml";
import type { ParsedManifest, Ref } from "../types.ts";

/** PEP 503 normalisation: "Shared_Database.Core" -> "shared-database-core". */
export const normalizePyName = (n: string): string =>
  n.toLowerCase().replace(/[-_.]+/g, "-");

/** "shared-database[extra]>=1.0; python_version>'3.9'" -> "shared-database". */
export function pep508Name(req: string): string | null {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(req);
  return m?.[1] ?? null;
}

type Table = Record<string, unknown>;
const table = (v: unknown): Table =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Table) : {};

/** PEP 621 / PEP 735 requirement lists: `project.dependencies`, optional groups, dependency groups. */
function requirementLists(doc: Table): [string, unknown][] {
  const project = table(doc["project"]);
  const lists: [string, unknown][] = [["project.dependencies", project["dependencies"]]];
  for (const [g, reqs] of Object.entries(table(project["optional-dependencies"]))) {
    lists.push([`project.optional-dependencies.${g}`, reqs]);
  }
  for (const [g, reqs] of Object.entries(table(doc["dependency-groups"]))) {
    lists.push([`dependency-groups.${g}`, reqs]);
  }
  return lists;
}

function pep621Refs(doc: Table): Ref[] {
  const refs: Ref[] = [];
  for (const [where, reqs] of requirementLists(doc)) {
    for (const r of Array.isArray(reqs) ? reqs : []) {
      const name = typeof r === "string" ? pep508Name(r) : null;
      if (name)
        refs.push({
          by: "name",
          value: normalizePyName(name),
          edge: "python",
          detail: `pyproject.toml ${where}: ${name}`,
        });
    }
  }
  return refs;
}

function poetryRefs(tool: Table): Ref[] {
  const refs: Ref[] = [];
  for (const [name, spec] of Object.entries(
    table(table(tool["poetry"])["dependencies"]),
  )) {
    if (name === "python") continue;
    const path = table(spec)["path"];
    refs.push(
      typeof path === "string"
        ? {
            by: "path",
            value: path,
            edge: "python",
            detail: `pyproject.toml tool.poetry.dependencies.${name}.path = ${path}`,
          }
        : {
            by: "name",
            value: normalizePyName(name),
            edge: "python",
            detail: `pyproject.toml tool.poetry.dependencies: ${name}`,
          },
    );
  }
  return refs;
}

function uvRefs(tool: Table): Ref[] {
  const refs: Ref[] = [];
  for (const [name, spec] of Object.entries(table(table(tool["uv"])["sources"]))) {
    const s = table(spec);
    if (typeof s["path"] === "string") {
      refs.push({
        by: "path",
        value: s["path"],
        edge: "python",
        detail: `pyproject.toml tool.uv.sources.${name}.path = ${s["path"]}`,
      });
    } else if (s["workspace"] === true) {
      refs.push({
        by: "name",
        value: normalizePyName(name),
        edge: "python",
        detail: `pyproject.toml tool.uv.sources.${name} (workspace)`,
      });
    }
  }
  return refs;
}

/**
 * `pyproject.toml`. Supports PEP 621 `[project].dependencies`, Poetry
 * `[tool.poetry.dependencies]` (including `{ path = "../x" }`), and uv
 * `[tool.uv.sources]` (`{ path = ... }` / `{ workspace = true }`).
 */
export function parsePyproject(text: string, file: string): ParsedManifest {
  const doc = parse(text) as Table;
  const tool = table(doc["tool"]);
  const name = (table(doc["project"])["name"] ?? table(tool["poetry"])["name"]) as
    | string
    | undefined;
  return {
    kind: "pyproject.toml",
    file,
    ...(name ? { name: normalizePyName(name) } : {}),
    language: "python",
    refs: [...pep621Refs(doc), ...poetryRefs(tool), ...uvRefs(tool)],
  };
}
