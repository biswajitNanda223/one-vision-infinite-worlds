import type {
  AuditEvent,
  BuildRunRecord,
  ChangeRequestRecord,
  ChangeRequestStatus,
  FileState,
  Principal,
  PermissionRecord,
  RepositoryRecord,
  SnapshotRecord,
  WorkspaceRecord,
  WorkspaceStats,
} from "./domain/types.ts";

/** Credentials are resolved server-side, per command, and never stored in a workspace. */
export interface CredentialProvider {
  /** HTTP Basic credentials for git over HTTPS, or null for public/local repositories. */
  get(ref: string | null): Promise<{ username: string; token: string } | null>;
}

export interface TokenVerifier {
  verify(bearerToken: string): Promise<Principal>;
}

export interface FileEntry {
  path: string;
  state: FileState;
  bytes: number;
}

export interface DiffSummary {
  /** Changed paths versus the base commit, including uncommitted and untracked files. */
  changed: string[];
  /** `git diff --binary` as bytes, ready for `git apply`. */
  patch: Buffer;
  /** Tree object id of the current working state (a content hash of every file). */
  treeSha: string;
}

export interface MergeCheck {
  clean: boolean;
  conflicts: string[];
  /** Files changed upstream since the base that this workspace also changed. */
  overlapping: string[];
  upstreamSha: string;
}

export interface GitCredentials {
  username: string;
  token: string;
}

/**
 * Every git operation the platform needs. One implementation shells out to the real `git`
 * (`GitCli`); the interface exists so services are testable and so a future virtual-filesystem
 * backend can replace the sparse-checkout one without touching service code.
 */
export interface GitOperations {
  // --- repository mirror: a FULL bare clone, used for discovery and sizing ---
  // It must be full (not blobless): blob sizes are only available locally when the blob is, and
  // asking a partial clone for sizes silently downloads every blob (measured: 90 s for 5k files).
  syncMirror(
    mirrorDir: string,
    remoteUrl: string,
    creds: GitCredentials | null,
  ): Promise<void>;
  resolveSha(mirrorDir: string, ref: string): Promise<string>;
  listFiles(mirrorDir: string, sha: string): Promise<string[]>;
  readFile(mirrorDir: string, sha: string, path: string): Promise<string>;
  /** Size in bytes of every file at `sha` (path -> bytes). Mirror only: never call on a partial clone. */
  blobSizes(mirrorDir: string, sha: string): Promise<Map<string, number>>;
  /** Whole-repository totals at `sha`. */
  totalSize(mirrorDir: string, sha: string): Promise<{ files: number; bytes: number }>;
  /** Bytes of the files under `paths` at `sha`. */
  sizeOf(
    mirrorDir: string,
    sha: string,
    paths: string[],
  ): Promise<{ files: number; bytes: number }>;

  // --- workspace lifecycle ---
  createWorkspace(o: {
    dir: string;
    remoteUrl: string;
    baseSha: string;
    branch: string;
    paths: string[];
    identity: { name: string; email: string };
    creds: GitCredentials | null;
  }): Promise<void>;
  setSparsePaths(
    dir: string,
    paths: string[],
    creds: GitCredentials | null,
  ): Promise<void>;
  sparsePaths(dir: string): Promise<string[]>;
  /**
   * State of every tracked file. `sizes` come from the mirror: a workspace is a partial clone, so
   * it must NEVER ask git for blob sizes itself (that would download the blobs it exists to avoid).
   */
  fileStates(dir: string, sizes: ReadonlyMap<string, number>): Promise<FileEntry[]>;
  diff(dir: string, baseSha: string): Promise<DiffSummary>;
  applyPatch(dir: string, patch: Buffer): Promise<void>;
  /** Object id of `path` inside a tree returned by `diff()` (a content hash, for build caching). */
  pathHashAt(dir: string, treeSha: string, path: string): Promise<string>;
  mergeCheck(
    dir: string,
    baseSha: string,
    targetBranch: string,
    creds: GitCredentials | null,
  ): Promise<MergeCheck>;
  commitAll(dir: string, message: string): Promise<string>;
  push(dir: string, branch: string, creds: GitCredentials | null): Promise<void>;
  headSha(dir: string): Promise<string>;
  diskUsage(dir: string): Promise<{ worktreeBytes: number; gitBytes: number }>;
  remove(dir: string): Promise<void>;
}

export interface ReviewProvider {
  create(o: {
    repo: RepositoryRecord;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description: string;
    creds: GitCredentials | null;
  }): Promise<{ externalId: string; url: string }>;
  status(o: {
    repo: RepositoryRecord;
    externalId: string;
    creds: GitCredentials | null;
  }): Promise<ChangeRequestStatus>;
}

export interface Store {
  repositories: {
    insert(r: RepositoryRecord): Promise<void>;
    update(r: RepositoryRecord): Promise<void>;
    get(id: string): Promise<RepositoryRecord | undefined>;
    list(): Promise<RepositoryRecord[]>;
  };
  workspaces: {
    insert(w: WorkspaceRecord): Promise<void>;
    update(w: WorkspaceRecord): Promise<void>;
    get(id: string): Promise<WorkspaceRecord | undefined>;
    listByOwner(ownerId: string): Promise<WorkspaceRecord[]>;
    /** Active (creating/ready) workspaces of a repository, for cross-workspace conflict detection. */
    listActiveByRepository(repositoryId: string): Promise<WorkspaceRecord[]>;
    listExpiredBefore(at: number): Promise<WorkspaceRecord[]>;
  };
  snapshots: {
    insert(s: SnapshotRecord): Promise<void>;
    get(id: string): Promise<SnapshotRecord | undefined>;
    listByWorkspace(workspaceId: string): Promise<SnapshotRecord[]>;
    listByOwner(ownerId: string): Promise<SnapshotRecord[]>;
  };
  changeRequests: {
    insert(c: ChangeRequestRecord): Promise<void>;
    update(c: ChangeRequestRecord): Promise<void>;
    listByWorkspace(workspaceId: string): Promise<ChangeRequestRecord[]>;
  };
  builds: {
    insert(b: BuildRunRecord): Promise<void>;
    update(b: BuildRunRecord): Promise<void>;
    get(id: string): Promise<BuildRunRecord | undefined>;
    listByWorkspace(workspaceId: string): Promise<BuildRunRecord[]>;
  };
  permissions: {
    insert(p: PermissionRecord): Promise<void>;
    delete(id: string): Promise<void>;
    list(): Promise<PermissionRecord[]>;
  };
  audit: {
    append(e: AuditEvent): Promise<void>;
    query(f: {
      repositoryId?: string;
      actor?: string;
      resourceId?: string;
      limit: number;
    }): Promise<AuditEvent[]>;
  };
}

export interface BuildCache {
  get(key: string): Promise<{ log: string; durationMs: number } | undefined>;
  put(key: string, value: { log: string; durationMs: number }): Promise<void>;
}

export interface CommandRunner {
  run(o: {
    cwd: string;
    command: string;
    env: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ exitCode: number; output: string; durationMs: number }>;
}

export type { WorkspaceStats };
