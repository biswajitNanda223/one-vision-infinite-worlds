/** POSIX path helpers. Repo paths are always "/"-separated and relative, never absolute. */

export function normalizePath(p: string): string {
  const out: string[] = [];
  for (const part of p.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) throw new RangeError(`path escapes repository root: ${p}`);
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

export function joinPath(base: string, rel: string): string {
  return normalizePath(base === "" ? rel : `${base}/${rel}`);
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

export function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

/** True when `p` is `dir` or inside it. */
export function isWithin(p: string, dir: string): boolean {
  return dir === "" || p === dir || p.startsWith(`${dir}/`);
}

/** Collapse nested paths: ["a", "a/b", "c"] -> ["a", "c"]. Sorted, deduplicated. */
export function collapsePaths(paths: Iterable<string>): string[] {
  const sorted = [...new Set([...paths].map(normalizePath))]
    .filter((p) => p !== "")
    .sort();
  const out: string[] = [];
  for (const p of sorted) {
    if (!out.some((kept) => isWithin(p, kept))) out.push(p);
  }
  return out;
}
