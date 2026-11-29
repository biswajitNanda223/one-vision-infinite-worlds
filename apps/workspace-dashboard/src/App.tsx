import { useMemo, useState } from "react";
import { useAsync, useHashRoute } from "./hooks.ts";
import { createApi, explain } from "./lib/api.ts";
import type { Api } from "./lib/api.ts";
import { Repositories } from "./pages/Repositories.tsx";
import { WorkspaceDetail } from "./pages/WorkspaceDetail.tsx";
import { Workspaces } from "./pages/Workspaces.tsx";

const TOKEN_KEY = "workspaces.token";

const PRESETS = [
  {
    label: "Alice (developer, ml-team)",
    token: "dev:alice:alice@co.test:developer:ml-team",
  },
  { label: "Bob (developer, web-team)", token: "dev:bob:bob@co.test:developer:web-team" },
  { label: "Admin", token: "dev:admin:admin@co.test:admin,developer:" },
];

function readToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function App() {
  const [token, setTokenState] = useState(readToken);
  const setToken = (t: string): void => {
    setTokenState(t);
    try {
      if (t) window.sessionStorage.setItem(TOKEN_KEY, t);
      else window.sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      /* session storage unavailable: token lives in memory only */
    }
  };
  const api = useMemo(() => createApi((u, i) => fetch(u, i), token), [token]);
  if (!token) return <Login onToken={setToken} />;
  return <Shell api={api} onSignOut={() => setToken("")} />;
}

function Login({ onToken }: { onToken: (t: string) => void }) {
  const [custom, setCustom] = useState("");
  return (
    <main className="login">
      <h1>Developer workspaces</h1>
      <p className="muted">Work on one service without cloning the whole monorepo.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (custom.trim()) onToken(custom.trim());
        }}
      >
        <label>
          Access token (OIDC)
          <input
            type="password"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            autoComplete="off"
          />
        </label>
        <button className="primary" type="submit" disabled={!custom.trim()}>
          Sign in
        </button>
      </form>
      <details>
        <summary>Development sign-in</summary>
        <p className="muted">
          Only works against a server running without OIDC. These tokens are forgeable and
          are refused in production.
        </p>
        <ul className="presets">
          {PRESETS.map((p) => (
            <li key={p.label}>
              <button onClick={() => onToken(p.token)}>{p.label}</button>
            </li>
          ))}
        </ul>
      </details>
    </main>
  );
}

function Shell({ api, onSignOut }: { api: Api; onSignOut: () => void }) {
  const me = useAsync(() => api.me(), "me");
  const hash = useHashRoute();
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const view =
    parts[0] === "workspace" && parts[1]
      ? "workspace"
      : parts[0] === "workspaces"
        ? "workspaces"
        : "repositories";

  if (me.error !== undefined) {
    return (
      <main className="login">
        <p className="notice error" role="alert">
          {explain(me.error)}
        </p>
        <button onClick={onSignOut}>Sign in again</button>
      </main>
    );
  }
  return (
    <>
      <header className="top">
        <strong className="brand">▤ Workspaces</strong>
        <nav aria-label="Main">
          <a href="#/" aria-current={view === "repositories" ? "page" : undefined}>
            Repositories
          </a>
          <a
            href="#/workspaces"
            aria-current={view !== "repositories" ? "page" : undefined}
          >
            My workspaces
          </a>
        </nav>
        <span className="who">
          {me.data ? `${me.data.name} · ${me.data.roles.join(", ")}` : "…"}{" "}
          <button className="link" onClick={onSignOut}>
            sign out
          </button>
        </span>
      </header>
      <main className="page">
        {view === "workspace" ? (
          <WorkspaceDetail api={api} id={decodeURIComponent(parts[1]!)} />
        ) : view === "workspaces" ? (
          <Workspaces api={api} />
        ) : (
          <Repositories api={api} />
        )}
      </main>
    </>
  );
}
