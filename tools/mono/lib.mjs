// Pure functions behind the mono CLI (unit-tested in lib.test.mjs).
import { posix } from "node:path";

/** Always present in a sparse checkout: the CLI itself and git hooks. */
export const ALWAYS_INCLUDED = ["tools", ".husky", ".github"];

/** Resolve "@ovw/uber" | "uber" | "apps/uber" to a project. */
export function resolveProject(projects, query) {
  const hit = projects.find(
    (p) => p.name === query || p.short === query || p.dir === query.replace(/\/$/, ""),
  );
  if (!hit) {
    throw new Error(
      `unknown project "${query}". Known: ${projects.map((p) => p.short).join(", ")}`,
    );
  }
  return hit;
}

/** All internal dependencies of `project`, transitively, excluding itself. */
export function transitiveDeps(project, projects) {
  const byName = new Map(projects.map((p) => [p.name, p]));
  const seen = new Set();
  const stack = [...project.deps];
  while (stack.length) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const dep = byName.get(name);
    if (!dep)
      throw new Error(`${project.name} depends on unknown internal package ${name}`);
    stack.push(...dep.deps);
  }
  return [...seen].sort().map((n) => byName.get(n));
}

/** Directories for a cone-mode sparse checkout of the given projects. */
export function sparsePaths(selected, projects) {
  const dirs = new Set(ALWAYS_INCLUDED);
  for (const p of selected) {
    dirs.add(p.dir);
    for (const extra of p.extraPaths ?? []) dirs.add(extra);
    for (const d of transitiveDeps(p, projects)) dirs.add(d.dir);
  }
  return [...dirs].sort();
}

/** Extract module specifiers from source text (import/export-from/dynamic import). */
export function findImports(source) {
  const specs = [];
  const re =
    /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g;
  for (const m of source.matchAll(re)) specs.push(m[1] ?? m[2] ?? m[3]);
  return specs;
}

/**
 * Boundary rules (the "visibility" rules of the monorepo):
 *  1. A project may import another project only via its package name.
 *  2. ...and only if declared in its package.json.
 *  3. libs never depend on apps; apps never depend on apps.
 *  4. No relative import may escape the project directory.
 */
export function assertBoundaries(project, projects, imports) {
  const violations = [];
  const byName = new Map(projects.map((p) => [p.name, p]));
  for (const { file, spec } of imports) {
    if (spec.startsWith("@ovw/")) {
      const target = spec.split("/").slice(0, 2).join("/");
      const dep = byName.get(target);
      if (!dep) violations.push(`${file}: imports unknown package ${spec}`);
      else if (!project.deps.includes(target))
        violations.push(
          `${file}: imports ${spec} but ${project.name} does not declare it in package.json`,
        );
      else if (dep.kind === "app")
        violations.push(`${file}: ${project.name} must not depend on app ${target}`);
      else if (spec !== target)
        violations.push(
          `${file}: deep import ${spec}; use the package entrypoint ${target}`,
        );
    } else if (spec.startsWith(".")) {
      const resolved = posix.normalize(posix.join(posix.dirname(file), spec));
      if (!resolved.startsWith(project.dir + "/"))
        violations.push(`${file}: relative import "${spec}" escapes ${project.dir}`);
    }
  }
  for (const depName of project.deps) {
    const dep = byName.get(depName);
    if (dep?.kind === "app")
      violations.push(`${project.name}: package.json depends on app ${depName}`);
  }
  return violations;
}
