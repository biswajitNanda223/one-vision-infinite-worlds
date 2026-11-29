# 04 Repository configuration

The platform needs **no configuration** to start: it infers projects from the manifests you already have.
`workspace.yaml` is optional and only _adds_ what cannot be inferred (cross-language dependencies, config
directories, policy). Implemented in `libs/depgraph/src/parsers/`, tested in `libs/depgraph/test/`.

## What is discovered automatically

A directory is a **project** if it contains one of these (root-level manifests are ignored: a root
`package.json` with `workspaces` is a workspace root, not a project).

| Manifest                | Project name                                                 | Dependencies read                                                                                                                               | Notes                                                                                                        |
| ----------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `package.json`          | `name`                                                       | `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies` that name another project                                         | `scripts` become tasks; language `typescript` if `typescript` is a dependency                                |
| `pyproject.toml`        | `[project].name` or `[tool.poetry].name`, PEP 503-normalised | PEP 621 `dependencies` + optional groups + `[dependency-groups]`; Poetry `path = "../x"`; uv `[tool.uv.sources]` (`path` or `workspace = true`) | Names are matched after normalisation, so `Co_Logging[extra]; python_version>'3.9'` resolves to `co-logging` |
| `project.json` (Nx)     | `name`                                                       | `implicitDependencies`; `targets.*.dependsOn` of the form `project:target`                                                                      | `projectType` sets the kind                                                                                  |
| `BUILD.bazel` / `BUILD` | the directory path                                           | labels in `deps = [...]`: `//shared/database:lib` points at package `shared/database`                                                           | `:local` and `@external//` are ignored. Not a Starlark interpreter: macros that compute deps are invisible   |
| `go.mod`                | `module` path                                                | `replace x => ../shared/y`                                                                                                                      | Third-party `require`s are not nodes                                                                         |
| `workspace.yaml`        | map key                                                      | `depends_on`                                                                                                                                    | see below                                                                                                    |

Anything that does not name a project in the repository (numpy, react, requests) is **third-party** and is
ignored. Unknown _path_ references produce a warning, because they are almost always a typo.

**One manifest broken?** It becomes a warning on the graph, never a failure of the whole repository.

**Several manifests in one directory?** They merge into one project (e.g. `workspace.yaml` + `pyproject.toml`).
The first declared name wins and all declared names remain valid aliases for dependency matching.

### Kind inference

If nothing declares a kind, the top-level directory decides: `apps/` → app, `services/` → service,
`agents/` → agent, `shared/`, `libs/`, `packages/` → library, `infrastructure/`, `infra/` → infra.

## `workspace.yaml` (repository root)

```yaml
version: 1

# Directories EVERY workspace receives (bootstrap scripts, root tooling).
always_include:
  - scripts/bootstrap

# Paths no workspace may ever contain, however they are reached (secrets, restricted code).
# Dropped from plans with a warning; manual attempts are reported, never honoured.
denied_paths:
  - infrastructure/secrets

# Files that, when changed, impact EVERY project (lockfiles, CI config).
global_files:
  - package-lock.json
  - .gitlab-ci.yml

projects:
  prediction-api: # name used in the UI and by `select`
    path: services/prediction-api # required
    language: python # typescript | javascript | python | go | bazel | other
    kind: service # app | service | agent | library | infra
    tags: [ml, tier-1]
    depends_on:
      - database # another project, by any declared name
      - "path:infrastructure/config" # a plain directory that is not a project
    include: # always needed, regardless of dependencies
      - infrastructure/config
    tasks: # how to build/test it (beats package.json scripts)
      build: "make build"
      test: "pytest -q"
```

### The example from the brief

```text
prediction-api
├── shared/database            ← pyproject.toml: dependencies = ["co-database"]
├── shared/authentication      ← pyproject.toml: [tool.uv.sources] path = "../../shared/authentication"
├── shared/logging             ← transitive, via database
└── infrastructure/config      ← workspace.yaml: depends_on: ["path:infrastructure/config"]
```

Selecting `prediction-api` yields (from `libs/depgraph/test/depgraph.test.ts`):

```text
infrastructure/config  required by prediction-api — workspace.yaml depends_on path:infrastructure/config
scripts/bootstrap      included in every workspace (always_include)
services/prediction-api  was selected
shared/authentication  required by prediction-api — pyproject.toml tool.uv.sources.co-authentication.path = ../../shared/authentication
shared/database        required by prediction-api — pyproject.toml project.dependencies: co-database
shared/logging         required by co-database (chain: prediction-api → co-database → co-logging) — ...
```

## Resolution rules

1. Breadth-first from each selected root, so every inclusion carries the **shortest** chain.
2. A project's `include:` directories come with it.
3. `always_include`, then manual `extraPaths`, are added.
4. **Denied paths are removed with a warning** (so a service that depends on a restricted directory is still
   usable, just without it).
5. Paths the _caller_ may not read are removed too (project-level permissions, [08](08-security.md)).
6. Nested paths collapse into the minimal sparse set (`shared/ui-kit` + `shared/ui-kit/src` → `shared/ui-kit`).
7. **Cycles** are detected (iterative Tarjan, safe at 5,000-deep chains), reported, and never block a plan.
