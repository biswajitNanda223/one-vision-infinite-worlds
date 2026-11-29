import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const GIT_ENV = {
  PATH: process.env["PATH"] ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

/** Files of a small polyglot monorepo; sizes differ so byte accounting is observable. */
export const MONOREPO: Record<string, string> = {
  "workspace.yaml": `
version: 1
always_include: [scripts/bootstrap]
denied_paths: [infrastructure/secrets]
global_files: [package-lock.json]
projects:
  prediction-api:
    path: services/prediction-api
    kind: service
    depends_on: ["path:infrastructure/config"]
    tasks: { test: "echo testing prediction-api", build: "echo building prediction-api" }
`,
  "package-lock.json": "{}\n",
  "scripts/bootstrap/setup.sh": "echo setup\n",
  "infrastructure/config/app.yaml": "env: dev\n",
  "infrastructure/secrets/key.pem": "TOP-SECRET\n",
  "services/prediction-api/pyproject.toml": `[project]\nname = "prediction-api"\ndependencies = ["co-database", "co-authentication"]\n`,
  "services/prediction-api/app.py": "def predict():\n    return 1\n",
  "services/auth-api/go.mod": "module github.com/co/auth-api\n",
  "services/auth-api/main.go": "package main\n",
  "shared/database/pyproject.toml": `[project]\nname = "co-database"\ndependencies = ["co-logging"]\n`,
  "shared/database/db.py": "X = 'db'\n".repeat(200),
  "shared/authentication/pyproject.toml": `[project]\nname = "co-authentication"\ndependencies = ["co-logging"]\n`,
  "shared/authentication/auth.py": "Y = 'auth'\n",
  "shared/logging/pyproject.toml": `[project]\nname = "co-logging"\n`,
  "shared/logging/log.py": "Z = 'log'\n",
  "apps/frontend/package.json": JSON.stringify({
    name: "@co/frontend",
    scripts: { test: "echo frontend-test" },
    dependencies: { "@co/ui-kit": "*" },
  }),
  "apps/frontend/index.ts": "export const a = 1;\n".repeat(500),
  "shared/ui-kit/package.json": JSON.stringify({ name: "@co/ui-kit" }),
  "shared/ui-kit/button.ts": "export const b = 1;\n",
  "docs/README.md": "# docs\n".repeat(100),
};

export interface Origin {
  /** `file://` URL of the bare remote (supports partial clone). */
  url: string;
  root: string;
  /** Commit new content on `branch` through a separate working clone and push it. */
  commit(files: Record<string, string | null>, message: string, branch?: string): string;
  cleanup(): void;
}

export function createOrigin(files: Record<string, string> = MONOREPO): Origin {
  const root = mkdtempSync(join(tmpdir(), "ovw-origin-"));
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(bare);
  git(bare, "init", "--bare", "--initial-branch=main");
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(root, "clone", `file://${bare}`, work);
  git(work, "checkout", "-b", "main");
  const write = (rel: string, content: string | null): void => {
    const full = join(work, rel);
    if (content === null) rmSync(full, { force: true });
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  };
  for (const [p, c] of Object.entries(files)) write(p, c);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(work, "push", "origin", "main");
  return {
    url: `file://${bare}`,
    root,
    commit(changes, message, branch = "main") {
      git(work, "checkout", branch);
      for (const [p, c] of Object.entries(changes)) write(p, c);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "origin", branch);
      return git(work, "rev-parse", "HEAD");
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
