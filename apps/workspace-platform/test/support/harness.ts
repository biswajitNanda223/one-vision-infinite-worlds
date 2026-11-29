import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock, nullLogger } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import type { AddressInfo } from "node:net";
import { DevTokenVerifier } from "../../src/adapters/auth.ts";
import { MemoryBuildCache } from "../../src/adapters/build-cache.ts";
import { GitCli } from "../../src/adapters/git-cli.ts";
import { LocalProcessRunner } from "../../src/adapters/process-runner.ts";
import { LocalReviewProvider } from "../../src/adapters/review-providers.ts";
import { createMemoryStore } from "../../src/adapters/store-memory.ts";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import type { PlatformConfig } from "../../src/config.ts";
import { buildRouter } from "../../src/http/api.ts";
import { createPlatform } from "../../src/platform.ts";
import type { Principal } from "../../src/domain/types.ts";
import type { CredentialProvider } from "../../src/ports.ts";
import { createOrigin } from "./origin.ts";
import type { Origin } from "./origin.ts";

export const ADMIN: Principal = {
  id: "admin",
  email: "admin@co.test",
  name: "Admin",
  roles: ["admin", "developer"],
  groups: [],
};
export const ALICE: Principal = {
  id: "alice",
  email: "alice@co.test",
  name: "Alice",
  roles: ["developer"],
  groups: ["ml-team"],
};
export const BOB: Principal = {
  id: "bob",
  email: "bob@co.test",
  name: "Bob",
  roles: ["developer"],
  groups: ["web-team"],
};
export const VIEWER: Principal = {
  id: "vera",
  email: "vera@co.test",
  name: "Vera",
  roles: ["viewer"],
  groups: [],
};

export const token = (p: Principal): string =>
  `dev:${p.id}:${p.email}:${p.roles.join(",")}:${p.groups.join(",")}`;

export interface Harness {
  origin: Origin;
  root: string;
  clock: ManualClock;
  platform: ReturnType<typeof createPlatform>;
  review: LocalReviewProvider;
  cache: MemoryBuildCache;
  repoId: string;
  /** Start the real HTTP API on an ephemeral port. */
  serve(): Promise<{ base: string; close(): void }>;
  cleanup(): void;
}

export async function createHarness(
  opts: {
    config?: Partial<PlatformConfig>;
    originFiles?: Record<string, string>;
    grants?: boolean;
  } = {},
): Promise<Harness> {
  const origin = opts.originFiles ? createOrigin(opts.originFiles) : createOrigin();
  const root = mkdtempSync(join(tmpdir(), "ovw-platform-"));
  const clock = new ManualClock(1_700_000_000_000);
  const review = new LocalReviewProvider();
  const cache = new MemoryBuildCache();
  const creds: CredentialProvider = { get: async () => null };
  const config: PlatformConfig = {
    ...DEFAULT_CONFIG,
    storageRoot: root,
    allowLocalExecution: true,
    mirrorMaxAgeMs: 0,
    ...opts.config,
  };
  const platform = createPlatform({
    store: createMemoryStore(),
    git: new GitCli(),
    creds,
    review,
    runner: new LocalProcessRunner(),
    cache,
    verifier: new DevTokenVerifier(),
    clock,
    config,
    log: nullLogger,
  });
  const repo = await platform.repos.register(ADMIN, {
    name: "company-monorepo",
    provider: "local",
    remoteUrl: origin.url,
    projectRef: "co/mono",
  });
  if (opts.grants !== false) {
    await platform.policy.grant({
      subjectType: "group",
      subject: "ml-team",
      resourceType: "repository",
      resource: repo.id,
      access: "write",
    });
    await platform.policy.grant({
      subjectType: "group",
      subject: "web-team",
      resourceType: "repository",
      resource: repo.id,
      access: "write",
    });
  }
  return {
    origin,
    root,
    clock,
    platform,
    review,
    cache,
    repoId: repo.id,
    async serve() {
      const server = createJsonServer(buildRouter(platform));
      await new Promise<void>((r) => server.listen(0, r));
      return {
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => server.close(),
      };
    },
    cleanup() {
      origin.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
