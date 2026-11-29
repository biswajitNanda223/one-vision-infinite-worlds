import type { FileEntry } from "../ports.ts";
import type { FileState, TreeEntry, WorkspaceStats } from "../domain/types.ts";

const zero = (): Record<FileState, number> => ({
  local: 0,
  remote: 0,
  modified: 0,
  added: 0,
  deleted: 0,
});

function dominant(c: Record<FileState, number>): TreeEntry["state"] {
  const changed = c.modified + c.added + c.deleted;
  if (c.remote > 0 && c.local + changed > 0) return "mixed";
  if (c.remote > 0) return "remote";
  if (changed > 0) return "modified";
  return "local";
}

/** Immediate children of `dir`, each aggregated over everything beneath it. */
export function listDirectory(entries: FileEntry[], dir: string): TreeEntry[] {
  const prefix = dir === "" ? "" : `${dir}/`;
  const children = new Map<string, TreeEntry>();
  for (const e of entries) {
    if (!e.path.startsWith(prefix)) continue;
    const rest = e.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const isDir = slash >= 0;
    let c = children.get(name);
    if (!c) {
      c = {
        name,
        path: prefix + name,
        type: isDir ? "dir" : "file",
        state: e.state,
        bytes: 0,
        files: 0,
        counts: zero(),
      };
      children.set(name, c);
    }
    c.bytes += e.bytes;
    c.files += 1;
    c.counts[e.state] += 1;
  }
  for (const c of children.values()) if (c.type === "dir") c.state = dominant(c.counts);
  return [...children.values()].sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
  );
}

export function summarize(
  entries: FileEntry[],
): Omit<WorkspaceStats, "diskWorktreeBytes" | "diskGitBytes"> {
  const s = {
    repoFiles: 0,
    repoBytes: 0,
    localFiles: 0,
    localBytes: 0,
    remoteFiles: 0,
    remoteBytes: 0,
    modified: 0,
    added: 0,
    deleted: 0,
  };
  for (const e of entries) {
    if (e.state !== "added") {
      s.repoFiles++;
      s.repoBytes += e.bytes;
    }
    if (e.state === "remote") {
      s.remoteFiles++;
      s.remoteBytes += e.bytes;
    } else if (e.state === "local" || e.state === "modified") {
      s.localFiles++;
      s.localBytes += e.bytes;
    }
    if (e.state === "modified") s.modified++;
    if (e.state === "added") s.added++;
    if (e.state === "deleted") s.deleted++;
  }
  return s;
}
