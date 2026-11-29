import type { ParsedManifest, Ref } from "../types.ts";

/**
 * `go.mod`: the module path is the project name; `replace x => ../shared/y` directives are how a
 * monorepo points one module at another, so they become path references.
 */
export function parseGoMod(text: string, file: string): ParsedManifest {
  const name = /^\s*module\s+(\S+)/m.exec(text)?.[1];
  const refs: Ref[] = [];
  const replaces = [
    ...text.matchAll(/^\s*replace\s+\S+(?:\s+\S+)?\s*=>\s*(\.{1,2}\/\S*)/gm),
    ...[...text.matchAll(/^\s*replace\s*\(([^)]*)\)/gms)].flatMap((b) => [
      ...b[1]!.matchAll(/=>\s*(\.{1,2}\/\S*)/g),
    ]),
  ];
  for (const m of replaces) {
    refs.push({
      by: "path",
      value: m[1]!,
      edge: "go",
      detail: `go.mod replace => ${m[1]}`,
    });
  }
  return { kind: "go.mod", file, ...(name ? { name } : {}), language: "go", refs };
}
