import type { Clock, Logger } from "@ovw/common";
import type { PlatformConfig } from "./config.ts";
import type {
  BuildCache,
  CommandRunner,
  CredentialProvider,
  GitOperations,
  ReviewProvider,
  Store,
  TokenVerifier,
} from "./ports.ts";
import { AuditService } from "./services/audit.ts";
import { BuildService } from "./services/builds.ts";
import { ChangeRequestService } from "./services/change-requests.ts";
import { PolicyEngine } from "./services/policy.ts";
import { RepositoryService } from "./services/repositories.ts";
import { WorkspaceService } from "./services/workspaces.ts";
import { Metrics } from "./metrics.ts";

export interface PlatformDeps {
  store: Store;
  git: GitOperations;
  creds: CredentialProvider;
  review: ReviewProvider;
  runner: CommandRunner;
  cache: BuildCache;
  verifier: TokenVerifier;
  clock: Clock;
  config: PlatformConfig;
  log: Logger;
}

/** Composition root: wires ports to services. The only place that knows every concrete type. */
export function createPlatform(d: PlatformDeps) {
  const policy = new PolicyEngine(d.store);
  const audit = new AuditService(d.store, d.clock);
  const repos = new RepositoryService({
    store: d.store,
    git: d.git,
    creds: d.creds,
    policy,
    audit,
    clock: d.clock,
    config: d.config,
    log: d.log,
  });
  const workspaces = new WorkspaceService({
    store: d.store,
    git: d.git,
    creds: d.creds,
    policy,
    audit,
    repos,
    clock: d.clock,
    config: d.config,
    log: d.log,
  });
  const builds = new BuildService({
    store: d.store,
    git: d.git,
    runner: d.runner,
    cache: d.cache,
    repos,
    workspaces,
    audit,
    clock: d.clock,
    config: d.config,
    log: d.log,
  });
  const changeRequests = new ChangeRequestService({
    store: d.store,
    git: d.git,
    creds: d.creds,
    review: d.review,
    policy,
    audit,
    repos,
    workspaces,
    clock: d.clock,
  });
  return {
    store: d.store,
    verifier: d.verifier,
    policy,
    audit,
    repos,
    workspaces,
    builds,
    changeRequests,
    metrics: new Metrics(),
    log: d.log,
    clock: d.clock,
    config: d.config,
  };
}

export type Platform = ReturnType<typeof createPlatform>;
