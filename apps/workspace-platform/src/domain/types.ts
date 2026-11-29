import type { ResolutionPlan } from "@ovw/depgraph";

export type Role = "admin" | "developer" | "viewer";

/** The authenticated caller. Built from verified OIDC claims, never from request bodies. */
export interface Principal {
  id: string; // stable subject (OIDC `sub`)
  email: string;
  name: string;
  roles: Role[];
  groups: string[];
}

export type Provider = "github" | "gitlab" | "local";

export interface RepositoryRecord {
  id: string;
  name: string;
  provider: Provider;
  /** Clone URL WITHOUT credentials. Credentials come from CredentialProvider at command time. */
  remoteUrl: string;
  defaultBranch: string;
  /** GitLab project id/path or GitHub "owner/repo", for the review API. */
  projectRef: string;
  /** Name of the secret holding the access token (never the token itself). */
  credentialRef: string | null;
  lastSyncedAt: number | null;
  lastSyncedSha: string | null;
  createdAt: number;
}

export type WorkspaceStatus = "creating" | "ready" | "failed" | "expired" | "deleted";

export interface WorkspaceSelection {
  projects: string[];
  extraPaths: string[];
}

export interface WorkspaceRecord {
  id: string;
  ownerId: string;
  repositoryId: string;
  name: string;
  status: WorkspaceStatus;
  /** The ref the developer asked for (branch/tag/sha) and the commit it resolved to. */
  baseRef: string;
  baseSha: string;
  /** The private branch changes are committed to. */
  branch: string;
  selection: WorkspaceSelection;
  plan: ResolutionPlan;
  /** Directory name under the storage root. Never an absolute path from user input. */
  dir: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  lastActiveAt: number;
  expiresAt: number;
}

export interface SnapshotRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  ownerId: string;
  baseSha: string;
  selection: WorkspaceSelection;
  /** Storage-relative path of the binary patch holding uncommitted + committed changes. */
  patchFile: string;
  changedPaths: string[];
  reason: "manual" | "expiry" | "delete";
  createdAt: number;
}

export type ChangeRequestStatus = "open" | "merged" | "closed";

export interface ChangeRequestRecord {
  id: string;
  workspaceId: string;
  repositoryId: string;
  externalId: string;
  url: string;
  title: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  status: ChangeRequestStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export type TaskOutcome = "passed" | "failed" | "skipped";

export interface TaskResult {
  project: string;
  task: string;
  outcome: TaskOutcome;
  /** Why it was skipped / how it was satisfied. */
  note: string | null;
  cached: boolean;
  durationMs: number;
  /** Tail of combined stdout/stderr, truncated. */
  log: string;
}

export type BuildStatus = "queued" | "running" | "passed" | "failed";

export interface BuildRunRecord {
  id: string;
  workspaceId: string;
  createdBy: string;
  tasks: string[];
  scope: "affected" | "selected";
  status: BuildStatus;
  /** Projects impacted by the change, whether or not they are in this workspace. */
  impacted: string[];
  results: TaskResult[];
  createdAt: number;
  finishedAt: number | null;
}

export type AuditOutcome = "success" | "denied" | "error";

export interface AuditEvent {
  id: string;
  at: number;
  actor: string;
  action: string;
  resourceType: string;
  resourceId: string;
  repositoryId: string | null;
  outcome: AuditOutcome;
  detail: Record<string, unknown>;
}

export type Access = "read" | "write" | "admin";

export interface PermissionRecord {
  id: string;
  subjectType: "user" | "group";
  subject: string;
  resourceType: "repository" | "project";
  /** repositoryId, or `${repositoryId}:${projectName}` for projects. */
  resource: string;
  access: Access;
}

/** Entry in a workspace file listing. */
export type FileState = "local" | "remote" | "modified" | "added" | "deleted";

export interface TreeEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  /** For files: its state. For directories: the dominant state ("mixed" if both local and remote). */
  state: FileState | "mixed";
  bytes: number;
  files: number;
  counts: Record<FileState, number>;
}

export interface WorkspaceStats {
  repoFiles: number;
  repoBytes: number;
  localFiles: number;
  localBytes: number;
  remoteFiles: number;
  remoteBytes: number;
  modified: number;
  added: number;
  deleted: number;
  /** Real bytes on disk (working tree, .git). */
  diskWorktreeBytes: number;
  diskGitBytes: number;
}
