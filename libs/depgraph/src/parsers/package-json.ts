import type { ParsedManifest, Ref } from "../types.ts";

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/** `package.json` -> name, tasks (scripts) and name-based references to other projects. */
export function parsePackageJson(text: string, file: string): ParsedManifest | null {
  const pkg = JSON.parse(text) as Record<string, unknown>;
  if (pkg["workspaces"]) return null; // a workspace ROOT manifest, not a project
  const refs: Ref[] = [];
  for (const field of DEP_FIELDS) {
    for (const dep of Object.keys((pkg[field] ?? {}) as Record<string, string>)) {
      refs.push({
        by: "name",
        value: dep,
        edge: "package",
        detail: `package.json ${field}: ${dep}`,
      });
    }
  }
  const scripts = (pkg["scripts"] ?? {}) as Record<string, string>;
  const dev = (pkg["devDependencies"] ?? {}) as Record<string, string>;
  const isTs =
    "typescript" in dev || "typescript" in ((pkg["dependencies"] ?? {}) as object);
  return {
    kind: "package.json",
    file,
    ...(typeof pkg["name"] === "string" ? { name: pkg["name"] } : {}),
    language: isTs ? "typescript" : "javascript",
    tasks: scripts,
    refs,
  };
}
