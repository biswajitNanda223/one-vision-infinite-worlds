import { useEffect, useState } from "react";
import { useAsync } from "../hooks.ts";
import { explain } from "../lib/api.ts";
import type { Api, Build, Workspace } from "../lib/api.ts";
import { Load } from "./parts.tsx";

export function Builds({ api, w }: { api: Api; w: Workspace }) {
  const builds = useAsync(() => api.builds(w.id), `builds:${w.id}`);
  const [task, setTask] = useState("test");
  const [scope, setScope] = useState<"affected" | "selected">("affected");
  const [error, setError] = useState<string | null>(null);
  const running =
    builds.data?.some((b) => b.status === "queued" || b.status === "running") ?? false;
  const reload = builds.reload;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(reload, 1000);
    return () => clearInterval(t);
  }, [running, reload]);
  async function start(): Promise<void> {
    setError(null);
    try {
      await api.startBuild(w.id, [task], scope);
      reload();
    } catch (err) {
      setError(explain(err));
    }
  }
  return (
    <>
      <div className="toolbar">
        <label>
          Task <input value={task} onChange={(e) => setTask(e.target.value)} />
        </label>
        <label>
          Scope{" "}
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as "affected" | "selected")}
          >
            <option value="affected">Only what my changes affect</option>
            <option value="selected">Everything in this workspace</option>
          </select>
        </label>
        <button className="primary" onClick={() => void start()} disabled={running}>
          {running ? "Running…" : "Run"}
        </button>
      </div>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <Load state={builds}>
        {(list) =>
          list.length === 0 ? (
            <p className="muted">No builds yet.</p>
          ) : (
            <>
              {list.map((b) => (
                <BuildCard key={b.id} b={b} />
              ))}
            </>
          )
        }
      </Load>
    </>
  );
}

function BuildCard({ b }: { b: Build }) {
  return (
    <article className="card">
      <h3>
        <span className={`status ${b.status}`}>{b.status}</span> {b.tasks.join(", ")} ·{" "}
        {b.scope}
      </h3>
      {b.impacted.length > 0 && (
        <p className="muted">Impacted by your change: {b.impacted.join(", ")}</p>
      )}
      <table>
        <thead>
          <tr>
            <th scope="col">Project</th>
            <th scope="col">Task</th>
            <th scope="col">Result</th>
            <th scope="col">Time</th>
          </tr>
        </thead>
        <tbody>
          {b.results.map((r, i) => (
            <tr key={`${r.project}:${r.task}:${i}`}>
              <td>{r.project}</td>
              <td>{r.task}</td>
              <td>
                <span className={`status ${r.outcome}`}>{r.outcome}</span>
                {r.cached && <span className="key cached"> cached</span>}
                {r.note && <p className="muted">{r.note}</p>}
                {r.log && r.outcome === "failed" && <pre>{r.log.slice(-1500)}</pre>}
              </td>
              <td>{r.durationMs} ms</td>
            </tr>
          ))}
        </tbody>
      </table>
    </article>
  );
}

export function Requests({ api, w }: { api: Api; w: Workspace }) {
  const list = useAsync(() => api.changeRequests(w.id, true), `crs:${w.id}`);
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.submit(w.id, title, desc);
      setTitle("");
      setDesc("");
      list.reload();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>Submit your changes for review</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="create"
      >
        <label>
          Title
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="feat(prediction-api): …"
          />
        </label>
        <label>
          Description
          <textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={3} />
        </label>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        <button
          className="primary"
          type="submit"
          disabled={title.trim().length < 3 || busy}
        >
          {busy ? "Submitting…" : "Create change request"}
        </button>
      </form>
      <h2>Your change requests</h2>
      <Load state={list}>
        {(crs) =>
          crs.length === 0 ? (
            <p className="muted">None yet.</p>
          ) : (
            <ul className="crs">
              {crs.map((c) => (
                <li key={c.id}>
                  <span className={`status ${c.status}`}>{c.status}</span>{" "}
                  <a href={c.url} target="_blank" rel="noreferrer">
                    {c.title}
                  </a>{" "}
                  <span className="muted">
                    {c.sourceBranch} → {c.targetBranch}
                  </span>
                </li>
              ))}
            </ul>
          )
        }
      </Load>
    </>
  );
}

export function Audit({ api, w }: { api: Api; w: Workspace }) {
  const events = useAsync(() => api.audit(w.id), `audit:${w.id}`);
  return (
    <Load state={events}>
      {(list) => (
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Action</th>
              <th scope="col">Outcome</th>
              <th scope="col">By</th>
            </tr>
          </thead>
          <tbody>
            {list.map((e) => (
              <tr key={e.id}>
                <td>{new Date(e.at).toLocaleString()}</td>
                <td>{e.action}</td>
                <td>
                  <span className={`status ${e.outcome}`}>{e.outcome}</span>
                </td>
                <td>{e.actor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Load>
  );
}
