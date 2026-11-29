import { useMemo, useState } from "react";
import { useAsync } from "../hooks.ts";
import { explain } from "../lib/api.ts";
import type { Api, PlanResult, ProjectSummary } from "../lib/api.ts";
import { DependencyGraph, InclusionList, Load, SizeBar } from "./parts.tsx";

export function Repositories({ api }: { api: Api }) {
  const repos = useAsync(() => api.repositories(), "repos");
  const [repoId, setRepoId] = useState("");
  return (
    <>
      <h1>Start a workspace</h1>
      <Load state={repos}>
        {(list) =>
          list.length === 0 ? (
            <p className="muted">
              You don't have access to any repository yet. Ask an admin for a grant.
            </p>
          ) : (
            <>
              <label className="inline">
                Repository
                <select
                  value={repoId || list[0]!.id}
                  onChange={(e) => setRepoId(e.target.value)}
                >
                  {list.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.provider})
                    </option>
                  ))}
                </select>
              </label>
              <Picker
                key={repoId || list[0]!.id}
                api={api}
                repoId={repoId || list[0]!.id}
              />
            </>
          )
        }
      </Load>
    </>
  );
}

function Picker({ api, repoId }: { api: Api; repoId: string }) {
  const listing = useAsync(() => api.projects(repoId), `projects:${repoId}`);
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  return (
    <Load state={listing}>
      {(l) => (
        <div className="split">
          <section>
            <h2>1. Choose what you work on</h2>
            <p className="muted">
              Pick one or more. Everything they depend on is added for you.
            </p>
            <input
              type="search"
              placeholder="Filter projects…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter projects"
            />
            <ProjectTable
              projects={l.projects}
              filter={filter}
              picked={picked}
              onToggle={(n) =>
                setPicked((p) => (p.includes(n) ? p.filter((x) => x !== n) : [...p, n]))
              }
            />
            {l.cycles.length > 0 && (
              <p className="notice info">
                Circular dependencies exist:{" "}
                {l.cycles.map((c) => c.join(" ↔ ")).join("; ")}
              </p>
            )}
          </section>
          <section aria-live="polite">
            <h2>2. Review what will be downloaded</h2>
            {picked.length === 0 ? (
              <p className="muted">
                Select a project to see its dependencies and download size.
              </p>
            ) : (
              <PlanPanel api={api} repoId={repoId} picked={picked} />
            )}
          </section>
        </div>
      )}
    </Load>
  );
}

function ProjectTable({
  projects,
  filter,
  picked,
  onToggle,
}: {
  projects: ProjectSummary[];
  filter: string;
  picked: string[];
  onToggle: (n: string) => void;
}) {
  const shown = useMemo(
    () =>
      projects.filter((p) =>
        `${p.name} ${p.path} ${p.language} ${p.kind}`
          .toLowerCase()
          .includes(filter.toLowerCase()),
      ),
    [projects, filter],
  );
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">
            <span className="sr">Select</span>
          </th>
          <th scope="col">Project</th>
          <th scope="col">Kind</th>
          <th scope="col">Language</th>
          <th scope="col">Depends on</th>
        </tr>
      </thead>
      <tbody>
        {shown.map((p) => (
          <tr key={p.name} className={picked.includes(p.name) ? "picked" : ""}>
            <td>
              <input
                type="checkbox"
                checked={picked.includes(p.name)}
                onChange={() => onToggle(p.name)}
                aria-label={`Select ${p.name}`}
              />
            </td>
            <td>
              <strong>{p.name}</strong>
              <br />
              <code className="muted">{p.path}</code>
            </td>
            <td>{p.kind}</td>
            <td>{p.language}</td>
            <td>
              {p.dependsOn.length === 0 ? (
                <span className="muted">none</span>
              ) : (
                p.dependsOn.join(", ")
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PlanPanel({
  api,
  repoId,
  picked,
}: {
  api: Api;
  repoId: string;
  picked: string[];
}) {
  const plan = useAsync(
    () => api.plan(repoId, picked),
    `plan:${repoId}:${picked.join(",")}`,
  );
  return (
    <Load state={plan}>
      {(p) => <PlanView api={api} repoId={repoId} picked={picked} plan={p} />}
    </Load>
  );
}

function PlanView({
  api,
  repoId,
  picked,
  plan,
}: {
  api: Api;
  repoId: string;
  picked: string[];
  plan: PlanResult;
}) {
  const [name, setName] = useState(
    () =>
      `${picked[0]!
        .replace(/[^a-z0-9]+/gi, "-")
        .toLowerCase()
        .replace(/^-|-$/g, "")}-work`,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = /^[a-z0-9][a-z0-9-]{1,40}$/.test(name);

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const ws = await api.createWorkspace({
        repositoryId: repoId,
        name,
        select: picked,
        extraPaths: [],
      });
      window.location.hash = `#/workspace/${encodeURIComponent(ws.id)}`;
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SizeBar
        part={plan.estimate.bytes}
        whole={plan.repository.bytes}
        label={`of the repository (${plan.estimate.files} of ${plan.repository.files} files)`}
      />
      {plan.plan.warnings.map((w) => (
        <p key={w} className="notice info">
          {w}
        </p>
      ))}
      <DependencyGraph inclusions={plan.plan.inclusions} />
      <details open>
        <summary>Why is each directory included?</summary>
        <InclusionList inclusions={plan.plan.inclusions} />
      </details>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void create();
        }}
        className="create"
      >
        <label>
          Workspace name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={!valid}
            aria-describedby="name-help"
          />
        </label>
        <p id="name-help" className="muted">
          Lowercase letters, digits and “-” (2 to 41 characters). Based on commit{" "}
          <code>{plan.baseSha.slice(0, 8)}</code> of <code>{plan.baseRef}</code>.
        </p>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" disabled={!valid || busy}>
          {busy ? "Creating…" : "Create workspace"}
        </button>
      </form>
    </>
  );
}
