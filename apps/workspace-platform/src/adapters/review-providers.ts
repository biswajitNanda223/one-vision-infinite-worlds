import { AppError, newId } from "@ovw/common";
import type { ChangeRequestStatus, RepositoryRecord } from "../domain/types.ts";
import type { GitCredentials, ReviewProvider } from "../ports.ts";

type Fetch = typeof fetch;

async function call(
  fetchFn: Fetch,
  url: string,
  init: RequestInit,
  what: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new AppError(
      "UNAVAILABLE",
      `${what}: could not reach the code host (${(err as Error).name})`,
    );
  }
  if (!res.ok) {
    // Never include the request headers (they carry the token); the status and a short body are enough.
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new AppError(
      res.status === 401 || res.status === 403 ? "FORBIDDEN" : "UNAVAILABLE",
      `${what}: code host answered ${res.status} ${body}`,
    );
  }
  return res.json();
}

const originOf = (repo: RepositoryRecord): string => new URL(repo.remoteUrl).origin;

/** GitLab merge requests (`/api/v4`). `apiBase` overrides the host for tests / proxies. */
export class GitLabReviewProvider implements ReviewProvider {
  private readonly fetchFn: Fetch;
  private readonly apiBase: string | undefined;

  constructor(opts: { fetch?: Fetch; apiBase?: string } = {}) {
    this.fetchFn = opts.fetch ?? fetch;
    this.apiBase = opts.apiBase;
  }

  private headers(creds: GitCredentials | null): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(creds ? { "PRIVATE-TOKEN": creds.token } : {}),
    };
  }

  private base(repo: RepositoryRecord): string {
    return `${this.apiBase ?? `${originOf(repo)}/api/v4`}/projects/${encodeURIComponent(repo.projectRef)}/merge_requests`;
  }

  async create(
    o: Parameters<ReviewProvider["create"]>[0],
  ): Promise<{ externalId: string; url: string }> {
    const body = (await call(
      this.fetchFn,
      this.base(o.repo),
      {
        method: "POST",
        headers: this.headers(o.creds),
        body: JSON.stringify({
          source_branch: o.sourceBranch,
          target_branch: o.targetBranch,
          title: o.title,
          description: o.description,
          remove_source_branch: true,
        }),
      },
      "create merge request",
    )) as { iid: number; web_url: string };
    return { externalId: String(body.iid), url: body.web_url };
  }

  async status(o: {
    repo: RepositoryRecord;
    externalId: string;
    creds: GitCredentials | null;
  }): Promise<ChangeRequestStatus> {
    const body = (await call(
      this.fetchFn,
      `${this.base(o.repo)}/${encodeURIComponent(o.externalId)}`,
      { headers: this.headers(o.creds) },
      "read merge request",
    )) as { state: string };
    return body.state === "merged"
      ? "merged"
      : body.state === "closed"
        ? "closed"
        : "open";
  }
}

/** GitHub pull requests. `apiBase` defaults to api.github.com (or `<host>/api/v3` for Enterprise). */
export class GitHubReviewProvider implements ReviewProvider {
  private readonly fetchFn: Fetch;
  private readonly apiBase: string | undefined;

  constructor(opts: { fetch?: Fetch; apiBase?: string } = {}) {
    this.fetchFn = opts.fetch ?? fetch;
    this.apiBase = opts.apiBase;
  }

  private headers(creds: GitCredentials | null): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/vnd.github+json",
      ...(creds ? { authorization: `Bearer ${creds.token}` } : {}),
    };
  }

  private base(repo: RepositoryRecord): string {
    const host = originOf(repo);
    const api =
      this.apiBase ??
      (host === "https://github.com" ? "https://api.github.com" : `${host}/api/v3`);
    return `${api}/repos/${repo.projectRef}/pulls`;
  }

  async create(
    o: Parameters<ReviewProvider["create"]>[0],
  ): Promise<{ externalId: string; url: string }> {
    const body = (await call(
      this.fetchFn,
      this.base(o.repo),
      {
        method: "POST",
        headers: this.headers(o.creds),
        body: JSON.stringify({
          title: o.title,
          head: o.sourceBranch,
          base: o.targetBranch,
          body: o.description,
        }),
      },
      "create pull request",
    )) as { number: number; html_url: string };
    return { externalId: String(body.number), url: body.html_url };
  }

  async status(o: {
    repo: RepositoryRecord;
    externalId: string;
    creds: GitCredentials | null;
  }): Promise<ChangeRequestStatus> {
    const body = (await call(
      this.fetchFn,
      `${this.base(o.repo)}/${encodeURIComponent(o.externalId)}`,
      { headers: this.headers(o.creds) },
      "read pull request",
    )) as { state: string; merged?: boolean; merged_at?: string | null };
    if (body.merged || body.merged_at) return "merged";
    return body.state === "closed" ? "closed" : "open";
  }
}

/** For local/`file://` repositories (dev and tests): there is no code host, so reviews are simulated. */
export class LocalReviewProvider implements ReviewProvider {
  readonly requests = new Map<string, ChangeRequestStatus>();

  async create(): Promise<{ externalId: string; url: string }> {
    const id = newId("lcr");
    this.requests.set(id, "open");
    return { externalId: id, url: `local://change-request/${id}` };
  }

  async status(o: { externalId: string }): Promise<ChangeRequestStatus> {
    return this.requests.get(o.externalId) ?? "open";
  }
}

/** Dispatch by the repository's provider. */
export class RoutingReviewProvider implements ReviewProvider {
  private readonly by: Record<RepositoryRecord["provider"], ReviewProvider>;

  constructor(by: Record<RepositoryRecord["provider"], ReviewProvider>) {
    this.by = by;
  }

  create(
    o: Parameters<ReviewProvider["create"]>[0],
  ): ReturnType<ReviewProvider["create"]> {
    return this.by[o.repo.provider].create(o);
  }

  status(
    o: Parameters<ReviewProvider["status"]>[0],
  ): ReturnType<ReviewProvider["status"]> {
    return this.by[o.repo.provider].status(o);
  }
}
