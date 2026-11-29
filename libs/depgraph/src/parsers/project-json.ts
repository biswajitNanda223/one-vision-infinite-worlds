import type { ParsedManifest, ProjectKind, Ref } from "../types.ts";

type Target = { dependsOn?: unknown[]; command?: string };

/** "other-project:build" -> "other-project". "^build" (deps first) and "build" name no project. */
function projectOfDependsOn(entry: unknown): { project: string; text: string } | null {
  const text =
    typeof entry === "string"
      ? entry
      : String((entry as { projects?: string } | null)?.projects ?? "");
  const m = /^([^^:]+):[^:]+$/.exec(text);
  return m?.[1] ? { project: m[1], text } : null;
}

function targetRefs(targets: Record<string, Target>): {
  refs: Ref[];
  tasks: Record<string, string>;
} {
  const refs: Ref[] = [];
  const tasks: Record<string, string> = {};
  for (const [target, def] of Object.entries(targets)) {
    if (typeof def.command === "string") tasks[target] = def.command;
    for (const entry of def.dependsOn ?? []) {
      const dep = projectOfDependsOn(entry);
      if (dep) {
        refs.push({
          by: "name",
          value: dep.project,
          edge: "implicit",
          detail: `project.json targets.${target}.dependsOn: ${dep.text}`,
        });
      }
    }
  }
  return { refs, tasks };
}

/** Nx-style `project.json`: `implicitDependencies` and `targets.*.dependsOn` ("proj:target"). */
export function parseProjectJson(text: string, file: string): ParsedManifest {
  const doc = JSON.parse(text) as Record<string, unknown>;
  const implicit: Ref[] = ((doc["implicitDependencies"] ?? []) as string[])
    .filter((d) => !d.startsWith("!"))
    .map((d) => ({
      by: "name",
      value: d,
      edge: "implicit",
      detail: `project.json implicitDependencies: ${d}`,
    }));
  const { refs, tasks } = targetRefs((doc["targets"] ?? {}) as Record<string, Target>);
  const projectKind: ProjectKind | undefined =
    doc["projectType"] === "library"
      ? "library"
      : doc["projectType"] === "application"
        ? "app"
        : undefined;
  return {
    kind: "project.json",
    file,
    ...(typeof doc["name"] === "string" ? { name: doc["name"] } : {}),
    ...(projectKind ? { projectKind } : {}),
    tags: ((doc["tags"] ?? []) as unknown[]).filter(
      (t): t is string => typeof t === "string",
    ),
    tasks,
    refs: [...implicit, ...refs],
  };
}
