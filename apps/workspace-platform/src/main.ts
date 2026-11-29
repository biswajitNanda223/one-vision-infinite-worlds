import { join } from "node:path";
import { createLogger, systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import pg from "pg";
import { migrate } from "../db/migrate.ts";
import { DevTokenVerifier, OidcTokenVerifier } from "./adapters/auth.ts";
import { FsBuildCache } from "./adapters/build-cache.ts";
import { EnvCredentialProvider } from "./adapters/credentials.ts";
import { GitCli } from "./adapters/git-cli.ts";
import { LocalProcessRunner } from "./adapters/process-runner.ts";
import {
  GitHubReviewProvider,
  GitLabReviewProvider,
  LocalReviewProvider,
  RoutingReviewProvider,
} from "./adapters/review-providers.ts";
import { createMemoryStore } from "./adapters/store-memory.ts";
import { createPgStore } from "./adapters/store-pg.ts";
import { loadConfig } from "./config.ts";
import { buildRouter } from "./http/api.ts";
import { createPlatform } from "./platform.ts";
import type { TokenVerifier } from "./ports.ts";

const log = createLogger({ service: "workspace-platform" });
const config = loadConfig();
const production = process.env["NODE_ENV"] === "production";
const csv = (name: string): string[] =>
  (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// ---- authentication: real OIDC, or (outside production only) forgeable dev tokens ----
let verifier: TokenVerifier;
const issuer = process.env["OIDC_ISSUER"];
if (issuer) {
  const audience = process.env["OIDC_AUDIENCE"];
  if (!audience) throw new Error("OIDC_AUDIENCE is required when OIDC_ISSUER is set");
  verifier = new OidcTokenVerifier({
    issuer,
    audience,
    ...(process.env["OIDC_JWKS_URI"] ? { jwksUri: process.env["OIDC_JWKS_URI"] } : {}),
    ...(process.env["OIDC_GROUPS_CLAIM"]
      ? { groupsClaim: process.env["OIDC_GROUPS_CLAIM"] }
      : {}),
    adminGroups: csv("OIDC_ADMIN_GROUPS"),
    developerGroups: csv("OIDC_DEVELOPER_GROUPS"),
  });
} else if (!production) {
  log.warn(
    "OIDC_ISSUER is not set: using INSECURE dev tokens (dev:<id>:<email>:<roles>:<groups>)",
  );
  verifier = new DevTokenVerifier();
} else {
  throw new Error(
    "OIDC_ISSUER is required in production; refusing to start with dev authentication",
  );
}

// ---- persistence ----
const closers: (() => Promise<void>)[] = [];
let store;
let ready: () => Promise<void> = async () => undefined;
if (process.env["DATABASE_URL"]) {
  const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 10 });
  closers.push(() => pool.end());
  if (process.env["RUN_MIGRATIONS"] !== "false")
    log.info("migrations", { applied: await migrate(pool) });
  store = createPgStore(pool);
  ready = async () => void (await pool.query("SELECT 1"));
} else {
  if (production)
    throw new Error(
      "DATABASE_URL is required in production (the in-memory store loses everything on restart)",
    );
  log.warn("DATABASE_URL is not set: using the in-memory store");
  store = createMemoryStore();
}

const platform = createPlatform({
  store,
  git: new GitCli(),
  creds: new EnvCredentialProvider(
    process.env["SECRETS_DIR"] ? { secretsDir: process.env["SECRETS_DIR"] } : {},
  ),
  review: new RoutingReviewProvider({
    github: new GitHubReviewProvider(),
    gitlab: new GitLabReviewProvider(),
    local: new LocalReviewProvider(),
  }),
  runner: new LocalProcessRunner(),
  cache: new FsBuildCache(join(config.storageRoot, "cache")),
  verifier,
  clock: systemClock,
  config,
  log,
});

const sweeper = setInterval(() => {
  platform.workspaces.expireDue().then(
    (ids) => ids.length && log.info("expired workspaces", { count: ids.length }),
    (err: unknown) => log.error("expiry sweep failed", { err: String(err) }),
  );
}, 5 * 60_000);

const port = Number(process.env["PORT"] ?? 3003);
const server = createJsonServer(buildRouter(platform, { ready }), { logger: log });
server.listen(port, () =>
  log.info("listening", {
    port,
    builds: config.allowLocalExecution ? "local-exec (UNSANDBOXED)" : "disabled",
  }),
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  clearInterval(sweeper);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled([platform.workspaces.idle(), platform.builds.idle()]); // let provisioning/builds finish
  await Promise.allSettled(closers.map((c) => c()));
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
