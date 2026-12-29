# Developing the harness

- Node.js ≥ 22.18. Node runs the TypeScript sources directly, so there is no build step for the backend.
- The dashboard is a Vue 3 + TypeScript app built with Vite. It uses the official Rancher SUSE-brand theme (light/dark), the Rancher cow logo and `@rancher/icons`.
- `tsc` and `vue-tsc` type-check everything.

```bash
npm test                 # engine (on the test-only pipeline in test/fixtures/pipeline), settings, dashboard API, bundled tools
npm run typecheck        # tsc (backend) + vue-tsc (dashboard)
npm run lint             # ESLint (eslint.config.mts) + Stylelint on the dashboard's CSS (.stylelintrc.json); npm run lint:fix fixes what it can
npm run build            # build the Vue dashboard into dashboard/dist
npm run demo             # build + simulated run of the config's `demo` block + live dashboard on :4848
```

## Dashboard

```bash
node src/cli.ts dashboard          # API server on :4848 (serves dashboard/dist when built)
npm run dev:dashboard              # Vite + HMR on :5173, proxies /api to :4848
npm run sync-theme                 # regenerate the Rancher theme from rancher/dashboard
```

`sync-theme` (`scripts/sync-rancher-theme.ts`) works like this:
1. It sparse-clones `rancher/dashboard`.
2. It compiles the official `shell/assets/styles/themes/_modern.scss` + `_suse.scss` with `sass`.
3. It writes the resolved SUSE light/dark CSS variables to `dashboard/src/styles/theme.css`. The variables use Rancher's own names, such as `--primary`, `--body-bg` and `--border`.
4. It copies the official cow mark into `dashboard/public/assets/`: Rancher blue for light, white for dark.

The theme toggle offers light, dark and auto (which follows the OS).

## LangGraph Studio

```bash
npx @langchain/langgraph-cli dev     # serves langgraph.json → src/studio.ts:graph
```

Open the printed Studio URL and start a thread with input `{ "inputs": { "issue": "<url>" } }`. Studio runs are also saved to `.runs/studio-*`, so they show up in the dashboard.

Environment variables: `RANCHER_HARNESS_RUNNER`, `RANCHER_HARNESS_CHECKOUT`, `RANCHER_HARNESS_CONFIG`, `RANCHER_HARNESS_RUNS`.

## Source layout

The bundled tools are described in [Bundled tools](configurations.md#bundled-tools), the built-in agents in
[Built-in agents](builtin-agents.md).

```text
tools/                   bundled tools any configuration's agents can list in agent.json `tools` (+ their tests)
builtins/                the built-in agents, and the phase each one runs in
src/
  cli.ts                         entry point → cli/HarnessCli
  studio.ts                      LangGraph Studio entry (langgraph.json) – StudioSessions
  types.ts  paths.ts  errors.ts  shared types, paths, error classes
  config/
    AgentCatalog.ts              agent manifests + SKILL.md files (cached)
    ConfigLoader.ts              loads and validates harness.config.json
    Builtins.ts                  the engine's built-in agents and steps (builtins/), loaded like a configuration
    ConfigBundle.ts              a config folder as flat ConfigMap keys (`bundle`) and back (RANCHER_HARNESS_CONFIG_BUNDLE)
    McpConfig.ts                 reads mcp/mcp.json entries, their variables, strips harness-only fields
  pipeline/
    HarnessGraphBuilder.ts       LangGraph StateGraph (nodes, joins, loop gate, retry/timeout policies)
    Orchestrator.ts              graph hooks: prompts, runner calls, artifact validation, state + events
    Questions.ts                 the questions agents ask and the answers, as files of the run folder
    InterruptMode.ts             whom the agents of a run may ask: nobody, the harness that started it, the user
    PausableTimer.ts             the step and run timeouts, stopped while an agent waits for an answer
    RunManager.ts                starts runs with the current settings, tracks/cancels/deletes them; callbacks, idempotency
    RunResult.ts                 a run's outcome for API callers (status, steps, every step's latest artifact)
    SubRuns.ts                   the runs of other harnesses a run started: opened from its cards, asked in its chat, cancelled with it
    Workspaces.ts                one git worktree per run (RANCHER_HARNESS_WORKSPACES), or an empty folder without a `checkout`; created and removed with the run
    dag.ts                       downstream() / directDependencies() helpers
  runners/
    CommandRunner.ts             any agent CLI (copilot, claude, …) spawned without a shell
    SimulateRunner.ts            offline stand-in: generic results from each agent's output contract, fails the loop source first
    RunnerFactory.ts             builds the configured runner with settings applied
    ConnectionTester.ts          "Check connection" / "Send test prompt"
  oauth/McpOAuth.ts             MCP OAuth: discovery, client registration, PKCE flow, token store + refresh
  settings/SettingsService.ts    settings: load/save/merge/validate, secret-safe view (file locally, ConfigMap + Secret in Kubernetes)
  settings/SettingsStore.ts      where settings and MCP OAuth tokens are kept: a local file, or the Kubernetes API
  kubernetes/KubernetesClient.ts minimal in-cluster API client (get/patch the settings ConfigMap and Secret)
  settings/AgentScope.ts         which variables and MCP servers each agent receives (least privilege)
  chat/
    ChatService.ts               the chat of each run: starts the agent that replies, saves what a built-in agent changed
    ChatPrompt.ts                the prompt of a reply: the message, the run, where every file is
    ChatLog.ts                   the messages (chat/messages.json of the run), and what an agent was told in them
  storage/
    RunStore.ts                  writes one run folder (.runs/<id>/…)
    RunRepository.ts             lists/reads/cancels/deletes runs, path-traversal safe
    StateStore.ts                the documents built-in steps keep across runs (`state`): a folder, or a ConfigMap
  server/                        Express app
    DashboardServer.ts           app assembly (/api, /api/v1, /mcp), listen/close, static Vue app
    McpEndpoint.ts               /mcp: the x-mcp-tool operations of openapi.yaml as MCP tools, calling the REST API
    controllers/                 ConfigController, SettingsController, RunsController, McpController, StateController (one Router each)
    RunEventStream.ts            Server-Sent Events: tails events.jsonl + state.json + the chat
    middleware.ts                localhost-only, JSON-only POST/PUT, no-store, JSON errors
    HttpError.ts
  cli/
    HarnessCli.ts                `rancher-harness` Commander program: commands (run, dashboard, runs, cancel, delete, …)
    SettingsCommand.ts           `settings` subcommands (show, init wizard, set/unset, test)
dashboard/               Vue 3 + Vite app (src/App.vue, components/, composables/, styles/theme.css) → dist/
scripts/sync-rancher-theme.ts   regenerates the SUSE theme + cow logo from rancher/dashboard
test/                    node:test suites
openapi.yaml             the REST API (/api/v1) and which operations are MCP tools
Dockerfile               the container image (dashboard + orchestrator + agent CLIs, no configuration)
chart/rancher-harness/   Helm chart (the configuration comes from your ConfigMaps)
.github/workflows/       ci.yml (checks), release.yml (v* tag → image + chart on GHCR)
```
