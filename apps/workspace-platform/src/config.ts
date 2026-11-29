export interface PlatformConfig {
  /** Root of all platform state on this node: mirrors, workspaces, snapshots, build cache. */
  storageRoot: string;
  workspaceTtlMs: number;
  /** Hard cap on a workspace's total life, however active it is. */
  maxWorkspaceLifetimeMs: number;
  maxActiveWorkspacesPerUser: number;
  /** Reject plans whose estimated download exceeds this. */
  maxWorkspaceBytes: number;
  buildConcurrency: number;
  buildTimeoutMs: number;
  /**
   * Builds execute developer-controlled commands. Off by default: enable ONLY when the
   * CommandRunner is sandboxed (container/gVisor/Kubernetes Job) or the user base is trusted.
   */
  allowLocalExecution: boolean;
  /** A mirror older than this is re-synced before it is used to plan a workspace. */
  mirrorMaxAgeMs: number;
}

const DAY = 24 * 3600_000;

export const DEFAULT_CONFIG: Omit<PlatformConfig, "storageRoot"> = {
  workspaceTtlMs: 7 * DAY,
  maxWorkspaceLifetimeMs: 30 * DAY,
  maxActiveWorkspacesPerUser: 5,
  maxWorkspaceBytes: 2 * 1024 ** 3,
  buildConcurrency: 4,
  buildTimeoutMs: 10 * 60_000,
  allowLocalExecution: false,
  mirrorMaxAgeMs: 60_000,
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PlatformConfig {
  const storageRoot = env["STORAGE_ROOT"];
  if (!storageRoot) throw new Error("STORAGE_ROOT is required");
  const int = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0)
      throw new Error(`${name} must be a non-negative number, got "${raw}"`);
    return n;
  };
  return {
    storageRoot,
    workspaceTtlMs:
      int("WORKSPACE_TTL_HOURS", DEFAULT_CONFIG.workspaceTtlMs / 3600_000) * 3600_000,
    maxWorkspaceLifetimeMs:
      int("WORKSPACE_MAX_LIFETIME_DAYS", DEFAULT_CONFIG.maxWorkspaceLifetimeMs / DAY) *
      DAY,
    maxActiveWorkspacesPerUser: int(
      "MAX_WORKSPACES_PER_USER",
      DEFAULT_CONFIG.maxActiveWorkspacesPerUser,
    ),
    maxWorkspaceBytes:
      int("MAX_WORKSPACE_MB", DEFAULT_CONFIG.maxWorkspaceBytes / 1024 ** 2) * 1024 ** 2,
    buildConcurrency: int("BUILD_CONCURRENCY", DEFAULT_CONFIG.buildConcurrency),
    buildTimeoutMs:
      int("BUILD_TIMEOUT_SECONDS", DEFAULT_CONFIG.buildTimeoutMs / 1000) * 1000,
    allowLocalExecution: env["ALLOW_LOCAL_EXECUTION"] === "true",
    mirrorMaxAgeMs:
      int("MIRROR_MAX_AGE_SECONDS", DEFAULT_CONFIG.mirrorMaxAgeMs / 1000) * 1000,
  };
}
