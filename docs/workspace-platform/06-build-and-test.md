# 06 Build and test

## What the platform guarantees

1. **Affected-only.** `affectedBy(graph, changedFiles)` maps each changed file to its project (longest path
   prefix) and walks _reverse_ edges: a change to `shared/logging` impacts `database`, `authentication`,
   `prediction-api`, the agents that depend on it, a Bazel service, and so on, **across languages**.
2. **Honest about location.** Impacted projects that are **not in this workspace** are listed as `skipped`
   with _"not in this workspace: it will be built by CI"_ rather than silently dropped. A developer always sees
   the full blast radius even though only part of it can run locally.
3. **Ordered and parallel.** `buildBatches` returns dependency-first batches; projects in a batch run in
   parallel (bounded by `BUILD_CONCURRENCY`). A cycle becomes one batch (reported) instead of failing the build.
4. **Fail fast.** After the first failing batch, later work is reported as `not run: an earlier project failed`.
5. **Content-addressed caching.** The key is `sha256(task, command, [git tree id of every path the project and
   its transitive dependencies need])`. Git already hashes content, so a cache hit means _byte-identical
   inputs_, including uncommitted edits (computed from a temporary index; the real one is untouched).
   Editing a **dependency** invalidates dependents (tested). Only successes are cached.
6. **Secret isolation.** Commands get `PATH`, `HOME`, `CI`, `WORKSPACE_ID` and nothing else. Tested: a server
   env var and `DATABASE_URL` are empty inside the command.

## What it does NOT do (read this)

- **Execution is not sandboxed.** `LocalProcessRunner` runs `sh -c` as the server's OS user with network
  access. That is why `ALLOW_LOCAL_EXECUTION` defaults to **false**: builds are refused (`503`) until an
  operator opts in. For production, implement `CommandRunner` with a per-workspace container, gVisor or a
  Kubernetes `Job` with a restrictive `NetworkPolicy`. The port exists so this is a drop-in.
- The cache is a filesystem directory (a shared volume). S3 or a Bazel-Remote-compatible HTTP cache is a
  second implementation of a two-method interface.
- Test **selection within a project** (running only changed test files) is not attempted: project granularity.

## Nx vs Turborepo vs Bazel: a recommendation, not a mandate

|              | Nx                                                                      | Turborepo                                    | Bazel                                                                           |
| ------------ | ----------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------- |
| Strength     | Project graph + generators + affected; strong JS/TS, plugins for others | Minimal, fast, caches task outputs by inputs | Hermetic, truly polyglot, remote execution + cache, scales to millions of files |
| Cost         | Heavier config; JS-centric                                              | JS/TS only in practice                       | Highest: BUILD files for everything, rules per language, steep learning curve   |
| Graph source | Plugins + `project.json`                                                | `package.json` workspaces                    | `BUILD` files (authoritative)                                                   |
| Fits when    | Mostly TS/JS with some others                                           | **JS/TS monorepo**                           | **Many languages, hermeticity and remote execution matter**                     |

**Recommendation by repository shape:**

- **This repository (all TypeScript, npm workspaces): keep Turborepo.** It is already wired in, its `--affected`
  and caching work, and the platform's graph agrees with it. Switching would be churn for no gain.
- **A mixed repo like the brief's** (React apps, Python services/agents, Go, shared config): **do not force a
  single tool.** Use the platform's own graph for _selection and impact_ (it already understands all of them),
  and let **each project keep its native commands** (`pytest`, `go test`, `npm test`) declared as `tasks`. This
  gets 80% of Bazel's "only rebuild what changed" value with none of the migration.
- **Adopt Bazel** only if you need hermetic builds or remote execution, and then migrate _incrementally_: the
  `BUILD.bazel` parser already feeds Bazel packages into the same graph, and for authoritative edges call
  `bazel query 'deps(//services/prediction-api)'` instead of parsing `BUILD` files.
- **Adopt Nx** if the JS/TS portion dominates and you want generators and richer affected-by-target semantics;
  its `project.json` is already understood.

## GitLab CI/CD integration

The workspace branch is pushed to GitLab, which runs the project pipeline. Use the same impact logic in CI so
local and CI results agree:

```yaml
# .gitlab-ci.yml of a CONSUMER monorepo. ILLUSTRATIVE: `tools/affected.mjs` is a ~20-line wrapper
# around `affectedBy()` from @ovw/depgraph that you would add; it is not shipped in this repository.
affected:
  stage: prepare
  script:
    - node tools/affected.mjs --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" > affected.json # same engine
  artifacts: { paths: [affected.json] }

test:
  stage: test
  needs: [affected]
  parallel:
    matrix:
      - PROJECT: [prediction-api, auth-api, frontend]
  script:
    - jq -e --arg p "$PROJECT" '.impacted | index($p)' affected.json >/dev/null || { echo "not affected"; exit 0; }
    - make -C "$(jq -r --arg p "$PROJECT" '.paths[$p]' affected.json)" test
```

This repository's own pipeline is `.gitlab-ci.yml` (typecheck, lint, test with Postgres/Redis, build images).
