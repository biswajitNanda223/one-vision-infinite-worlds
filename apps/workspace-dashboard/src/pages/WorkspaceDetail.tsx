import { useEffect, useState } from "react";
import { useAsync, useNow } from "../hooks.ts";
import { explain } from "../lib/api.ts";
import type { Api, Workspace } from "../lib/api.ts";
import { formatRelative } from "../lib/format.ts";
import { Load } from "./parts.tsx";
import { Changes, Files, Overview } from "./tabs.tsx";
import { Audit, Builds, Requests } from "./tabs-ops.tsx";
import { StatusBadge } from "./Workspaces.tsx";

type Tab = "overview" | "files" | "changes" | "builds" | "requests" | "audit";
const TABS: [Tab, string][] = [
  ["overview", "Overview"],
  ["files", "Files"],
  ["changes", "Changes"],
  ["builds", "Build & test"],
  ["requests", "Change requests"],
  ["audit", "Audit"],
];

export function WorkspaceDetail({ api, id }: { api: Api; id: string }) {
  const ws = useAsync(() => api.workspace(id), `ws:${id}`);
  const [tab, setTab] = useState<Tab>("overview");
  const reload = ws.reload;
  const creating = ws.data?.status === "creating";
  useEffect(() => {
    if (!creating) return;
    const t = setInterval(reload, 1200);
    return () => clearInterval(t);
  }, [creating, reload]);
  return (
    <Load state={ws}>
      {(w) => (
        <>
          <Header api={api} w={w} />
          {w.status === "creating" && (
            <output className="notice info">
              Creating your workspace: downloading only the selected directories…
            </output>
          )}
          {w.status === "failed" && (
            <p className="notice error" role="alert">
              Creation failed: {w.error}
            </p>
          )}
          {w.status === "ready" && (
            <>
              <div role="tablist" aria-label="Workspace sections" className="tabs">
                {TABS.map(([t, label]) => (
                  <button
                    key={t}
                    role="tab"
                    aria-selected={tab === t}
                    className={tab === t ? "on" : ""}
                    onClick={() => setTab(t)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div role="tabpanel">
                {tab === "overview" && <Overview api={api} w={w} />}
                {tab === "files" && <Files api={api} w={w} onChanged={reload} />}
                {tab === "changes" && <Changes api={api} w={w} />}
                {tab === "builds" && <Builds api={api} w={w} />}
                {tab === "requests" && <Requests api={api} w={w} />}
                {tab === "audit" && <Audit api={api} w={w} />}
              </div>
            </>
          )}
        </>
      )}
    </Load>
  );
}

function Header({ api, w }: { api: Api; w: Workspace }) {
  const now = useNow(30_000);
  const [msg, setMsg] = useState<string | null>(null);
  async function remove(): Promise<void> {
    if (
      !window.confirm(
        `Delete workspace "${w.name}"? Unsaved changes are snapshotted first, so you can restore them.`,
      )
    )
      return;
    try {
      await api.remove(w.id);
      window.location.hash = "#/workspaces";
    } catch (err) {
      setMsg(explain(err));
    }
  }
  return (
    <>
      <p>
        <a href="#/workspaces">← My workspaces</a>
      </p>
      <h1>
        {w.name} <StatusBadge status={w.status} />
      </h1>
      <p className="muted">
        Branch <code>{w.branch}</code> · based on <code>{w.baseSha.slice(0, 8)}</code> (
        {w.baseRef}) · expires {formatRelative(w.expiresAt, now)}
      </p>
      {msg && (
        <p className="notice error" role="alert">
          {msg}
        </p>
      )}
      {w.status !== "creating" && <button onClick={remove}>Delete workspace</button>}
    </>
  );
}
