import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { AppError } from "@ovw/common";

/** Resolve `rel` under `root`, rejecting anything that escapes it lexically. */
export function resolveInside(root: string, rel: string): string {
  if (isAbsolute(rel) || rel.includes("\0"))
    throw new AppError("INVALID", "invalid path");
  const full = resolve(root, rel);
  if (full !== resolve(root) && !full.startsWith(resolve(root) + sep))
    throw new AppError("INVALID", "path escapes its root");
  return full;
}

/**
 * Like `resolveInside`, but also follows symlinks: a developer can commit a symlink to /etc/passwd,
 * so the REAL path (of the file, or of its nearest existing parent for new files) must stay inside.
 */
export async function resolveInsideReal(root: string, rel: string): Promise<string> {
  const full = resolveInside(root, rel);
  const realRoot = await realpath(root);
  let probe = full;
  for (;;) {
    try {
      const real = await realpath(probe);
      const back = relative(realRoot, real);
      if (back.startsWith("..") || isAbsolute(back))
        throw new AppError("FORBIDDEN", "path resolves outside the workspace");
      return full;
    } catch (err) {
      if (err instanceof AppError) throw err;
      const parent = dirname(probe);
      if (parent === probe) throw new AppError("INVALID", "invalid path");
      probe = parent;
    }
  }
}
