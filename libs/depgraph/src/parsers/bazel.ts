import { joinPath } from "../paths.ts";
import type { ParsedManifest, Ref } from "../types.ts";

/**
 * Minimal `BUILD.bazel` reader. Bazel's real graph needs `bazel query`; this extracts the part
 * that matters for SOURCE SELECTION: the Bazel package's directory and the packages named in
 * `deps` labels. `//shared/database:lib` -> package dir "shared/database". Local labels
 * (`:lib`) point inside the same package and add no edge. Not a Starlark interpreter: macros
 * that compute deps are invisible, which is why production use should call `bazel query`
 * (see docs/workspace-platform/06-build-and-test.md).
 */
export function parseBuildBazel(
  text: string,
  file: string,
  packageDir: string,
): ParsedManifest {
  const refs: Ref[] = [];
  const stripped = text.replace(/#.*$/gm, ""); // comments
  for (const block of stripped.matchAll(/deps\s*=\s*\[([^\]]*)\]/g)) {
    for (const label of block[1]!.matchAll(/["']([^"']+)["']/g)) {
      const l = label[1]!;
      if (!l.startsWith("//")) continue; // ":local", "@external//..." are not repo packages
      const pkg = l.slice(2).split(":")[0] ?? "";
      if (pkg === "" || pkg === packageDir) continue;
      refs.push({
        by: "root-path",
        value: joinPath("", pkg),
        edge: "bazel",
        detail: `BUILD.bazel deps: ${l}`,
      });
    }
  }
  return { kind: "BUILD.bazel", file, language: "bazel", refs };
}
