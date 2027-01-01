# Commands

Every script in `package.json`, plus the tools that have no script. For each:
what it does and whether it starts the product host, a browser or a real
model. What each test layer proves is in [testing](testing.md).

Launch rule: tests are started with the real `bun` binary running
`node_modules/vitest/vitest.mjs`; the scripts below already do that. Do not
wrap them in `bunx --bun`. Test scripts run through
`scripts/with-localhost-no-proxy.sh`, which removes proxy settings for local
addresses.

## Product

| Command | Does | Host | Browser | Real model |
|---|---|---|---|---|
| `bun run app -- [options]` | Starts the host and the page server, opens the page | Yes | Opens yours | When you send a message |
| `bun run start` | Starts the host only; address, port and Session come from `NIMBLINGS_HOST`, `NIMBLINGS_PORT`, `NIMBLINGS_SESSION_ID` | Yes | No | When used |
| `scripts/nimblings`, `scripts/nimblings.ts` | The installed `nimblings` command; starts the product in the current directory | Yes | Optional | When used |
| `bun run dev:web`, `build:web`, `preview:web` | Vite for the page alone. The product already serves the page, so these are for work on the page in isolation | No | — | No |

Run `bun run app -- --help` for Workspace, Session, browser and port options.
Run `sh scripts/nimblings --help` for the launcher's browser and proxy options.

`build:web` writes the WebUI and its bundled dependency notices to
`dist/web/`. Keep the generated assets with the page when serving the build.

## CLI packages and releases

Branch pushes and pull requests run CI. A successful run keeps the installable
tarball in the Actions artifacts for seven days. Download and extract the
artifact, then run `npm install -g ./nimblings-<version>.tgz` with the actual
filename. The package targets Linux and macOS with Node.js 22.14 or later.
npm installs Bun alongside the CLI.

To inspect the package from a clean checkout with dependencies installed, run
the following from the repository root.

```sh
bun run build:web
node scripts/package-cli.mjs
npm pack ./dist/npm --pack-destination dist
```

The root package stays private. When neither an npm package nor a GitHub
release exists, the first version tag creates a GitHub release with the
verified tarball and its SHA-256 checksum. Download both files and verify the
checksum as shown in the release notes. With npm 2FA enabled, publish this
same tarball using `npm publish ./nimblings-<version>.tgz --access public`.
Later tags fail if the package is missing.

Configure GitHub Actions as the trusted publisher for
`release.yml` and environment `npm`, with direct publishing enabled. Restrict
the GitHub environment to version tags matching `v*.*.*`.

For subsequent stable releases, start from a clean, up-to-date `master`.
Use `npm version patch`, `npm version minor`, or `npm version major`. Push
`master`, wait for CI, then push just the new tag with
`git push origin "v$(node -p 'require("./package.json").version')"`.
The release workflow checks the version and ancestry, reruns CI, publishes
its verified tarball to npm using OIDC, and attaches it to a GitHub Release.

## Static checks

| Command | Does |
|---|---|
| `bun run typecheck` | `tsc --noEmit` |
| `bun run lint` | Biome check over `src`, formatter and assists off |

## Tests

None of these call a real model. "Host" means test hosts started inside the
test process or as child processes, on free ports and temporary directories.

| Command | Covers | Host | Browser |
|---|---|---|---|
| `bun run test:unit` | `unit/node`, `unit/bun`, then `test:erd` | In-process fixtures | No |
| `bun run test:bun` | `unit/bun` only | In-process fixtures | No |
| `bun run test` | `unit/node`, `unit/bun`, `integration/node`, `integration/process`, `comprehensive`, then `test:erd`. A superset of `test:unit` | Yes | No |
| `bun run test:audit` | The structure and policy test `unit/bun/tooling/testing.test.ts`, serially | No | No |
| `bun run test:comprehensive` | The comprehensive stories, serially | Yes | No |
| `bun run test:erd` | Database diagram consistency with the schema | No | No |
| `bun run test:replay-unit` | The offline replay test files admitted by the test portfolio | In-process | No |
| `bun run test:replay-host` | Five replay runtime files that start product hosts, one worker | Yes | No |
| `bun run test:web` | The general browser tests admitted by the test portfolio | Yes | Headless |
| `bun run test:scenarios` | The default registered scenarios, each at 1200×800 and 1440×900, driven from the page | Yes | Yes |
| `bun run test:scenarios:extended` | The extended scenarios (HTTP service, art gallery); accepts `--theme classic\|notebook` | Yes | Yes |
| `bun run replay:all` | The same registry entry as `test:scenarios`; it verifies nothing more | Yes | Yes |
| `bun run test:full-discovery` | Everything under `src/test/cases` except `replay/`, `e2e/` and the diagram test | Yes | No |
| `bun run test:all` | `test:full-discovery`, `test:erd`, `test:replay-unit`, `test:replay-host`, `test:web`, `test:scenarios`, in order. Does **not** include `test:scenarios:extended` | Yes | Yes |

Run one scenario and viewport:

```sh
bun run test:scenarios --scenario example-3-parallel-audit --viewport 1200x800 --run-id my-review
```

Run a single test file:

```sh
sh scripts/with-localhost-no-proxy.sh bun node_modules/vitest/vitest.mjs run \
  --config src/test/tooling/config/vitest.config.ts <file or directory>
```

### Coverage

| Command | Does |
|---|---|
| `bun run test:coverage:node` | Native V8 line and function report for the Node part only |
| `bun run test:coverage:erd` | Bun native report for the diagram test |
| `bun run test:coverage:smoke` | A small native V8 check |
| `bun run test:coverage`, `test:coverage:report` | Whole-project aggregation. Not supported yet: they explain why and exit 1 |

## Database diagram

| Command | Does |
|---|---|
| `bun run db:erd:generate` | Regenerates the draw.io diagram and its static preview from the schema; `-- --check` verifies without writing |
| `bun run db:erd:verify` | Verifies the diagram against the schema |
| `bun run db:erd:open` | Opens the diagram |

Run `db:erd:generate` in the same commit as any schema change.

## Replay

Replay supplies recorded model responses; tools and storage run for real. See
[replay architecture](../replay/architecture.md).

| Command | Does | Browser | Real model |
|---|---|---|---|
| `bun run replay:run` | Strict offline replay of one scenario | No | No |
| `bun run replay:author` | Authoring mode: runs until a response is missing and exports the actual request; supports checkpoints | No | No |
| `bun run replay:finalize` | Finalizes authored responses into the scenario input | No | No |
| `bun run replay:watch` | Plays a scenario in a visible browser at a chosen speed | Yes | No |
| `bun run replay:requests:export` | Exports the model requests of a run | No | No |
| `bun run replay:requests:diff` | Exports requests before and after a change and compares them | No | No |
| `bun run replay:requests:user-messages` | Compares only the user-message input items of exported requests | No | No |

Without a script:

| File | Does | Real model |
|---|---|---|
| `src/test/tooling/replay/commands/replayMigrate.ts` | Explicit migration of scenario input formats | No |
| `src/test/tooling/replay/commands/replayAuthorModel.ts` | Drafts a missing response with a real model. Needs the user's consent and a call budget | **Yes** |

## Other tools

| Path | Does | Real model |
|---|---|---|
| `src/test/tooling/promptEvaluation/` | Prompt comparison experiments; see its README | **Yes** |
| `src/test/tooling/turnRuntime/requestCaptureRunner.ts` | Captures turn requests for before/after comparison; see its README | No |
| `scripts/usage-report.py` | Read-only token usage statistics. Run it with a Python built for the machine's native architecture | No |
| `scripts/delegation-report.ts` | Read-only Tier-1 delegation telemetry from a Session SQLite DB (parallel overlap, write conflicts, overlap reads, handoff compression, `--compare` A/B speedup/token ratios); see [delegation prompt evaluation](delegation-prompt-evaluation.md) | No |
| `scripts/with-localhost-no-proxy.sh` | Runs a command with proxies disabled for local addresses | — |

## Keeping this page true

Adding, removing or changing a script requires updating this page in the same
commit.
