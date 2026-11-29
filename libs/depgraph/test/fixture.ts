import type { RepoSource } from "../src/index.ts";

/** An in-memory repository: path -> content. Non-manifest files can be empty strings. */
export function repo(files: Record<string, string>): RepoSource {
  return {
    listFiles: async () => Object.keys(files),
    read: async (p) => {
      const c = files[p];
      if (c === undefined) throw new Error(`no such file ${p}`);
      return c;
    },
  };
}

/** The example monorepo from the design brief, made polyglot. */
export const COMPANY: Record<string, string> = {
  "workspace.yaml": `
version: 1
always_include: [scripts/bootstrap]
denied_paths: [infrastructure/secrets]
global_files: [package-lock.json, .gitlab-ci.yml]
projects:
  prediction-api:
    path: services/prediction-api
    kind: service
    depends_on: ["path:infrastructure/config"]
    tasks: { test: "pytest -q" }
`,
  "scripts/bootstrap/setup.sh": "",
  "infrastructure/config/app.yaml": "",
  "infrastructure/secrets/key.pem": "",
  // Python service + libs (PEP 621, normalised names, a path dep, an extra, and a third party)
  "services/prediction-api/pyproject.toml": `
[project]
name = "prediction-api"
dependencies = ["co-database>=1", "Co_Logging[extra]; python_version>'3.9'", "numpy"]
[tool.uv.sources]
co-authentication = { path = "../../shared/authentication" }
`,
  "shared/database/pyproject.toml": `[project]\nname = "co-database"\ndependencies = ["co-logging"]\n`,
  "shared/authentication/pyproject.toml": `[project]\nname = "co-authentication"\ndependencies = ["co-logging"]\n`,
  "shared/logging/pyproject.toml": `[project]\nname = "co-logging"\n`,
  // Agents: poetry path dependency on the API, uv workspace dep
  "agents/genie-agent/pyproject.toml": `
[tool.poetry]
name = "genie-agent"
[tool.poetry.dependencies]
python = "^3.11"
prediction-api = { path = "../../services/prediction-api" }
`,
  "agents/adk-agent/pyproject.toml": `
[project]
name = "adk-agent"
dependencies = ["co-logging"]
[tool.uv.sources]
co-logging = { workspace = true }
`,
  // TypeScript apps
  "apps/frontend/package.json": JSON.stringify({
    name: "@co/frontend",
    scripts: { test: "vitest run", build: "vite build" },
    dependencies: { "@co/ui-kit": "*", react: "^19" },
    devDependencies: { typescript: "^5" },
  }),
  "apps/admin/package.json": JSON.stringify({
    name: "@co/admin",
    dependencies: { "@co/ui-kit": "*" },
  }),
  "shared/ui-kit/package.json": JSON.stringify({ name: "@co/ui-kit" }),
  "package-lock.json": "{}",
  // Go service pointing at a shared module with `replace`
  "services/auth-api/go.mod": `module github.com/co/auth-api\n\nreplace github.com/co/authlib => ../../shared/authlib\n`,
  "shared/authlib/go.mod": `module github.com/co/authlib\n`,
  // Bazel service
  "services/notification-api/BUILD.bazel": `
# comment with deps = ["//nope"]
py_binary(
    name = "main",
    deps = [
        ":local",
        "//shared/logging:lib",
        "@pip//requests",
    ],
)
`,
  // Nx-style project.json
  "apps/analytics/project.json": JSON.stringify({
    name: "analytics",
    projectType: "application",
    implicitDependencies: ["co-database"],
    targets: { build: { dependsOn: [{ projects: "@co/ui-kit:build" }] } },
  }),
};
