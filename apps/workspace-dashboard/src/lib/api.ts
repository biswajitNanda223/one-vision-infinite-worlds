export type Reason = "selected" | "dependency" | "manual" | "always" | "declared-include";
export type FileState = "local" | "remote" | "modified" | "added" | "deleted";

export interface Repository {
  id: string;
  name: string;
  provider: string;
  defaultBranch: string;
  lastSyncedSha: string | null;
}
export interface ProjectSummary {
  name: string;
  path: string;
  language: string;
  kind: string;
  dependsOn: string[];
  dependents: string[];
  tasks: string[];
}
export interface ProjectListing {
  baseSha: string;
  baseRef: string;
  projects: ProjectSummary[];
  cycles: string[][];
  warnings: string[];
}
export interface Inclusion {
  path: string;
  project: string | null;
  reason: Reason;
  via: string[];
  explanation: string;
}
export interface PlanResult {
  baseRef: string;
  baseSha: string;
  plan: {
    roots: string[];
    inclusions: Inclusion[];
    paths: string[];
    cycles: string[][];
    warnings: string[];
  };
  estimate: { files: number; bytes: number };
  repository: { files: number; bytes: number };
}
export interface Workspace {
  id: string;
  name: string;
  repositoryId: string;
  status: "creating" | "ready" | "failed" | "expired" | "deleted";
  baseRef: string;
  baseSha: string;
  branch: string;
  error: string | null;
  createdAt: number;
  expiresAt: number;
  selection: { projects: string[]; extraPaths: string[] };
  plan: PlanResult["plan"];
}
export interface Stats {
  repoFiles: number;
  repoBytes: number;
  localFiles: number;
  localBytes: number;
  remoteFiles: number;
  remoteBytes: number;
  modified: number;
  added: number;
  deleted: number;
  diskWorktreeBytes: number;
  diskGitBytes: number;
}
export interface TreeEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  state: FileState | "mixed";
  bytes: number;
  files: number;
}
export interface TaskResult {
  project: string;
  task: string;
  outcome: "passed" | "failed" | "skipped";
  note: string | null;
  cached: boolean;
  durationMs: number;
  log: string;
}
export interface Build {
  id: string;
  status: "queued" | "running" | "passed" | "failed";
  impacted: string[];
  results: TaskResult[];
  tasks: string[];
  scope: string;
}
export interface ChangeRequest {
  id: string;
  url: string;
  title: string;
  status: "open" | "merged" | "closed";
  sourceBranch: string;
  targetBranch: string;
}
export interface Overlap {
  changed: string[];
  overlaps: { workspaceId: string; owner: string; name: string; files: string[] }[];
}
export interface Conflicts {
  clean: boolean;
  conflicts: string[];
  overlapping: string[];
  targetBranch: string;
}
export interface AuditEvent {
  id: string;
  at: number;
  actor: string;
  action: string;
  outcome: string;
  detail: Record<string, unknown>;
}
export interface Me {
  id: string;
  email: string;
  name: string;
  roles: string[];
  groups: string[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The ONLY secret this app holds is the user's own OIDC token, sent only to its own origin. */
export function createApi(fetchFn: FetchLike, token: string, base = "/v1") {
  async function call<T>(
    path: string,
    o: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const res = await fetchFn(`${base}${path}`, {
      method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
      headers: {
        authorization: `Bearer ${token}`,
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ApiError(
        res.status,
        "BAD_RESPONSE",
        "The server sent an unreadable response.",
      );
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string } } | undefined)
        ?.error;
      throw new ApiError(
        res.status,
        e?.code ?? "UNKNOWN",
        e?.message ?? `Request failed (${res.status})`,
      );
    }
    return json as T;
  }
  const q = encodeURIComponent;
  return {
    me: () => call<Me>("/me"),
    repositories: () => call<Repository[]>("/repositories"),
    projects: (repo: string) => call<ProjectListing>(`/repositories/${q(repo)}/projects`),
    plan: (repo: string, select: string[], extraPaths: string[] = []) =>
      call<PlanResult>(`/repositories/${q(repo)}/plan`, { body: { select, extraPaths } }),
    createWorkspace: (b: {
      repositoryId: string;
      name: string;
      select: string[];
      extraPaths: string[];
    }) => call<Workspace>("/workspaces", { body: b }),
    workspaces: () => call<Workspace[]>("/workspaces"),
    workspace: (id: string) => call<Workspace>(`/workspaces/${q(id)}`),
    stats: (id: string) => call<Stats>(`/workspaces/${q(id)}/stats`),
    tree: (id: string, path: string) =>
      call<TreeEntry[]>(`/workspaces/${q(id)}/tree?path=${q(path)}`),
    expand: (id: string, select: string[], extraPaths: string[]) =>
      call<Workspace>(`/workspaces/${q(id)}/expand`, { body: { select, extraPaths } }),
    content: (id: string, path: string) =>
      call<{ path: string; content: string }>(
        `/workspaces/${q(id)}/content?path=${q(path)}`,
      ),
    save: (id: string, path: string, content: string) =>
      call<{ bytes: number }>(`/workspaces/${q(id)}/content`, {
        method: "PUT",
        body: { path, content },
      }),
    changes: (id: string) => call<Overlap>(`/workspaces/${q(id)}/changes`),
    conflicts: (id: string) =>
      call<Conflicts>(`/workspaces/${q(id)}/conflicts`, { body: {} }),
    startBuild: (id: string, tasks: string[], scope: "affected" | "selected") =>
      call<Build>(`/workspaces/${q(id)}/builds`, { body: { tasks, scope } }),
    builds: (id: string) => call<Build[]>(`/workspaces/${q(id)}/builds`),
    changeRequests: (id: string, refresh = false) =>
      call<ChangeRequest[]>(
        `/workspaces/${q(id)}/change-requests${refresh ? "?refresh=1" : ""}`,
      ),
    submit: (id: string, title: string, description: string) =>
      call<ChangeRequest>(`/workspaces/${q(id)}/change-requests`, {
        body: { title, description },
      }),
    snapshot: (id: string) =>
      call<unknown>(`/workspaces/${q(id)}/snapshots`, { body: {} }),
    remove: (id: string) =>
      call<{ snapshotId: string | null }>(`/workspaces/${q(id)}`, { method: "DELETE" }),
    audit: (id: string) => call<AuditEvent[]>(`/workspaces/${q(id)}/audit`),
  };
}

export type Api = ReturnType<typeof createApi>;

export function explain(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401)
      return "Your session is invalid or expired. Please sign in again.";
    if (err.status === 403) return `Not allowed: ${err.message}`;
    if (err.status === 404) return "Not found (or you don't have access).";
    if (err.status === 503) return `Unavailable: ${err.message}`;
    if (err.status >= 500) return "The platform had an internal error. Please try again.";
    return err.message;
  }
  return "Can't reach the platform. Check your connection.";
}
