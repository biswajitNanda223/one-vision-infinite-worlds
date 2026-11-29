import { useEffect } from "react";
import { useAsync, useNow } from "../hooks.ts";
import { formatRelative } from "../lib/format.ts";
import type { Api, Workspace } from "../lib/api.ts";
import { Load } from "./parts.tsx";

export function StatusBadge({ status }: { status: Workspace["status"] }) {
  const text = {
    creating: "Creating…",
    ready: "Ready",
    failed: "Failed",
    expired: "Expired",
    deleted: "Deleted",
  }[status];
  return <span className={`status ${status}`}>{text}</span>;
}

export function Workspaces({ api }: { api: Api }) {
  const list = useAsync(() => api.workspaces(), "workspaces");
  const now = useNow(30_000);
  const anyCreating = list.data?.some((w) => w.status === "creating") ?? false;
  const reload = list.reload;
  useEffect(() => {
    if (!anyCreating) return;
    const id = setInterval(reload, 1500);
    return () => clearInterval(id);
  }, [anyCreating, reload]);
  return (
    <>
      <h1>My workspaces</h1>
      <Load state={list}>
        {(ws) =>
          ws.length === 0 ? (
            <p className="muted">
              No workspaces yet. <a href="#/">Pick a service to start one.</a>
            </p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Projects</th>
                  <th scope="col">Base</th>
                  <th scope="col">Expires</th>
                </tr>
              </thead>
              <tbody>
                {ws.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <a href={`#/workspace/${encodeURIComponent(w.id)}`}>
                        <strong>{w.name}</strong>
                      </a>
                      <br />
                      <code className="muted">{w.branch}</code>
                    </td>
                    <td>
                      <StatusBadge status={w.status} />
                      {w.error && <p className="muted">{w.error}</p>}
                    </td>
                    <td>{w.selection.projects.join(", ")}</td>
                    <td>
                      <code>{w.baseSha.slice(0, 8)}</code>
                    </td>
                    <td>{formatRelative(w.expiresAt, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Load>
    </>
  );
}
