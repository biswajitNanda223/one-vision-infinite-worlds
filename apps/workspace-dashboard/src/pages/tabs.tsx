import { useState } from "react";
import { useAsync } from "../hooks.ts";
import { explain } from "../lib/api.ts";
import type { Api, Workspace } from "../lib/api.ts";
import { formatBytes, formatPercent } from "../lib/format.ts";
import { DependencyGraph, InclusionList, Load, SizeBar, StateBadge } from "./parts.tsx";

export function Overview({ api, w }: { api: Api; w: Workspace }) {
  const stats = useAsync(() => api.stats(w.id), `stats:${w.id}`);
  return (
    <>
      <Load state={stats}>
        {(s) => (
          <>
            <h2>What is on your machine, and what is not</h2>
            <SizeBar
              part={s.localBytes}
              whole={s.repoBytes}
              label={`of the repository is on disk (${s.localFiles} of ${s.repoFiles} files)`}
            />
            <dl className="facts">
              <dt>Remote only</dt>
              <dd>
                {s.remoteFiles} files · {formatBytes(s.remoteBytes)}{" "}
                <span className="muted">
                  ({formatPercent(s.remoteBytes, s.repoBytes)}): available on demand, not
                  downloaded
                </span>
              </dd>
              <dt>Actually used on disk</dt>
              <dd>
                {formatBytes(s.diskWorktreeBytes)} working tree +{" "}
                {formatBytes(s.diskGitBytes)} git metadata
              </dd>
              <dt>Your changes</dt>
              <dd>
                {s.modified} modified · {s.added} added · {s.deleted} deleted
              </dd>
            </dl>
          </>
        )}
      </Load>
      <h2>Why these directories are here</h2>
      {w.plan.warnings.map((x) => (
        <p key={x} className="notice info">
          {x}
        </p>
      ))}
      <DependencyGraph inclusions={w.plan.inclusions} />
      <InclusionList inclusions={w.plan.inclusions} />
    </>
  );
}

export function Files({
  api,
  w,
  onChanged,
}: {
  api: Api;
  w: Workspace;
  onChanged: () => void;
}) {
  const [path, setPath] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const tree = useAsync(
    () => api.tree(w.id, path),
    `tree:${w.id}:${path}:${w.plan.paths.join()}`,
  );
  const [note, setNote] = useState<string | null>(null);
  const crumbs = path === "" ? [] : path.split("/");

  async function addDir(p: string): Promise<void> {
    setNote(null);
    try {
      await api.expand(w.id, [], [p]);
      onChanged();
      tree.reload();
      setNote(`${p} was added to your workspace.`);
    } catch (err) {
      setNote(explain(err));
    }
  }

  if (open !== null)
    return (
      <Editor
        api={api}
        w={w}
        path={open}
        onClose={() => {
          setOpen(null);
          tree.reload();
        }}
      />
    );
  return (
    <>
      <nav aria-label="Path" className="crumbs">
        <button className="link" onClick={() => setPath("")}>
          {w.name}
        </button>
        {crumbs.map((c, i) => (
          <span key={c + i}>
            {" "}
            /{" "}
            <button
              className="link"
              onClick={() => setPath(crumbs.slice(0, i + 1).join("/"))}
            >
              {c}
            </button>
          </span>
        ))}
      </nav>
      {note && <output className="notice info">{note}</output>}
      <Load state={tree}>
        {(entries) => (
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">State</th>
                <th scope="col">Size</th>
                <th scope="col">
                  <span className="sr">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.path} className={`row-${e.state}`}>
                  <td>
                    {e.type === "dir" ? (
                      <button className="link" onClick={() => setPath(e.path)}>
                        📁 {e.name}/
                      </button>
                    ) : e.state === "remote" ? (
                      <span>📄 {e.name}</span>
                    ) : (
                      <button className="link" onClick={() => setOpen(e.path)}>
                        📄 {e.name}
                      </button>
                    )}
                    {e.type === "dir" && (
                      <span className="muted"> · {e.files} files</span>
                    )}
                  </td>
                  <td>
                    <StateBadge state={e.state} />
                  </td>
                  <td>{formatBytes(e.bytes)}</td>
                  <td>
                    {(e.state === "remote" || e.state === "mixed") &&
                      e.type === "dir" && (
                        <button onClick={() => void addDir(e.path)}>
                          Add to workspace
                        </button>
                      )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Load>
    </>
  );
}

export function Editor({
  api,
  w,
  path,
  onClose,
}: {
  api: Api;
  w: Workspace;
  path: string;
  onClose: () => void;
}) {
  const file = useAsync(() => api.content(w.id, path), `file:${w.id}:${path}`);
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  async function save(content: string): Promise<void> {
    try {
      const r = await api.save(w.id, path, content);
      setStatus(`Saved (${formatBytes(r.bytes)}).`);
    } catch (err) {
      setStatus(explain(err));
    }
  }
  return (
    <>
      <p>
        <button className="link" onClick={onClose}>
          ← Back to files
        </button>{" "}
        · <code>{path}</code>
      </p>
      <Load state={file}>
        {(f) => (
          <>
            <label className="sr" htmlFor="editor">
              Contents of {path}
            </label>
            <textarea
              id="editor"
              className="editor"
              value={draft ?? f.content}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
            />
            <button
              className="primary"
              disabled={draft === null}
              onClick={() => void save(draft ?? f.content)}
            >
              Save
            </button>
            {status && <output className="muted"> {status}</output>}
          </>
        )}
      </Load>
    </>
  );
}

export function Changes({ api, w }: { api: Api; w: Workspace }) {
  const changes = useAsync(() => api.changes(w.id), `changes:${w.id}`);
  const [check, setCheck] = useState<Awaited<ReturnType<Api["conflicts"]>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(): Promise<void> {
    setError(null);
    try {
      setCheck(await api.conflicts(w.id));
    } catch (err) {
      setError(explain(err));
    }
  }
  return (
    <Load state={changes}>
      {(c) => (
        <>
          <h2>Files you changed ({c.changed.length})</h2>
          {c.changed.length === 0 ? (
            <p className="muted">No changes yet. Edit a file in the Files tab.</p>
          ) : (
            <ul>
              {c.changed.map((f) => (
                <li key={f}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          )}
          {c.overlaps.length > 0 && (
            <div className="notice info">
              <strong>Heads up: other developers are editing the same files.</strong>
              <ul>
                {c.overlaps.map((o) => (
                  <li key={o.workspaceId}>
                    {o.owner} (“{o.name}”): {o.files.join(", ")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h2>Will it merge cleanly?</h2>
          <button onClick={() => void run()}>
            Check against {check?.targetBranch ?? "the default branch"}
          </button>
          {error && (
            <p className="notice error" role="alert">
              {error}
            </p>
          )}
          {check &&
            (check.clean ? (
              <output className="notice ok">
                No conflicts.
                {check.overlapping.length > 0 &&
                  ` ${check.overlapping.length} file(s) were also changed upstream but merge cleanly.`}
              </output>
            ) : (
              <p className="notice error" role="alert">
                Conflicts in: {check.conflicts.join(", ")}
              </p>
            ))}
        </>
      )}
    </Load>
  );
}
