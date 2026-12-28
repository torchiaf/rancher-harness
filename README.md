# Rancher Harness

An AI harness for building **Rancher**. Give it a GitHub issue and it runs a pipeline of
specialised AI agents – each inside a coding agent CLI (GitHub Copilot CLI, Claude Code) – that analyse the issue, read
its designs, find reusable Rancher components, implement the change and test it, looping implement ⇄ test until the
tests pass. A dashboard shows the whole run live. It is built on LangGraph.js and runs locally or in a Rancher cluster.

The harness is only the engine: the pipeline, the agents and the MCP servers form a **configuration** that lives in its
own repository, one per Rancher project – for example
[rancher-ai-ui-harness-config](https://github.com/torchiaf/rancher-ai-ui-harness-config) for the Rancher AI UI extension. The harness loads `--config <file>`, else `$RANCHER_HARNESS_CONFIG`, else `harness.config.json` in the current directory; the agents and `mcp/` are found next to that file. The bundled tools in [`tools/`](./tools) are part of the harness, so every configuration can use them.

![The Rancher Harness dashboard during a run: the pipeline graph with each agent's card, and the selected step's logs, artifact, prompt and summary](./image.png)

## Getting started

- Node.js ≥ 22.18. Node runs the TypeScript sources directly, so there is no build step for the backend.
- The dashboard is a Vue 3 + TypeScript app built with Vite. It uses the official Rancher SUSE-brand theme (light/dark), the Rancher cow logo and `@rancher/icons`.
- `tsc` and `vue-tsc` type-check everything.

```bash
npm install
git clone https://github.com/torchiaf/rancher-ai-ui-harness-config ../rancher-ai-ui-harness-config   # or your own configuration
echo "RANCHER_HARNESS_CONFIG=$PWD/../rancher-ai-ui-harness-config/harness.config.json" > .env
npm start                # build the dashboard and serve it on http://localhost:4848
```

The `.env` file (gitignored; shell variables win) keeps the harness on that configuration. Then connect an agent CLI
([Connecting to an LLM](#connecting-to-an-llm)) and start a run from **New run** in the dashboard.

Development:

```bash
npm test                 # engine (on the test-only pipeline in test/fixtures/pipeline), settings, dashboard API, bundled tools
npm run typecheck        # tsc (backend) + vue-tsc (dashboard)
npm run lint             # ESLint with rancher-ai-ui's rules (eslint.config.mts) + Stylelint on the dashboard's CSS (.stylelintrc.json); npm run lint:fix fixes what it can
npm run build            # build the Vue dashboard into dashboard/dist
npm run demo             # build + simulated run of the config's `demo` block + live dashboard on :4848
```

### Dashboard development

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

## Deploying to Rancher (Helm)

The harness also runs as an application in a Rancher (or any Kubernetes) cluster: one pod with the dashboard and the
orchestrator, opened through Rancher. Running it locally (above) does not change.

- **Image**: [`Dockerfile`](./Dockerfile) – Node 24, the engine and dashboard, `git`, `gh` and the agent CLIs (build arg
  `AGENT_CLIS`). It contains no configuration. A tag `v1.2.3` publishes `ghcr.io/<owner>/rancher-harness:1.2.3` and the
  chart `oci://ghcr.io/<owner>/charts/rancher-harness` ([`release.yml`](./.github/workflows/release.yml)); [`ci.yml`](./.github/workflows/ci.yml) checks every push.
- **Chart**: [`chart/rancher-harness`](./chart/rancher-harness), created with `helm create`. It contains no configuration
  either: you give it yours as ConfigMaps.

| In the cluster | Holds | How the harness uses it |
|---|---|---|
| Config ConfigMap(s) | your config folder as a bundle: keys are its paths with `/` written as `__` (`agents__<name>__SKILL.md`) | mounted at `/config-bundle`, expanded into a folder at start |
| ConfigMap `<release>-settings` | runner defaults (`settings.json`) and the non-sensitive settings declared in the config | read and written through the Kubernetes API |
| Secret `<release>-secrets` | the secret settings declared in the config (tokens, passwords) and the MCP OAuth tokens | read and written through the Kubernetes API |
| `/data` volume | runs, CLI logins, the target checkout (the config's `target.repo`, cloned at start) | a temporary `emptyDir` by default, lost when the pod restarts; `persistence.enabled=true` keeps it on a PersistentVolumeClaim |
| Service `<release>-rancher-harness` | the dashboard | opened through Rancher's service proxy (below) |
| Ingress (optional, `ingress.enabled`) | the dashboard on a host of its own, behind HTTP basic auth by default | the link Rancher shows in Service Discovery → Ingresses |

Install it with your configuration's git repository and your settings file – the same `harness.settings.json` you
use locally:

```bash
helm install harness oci://ghcr.io/<owner>/charts/rancher-harness --version <x.y.z> -n rancher-harness --create-namespace \
  --set config.git.url=https://github.com/<owner>/<my-harness-config> \
  --set-file settingsFile=./harness.settings.json
```

**Opening the dashboard.** Rancher serves it through its service proxy, behind Rancher's own login and permissions – no
Ingress, hostname or DNS needed (the install notes print the URL):

```text
https://<rancher>/k8s/clusters/<cluster-id>/api/v1/namespaces/rancher-harness/services/http:harness-rancher-harness:80/proxy/
```

`<cluster-id>` is `local` for Rancher's own cluster, else the `c-xxxxx` in the cluster's URL. The dashboard uses relative
URLs only, so it works under that path. To give it a host of its own, enable the Ingress with a name that resolves to the
cluster's ingress controller – e.g. a subdomain of the Rancher host when that is an sslip.io name – and, with
cert-manager, a certificate:

```bash
helm install … --set ingress.enabled=true --set ingress.host=harness.<rancher-ip>.sslip.io \
  --set 'ingress.annotations.cert-manager\.io/cluster-issuer=letsencrypt-prod' \
  --set 'ingress.tls[0].secretName=harness-tls' --set 'ingress.tls[0].hosts[0]=harness.<rancher-ip>.sslip.io'

# its basic auth password (ingress-nginx; Traefik ignores these annotations):
kubectl -n rancher-harness get secret harness-rancher-harness-basic-auth -o jsonpath='{.data.password}' | base64 -d
```

**Configuration.** With `config.git.url` (plus optional `config.git.ref`, `config.git.path`, `config.git.exclude`), a
Helm hook Job clones the repository on every install and upgrade and creates (or replaces) the `<release>-config-git`
ConfigMap from its files (`rancher-harness bundle --apply`). Instead of, or next to, a repository:

```bash
# your own ConfigMap, referenced by name
node src/cli.ts bundle /path/to/my-harness-config --configmap my-config | kubectl apply -n rancher-harness -f -
helm install … --set 'config.existingConfigMaps={my-config}'

# or the files as values: the chart creates <release>-config
node src/cli.ts bundle /path/to/my-harness-config > config.json
helm install … -f config.json
```

From a local setup, `npm run chart:values` writes both at once to `chart.values.json` (gitignored, mode 600): the
configuration your `.env` points to as `config.files`, and your `harness.settings.json` as `settingsFile` (its local
`target` path is ignored in the cluster). Then:

```bash
helm install harness ./chart/rancher-harness -n rancher-harness --create-namespace -f chart.values.json
```

Several ConfigMaps are merged (e.g. one per team). Edits to them, in Rancher or with `kubectl apply`, restart the harness
once no run is executing; the dashboard waits and reloads. The git one is replaced from the repository on the next
`helm upgrade`. A bundle holds only what the harness reads – `harness.config.json`, its MCP servers file, every agent's
`agent.json` and `SKILL.md`, and a config-local `toolsDir` – not the repository's README, LICENSE or other files;
`--exclude <glob...>` leaves more out.

**Settings.** `--set-file settingsFile=<harness.settings.json>` sets the runner defaults (`defaultRunner`, `runners`,
`maxIterations`) and every variable of its `env` (runner logins, agent and MCP server settings);
`--set secrets.env.<KEY>=…`, `--set settings.env.<KEY>=…` and `settings.initial` set single values and win over the
file. Values set through Helm are applied on every install and upgrade – for those keys Helm wins over the cluster –
while keys saved only from the dashboard are kept. Helm 4 applies objects server-side and refuses to overwrite a value
the harness has changed since, so upgrade with `--force-conflicts` (Helm 3 and Rancher's Apps page need nothing):

```bash
helm upgrade harness oci://ghcr.io/<owner>/charts/rancher-harness --version <x.y.z> -n rancher-harness --reuse-values --force-conflicts
```

With `RANCHER_HARNESS_SETTINGS_BACKEND=kubernetes` (set by the chart), settings saved in the dashboard or with
`npm run settings -- set` are written to the settings ConfigMap or Secret – a variable a runner, agent or MCP server
declares `secret` (or whose name looks like a token or password) goes to the Secret. Edits made in Rancher reach new runs
within 15 seconds. A Role lets the pod `get`/`patch` exactly these objects and the state ConfigMap.

**Built-in agents.** Besides the agents of a configuration, the harness has agents of its own, in its
[`builtins/`](./builtins) folder – the same shape as a configuration: `agents/<name>/` holds each agent's `agent.json`
and `SKILL.md`, and `builtins.json` attaches each built-in step to a phase of every run (`after`: once the pipeline has
ended – passed or failed, and again after each rerun pass). Every pipeline runs them, and they are treated like the
configuration's agents everywhere:

- **On and off**: each has the `<AGENT>_ENABLED` setting of every agent (its card on the **Agents** page), and a run turns
  it on or off with `enabled` – the Agents selection of the New-run form, `--disable`/`--enable` of the CLI, `enabled`
  in the REST API and the MCP `startRun`; `getPipeline` lists them in `builtins`, their agents in `agents` (flagged
  `builtin`) and their defaults in `enabled`. A disabled built-in step is skipped: its agent does not start, no LLM is
  called. Rerunning a run from a step keeps the steps it turned off; `from` copies them.
- **Running**: with the run's runner, in the run's checkout, with its `SKILL.md` and output contract; it never changes
  the run's result. The run stays **running** meanwhile: it is only passed or failed – with its
  notification, callback and result – once the built-in steps are done. Cancelling then stops only them; a rerun
  stops them too, and they run again after it.
- **Shown**: in a **Builtin** column after the pipeline's steps (logs, prompt and artifact, like any step), tagged
  *builtin* in the steps table of the **Pipeline** page (last in its preview, *After the pipeline*) and on the **Agents** page; `node src/cli.ts agents` lists
  them too.
- **Reserved**: a configuration may not use their step ids and agent names.

A built-in is configuration only: the engine has no code for any of them. Besides `id`, `agent` and `phase`, a step of
`builtins.json` can declare (its `chat` names the built-in agent that replies in the [chat](#chat)):

- `state` – a document kept across runs (e.g. `MEMORY.md`). Before the agent starts, the engine puts the current one in
  the run's folder (`builtins/<step>/<file>`) and tells the agent to update it in place; when the agent succeeds, the
  engine saves it. Safeguards: an existing document is never emptied, none may exceed 64 KB, and the previous version
  is kept (`<step>__<file>.prev`). A failed agent, or the simulate runner, leaves it as it was.
- `shares: "steps"` – the document goes into the prompt of every step of the next runs (a section titled with the
  agent's name, its headings one level down), as long as the built-in is enabled for that run.
- `shareNote` – how the steps should read it, put above the document (e.g. memory's: follow the lessons unless told
  otherwise; an `Issue <url>` section only applies to that issue).

The documents are kept in the `<release>-state` ConfigMap (key `<step>__<file>`, kept across `helm upgrade`, or
`state.existingConfigMap` to survive `helm uninstall`); locally in `harness.state/` beside the settings file, or
`$RANCHER_HARNESS_STATE_DIR`. `npm run state:list`, `npm run state:show -- <step>` and `npm run state:clear [-- <step>]`
show or remove them. To move them to another harness, download them all as one JSON file – the **State** page,
**Download**, or `npm run state:export -- <file>` – and upload it there (**Upload…**, then confirm; or
`npm run state:import -- <file>`):
the documents in the file replace that harness's (their previous versions are kept as `.prev`), the others stay, and a
file with an unknown document, an empty one or one over 64 KB is refused as a whole.

*Memory* (`memory`, `state: MEMORY.md`, `shares: steps`) is the first built-in agent. Its `SKILL.md` makes it keep what
a developer would remember from a run – first what made a failing check pass (above all after a rerun), then the
user's decisions and preferences, the code's patterns and conventions, requirements of the task – leaving out file
lists, run narration and environment problems, merging with what is already there, with a section per issue. Since the
document is shared, every agent of the next runs gets it. Its **Level** setting (`MEMORY_LEVEL`, Agents page) says how
much it keeps: `1` very little (only what fixed failing checks and your explicit decisions), `2` normal, `3` (default)
complete – its `SKILL.md` reads it, like any agent setting.

**One checkout per run.** In the cluster (`workspaces.perRun`, on by default) each run works in its own `git worktree`
of the target checkout – `/data/workspace/runs/<run id>`, started from the latest default branch – instead of the shared
checkout, so runs never step on each other and the dashboard's New-run form has no target path. The config's
`target.setup` (e.g. `yarn install`) runs in it when it is created. A run's worktree is removed once the run passed
(publish the branch from the pipeline, e.g. with an agent that pushes it); a failed or cancelled run keeps it, so it can
be rerun from a card. Locally, runs keep using the target path (settings, `--target` or the New-run form).

`browserSidecar.enabled` adds a container with browsers to the pod (same network and data volume): a command runner on
`$BROWSER_SIDECAR_URL` (`http://127.0.0.1:7900`) and Chrome's DevTools endpoint on `$BROWSER_CDP_URL`
(`http://127.0.0.1:9222`), for the configuration to use (e.g. with `${BROWSER_CDP_URL:-}` in `mcp.json`). `extraEnv` adds environment variables for
the harness and its agents.

`rbac.namespaces` (none by default) lists namespaces the agents of a configuration may use, e.g. to run what they test
against: the chart creates each one and lets the harness manage Deployments, Services, Secrets, ConfigMaps and pods
there – and only there. It only gives the permission; what runs there is up to the agents. The bundled
`deploy-rancher.sh` needs `--set "rbac.namespaces={rancher-harness-test}"` for its test Rancher (a privileged pod with
its own k3s, so the namespace must allow privileged pods); for another namespace, also set
`settings.env.TEST_RANCHER_NAMESPACE`. `rbac.clusterRules`
adds cluster-wide permissions to the harness's ServiceAccount (ClusterRole rules), for what the agents of a configuration
do elsewhere in the cluster; none by default.

Environment the image and chart use – all optional, so local runs keep their defaults: `RANCHER_HARNESS_CONFIG`,
`RANCHER_HARNESS_CONFIG_BUNDLE`, `RANCHER_HARNESS_TARGET`, `RANCHER_HARNESS_HOST` (`dashboard --host`),
`RANCHER_HARNESS_ALLOWED_HOSTS` (extra accepted `Host` headers; the chart sets `*`), `RANCHER_HARNESS_SETTINGS_BACKEND` /
`_CONFIGMAP` / `_SECRET`, `RANCHER_HARNESS_STATE_CONFIGMAP` / `_DIR`, `RANCHER_HARNESS_NAMESPACE`, `RANCHER_HARNESS_RESTART_ON_CHANGE`, `RANCHER_HARNESS_WORKSPACES`
(the folder of the per-run worktrees). `GET /healthz` answers probes.

## API for other agents (REST + MCP)

Other agents and services drive the harness through its API – the same one the dashboard uses:

- **REST**: `/api/v1/…`, described by [`openapi.yaml`](./openapi.yaml) (also served at `/api/v1/openapi.yaml` and
  `/api/v1/openapi.json`). Runs take minutes, so it is asynchronous: `POST /api/v1/runs` answers `202 Accepted` with the
  run id and a `Location`; follow the run with `GET /api/v1/runs/{id}/wait?since=<cursor>` (returns, as soon as a step
  finished or the run ended – at most 240 s –, only what happened since the previous call's `cursor`: the steps that finished, questions, chat replies), `GET /api/v1/runs?status=running` (a summary of each run; `view=full` for whole states), `GET /api/v1/runs/{id}/result` (status, each step's summary and the latest artifact of
  every step in `outputs`), or the SSE stream `…/events`. Services can pass a `callbackUrl` (called with the result
  when the run ends, also after a rerun) and an `Idempotency-Key` header (a repeat returns the same run). A run's inputs
  are the config `inputs`: `GET /api/v1/config` lists them (key, label, type, `required`), `POST /api/v1/runs` takes them
  as `inputs: { <key>: <value> }`, and the served description (and the MCP `startRun` tool) has their schema.
  `POST /api/v1/runs` with `from: <run id>` starts a run again as a new run – the same inputs, prompt, runner,
  iterations and agents (built-in steps included), overridable (e.g. `enabled`) – like **Rerun** on a finished run in
  the dashboard; `rerunRun` restarts the same run from one step.
- **The run's [chat](#chat)**: `POST …/runs/{id}/chat` with `{ "text", "agent"? }` (`sendMessage`) asks the harness, or one agent, about the run
  or tells the agent what to do differently, also after the run ended. `GET …/chat/{message}/reply` (`waitForReply`) waits for the reply, and
  `GET …/chat` (`listMessages`) returns the whole chat; a caller following the run gets the replies from `…/wait` too. The dashboard marks these
  messages *via API* and does not notify you of their replies. Built-in agents that keep a document (`memory`) only take messages from the dashboard.
- **The agents' questions** ([Interrupt Mode](#interrupt-mode)): off, whatever the setting, unless the request that starts or reruns the run has
  `interruptMode: true`. `…/wait` then returns the open `questions`; answer with `POST …/runs/{id}/questions/{question}` (`answerQuestion`), or in the
  dashboard. After 30 minutes without an answer, the agent decides by itself.
- **MCP**: `POST /mcp` (streamable HTTP, stateless) exposes the operations of `openapi.yaml` marked `x-mcp-tool` as
  tools – `getPipeline`, `listRuns`, `startRun`, `waitForRun`, `getRunResult`, `cancelRun`, `rerunRun`,
  `sendMessage`, `waitForReply`, `listMessages`, `answerQuestion`, `getRunFile` – and
  a tool call is the same REST request, so the REST API and the MCP tools share one contract.

Any MCP client – a coding agent, or an AI assistant that takes its tools from MCP servers – can use the harness this way:
its MCP URL is `<harness>/mcp`.

![Rancher's AI assistant (Liz) using the harness through MCP: it asks to confirm startRun, posts the run link, then reports each step as it finishes](./image-2.png)

Without authentication of its own, the API is reached locally on localhost only, and in a cluster through Rancher's
service proxy (Rancher login or `Authorization: Bearer <Rancher API token>`) or, for clients in the cluster, through its Service.

## Connecting to an LLM

The pipeline runs each step in a coding agent CLI: GitHub Copilot CLI or Claude Code. Install one and log in once (`copilot` → `/login`, or `claude`). Then point the harness at it:

```bash
npm run setup                      # interactive: default runner, model, tokens, target repo
npm run settings                   # show the current settings (secrets hidden)
npm run settings:test              # check the CLI is installed and which credentials are set
npm run settings:test -- --live    # also send a one-line prompt through the model (uses tokens)
```

You can also do this in the dashboard: **Settings** (gear icon) has the runner and MCP server fields, plus **Check connection** and **Send test prompt**; the values agents declare are on each card of the **Agents** page.

Both the CLI and the dashboard edit `harness.settings.json`.
- **Where it lives:** in the harness folder. It's gitignored and written with mode 600. Override the path with `RANCHER_HARNESS_SETTINGS`. See [harness.settings.example.json](./harness.settings.example.json) for what each field takes.
- **What it holds:**

| Key | Meaning |
|---|---|
| `defaultRunner` | a runner of the config's `runners` (e.g. `copilot`, `claude` or `simulate`) |
| `runners.<name>.model` | Passed to the CLI through the runner's `modelArgs` (default `--model <model>`). Empty means the CLI's default. |
| `runners.<name>.extraArgs` | Extra arguments appended to the runner command |
| `env` | Variables for the agent processes. Runner settings (declared in the config's `runners.<name>.settings`, e.g. `GH_TOKEN` for Copilot, `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` for Claude) and any custom variable go to every agent. Variables declared by an agent or used by an MCP server only go to those agents (see [Agent settings and MCP servers](#agent-settings-and-mcp-servers)). |
| `target`, `maxIterations` | Defaults for `--target` and `--max-iterations` |
| `interruptMode` | `false` (default): the agents never ask you anything. `true`: they can (see [Interrupt Mode](#interrupt-mode)). A run can override it. |

- **Precedence:** CLI flags (or the New-run form) beat `harness.settings.json`, which beats `harness.config.json`. For `env`, variables already exported in your shell win over the file. The dashboard marks them "from shell".
- **Dashboard layout:** Settings is generated from the config: one card per runner (`title`, `icon`, `login` in `harness.config.json`), one row per MCP server in `mcp/mcp.json` (connect, token, used by), plus custom variables. Agent settings are on each agent's card in the **Agents** page. Nothing in the UI is specific to an agent.
- **Security:** secret values are never sent back by the API, so the UI only shows a hint such as `••••1234`. `PATH`, `NODE_OPTIONS`, `LD_*`, `DYLD_*` and `HOME` can't be set from settings.

Edit from the command line:

```bash
npm run settings -- set defaultRunner claude
npm run settings -- set runners.claude.model <model>
npm run settings -- set env.ANTHROPIC_API_KEY <key>
npm run settings -- unset env.ANTHROPIC_API_KEY
```

## CLI

The CLI is built on [Commander](https://github.com/tj/commander.js): every command has `--help` (e.g. `node src/cli.ts run --help`), and missing or invalid arguments are reported with a usage hint. All commands are also available as npm scripts. Pass flags after `--`.

| npm script | Command |
|---|---|
| `npm run harness:run -- --issue <url> [...]` | `node src/cli.ts run …`: run the pipeline |
| `npm run harness:runs` | list runs |
| `npm run harness:cancel -- <run-id>` | cancel a run |
| `npm run harness -- answer <run-id> <question-id> <answer>` | reply to an agent that asked a question (see [Interrupt Mode](#interrupt-mode)) |
| `npm run harness:rerun -- <run-id> --from <step> [--prompt <text>]` | restart a finished run from a step (see [Rerunning from a card](#rerunning-from-a-card)) |
| `npm run harness:delete -- <run-id>... [--force]` / `-- --finished` | delete runs; `--force` also deletes runs still marked running (e.g. left by a crashed process), `--finished` deletes every passed/failed/cancelled run |
| `npm run harness:list` | list agents and their skills |
| `npm run harness:install -- --target <repo>` | install skills + agent into a repo |
| `npm start` / `npm run dashboard` | build + start the dashboard on :4848 |
| `npm run demo` | simulated run + dashboard (always uses the `simulate` runner); `npm run demo -- --interrupt-mode` adds an example conversation in the chat (your replies are simulated too) |
| `npm run setup` / `settings` / `settings:test` | LLM connection, see above |
| `npm run chart:values` | `chart.values.json` for `helm install -f`: your config and settings (see [Deploying to Rancher (Helm)](#deploying-to-rancher-helm)) |
| `npm run harness -- <any command>` | the raw CLI |

```bash
node src/cli.ts run [--input <key>=<value>…] [--issue <url>] [--notes <text>] [--demo]
                    [--disable <step…>] [--enable <step…>]
                    [--runner <runner>] [--target <repo-path>]
                    [--max-iterations 3] [--interrupt-mode | --no-interrupt-mode] [--dashboard] [--verbose]
node src/cli.ts dashboard [--port 4848]      # run `npm run build` once first
node src/cli.ts runs
node src/cli.ts answer <run-id> <question-id> [<answer>] [--dismiss]
node src/cli.ts cancel <run-id>
node src/cli.ts rerun <run-id> --from <step> [--prompt <text>] [--verbose]
node src/cli.ts delete <run-id>... [--force] | --finished
node src/cli.ts agents
node src/cli.ts mcp list | login <server> | logout <server>
node src/cli.ts state list | show <step> | clear [step]   # documents kept by the built-in steps
node src/cli.ts state export [file] | import <file>      # download them / upload them to another harness
node src/cli.ts install --target <repo> [--force]
node src/cli.ts settings [show|init|set|unset|test] [--live]
node src/cli.ts prepare                       # clone the config's target.repo when the target checkout is missing
node src/cli.ts bundle [dir] [--configmap <name>] [--exclude <glob...>]   # a config folder as a ConfigMap / Helm values

# global options, before or after the command
--config <file>     pipeline config (default: $RANCHER_HARNESS_CONFIG, else ./harness.config.json)
--runs-dir <dir>    where runs are stored (default: .runs in the harness folder)
```

`install` copies a configuration into a repo, so developers can also use its agents interactively, to the targets of the
config's `install` block:

- each agent's `SKILL.md` (with the bundled tools it lists) into the `skills` folders, e.g. `.github/skills/<skill>/`
- the orchestrator agent file to the `orchestrator.targets`, e.g. `.github/agents/<name>.agent.md`
- the MCP config to `mcp`, e.g. `.mcp.json`

## Layout

A config folder (not part of the harness):

```text
harness.config.json      pipeline: steps (DAG), loop, limits, runners
agents/<name>/           an agent is only these two files (validation rejects anything else):
  SKILL.md               the agent skill (portable: Copilot CLI / Claude Code skill format)
  agent.json             title, icon, settings, MCP servers, tools, output contract (required fields)
mcp/mcp.json             MCP servers (+ `oauth` / `settings` harness fields)
```

The harness:

```text
tools/                   bundled tools any configuration's agents can list in agent.json `tools` (+ their tests):
  figma.ts               Figma REST API: node tree, styles, text, PNG/SVG exports (FIGMA_TOKEN)
  storybook.ts           the published Rancher Storybook: search components, stories, args, import paths
  browser-sidecar.ts     runs a command in the chart's browser sidecar ($BROWSER_SIDECAR_URL)
  screen-record.ts       records a browser page over CDP ($BROWSER_CDP_URL) into an animated GIF and a .webm
  ask-user.ts            asks the user a question and waits for the answer (given to every agent of a run in interrupt mode)
  deploy-rancher.sh      a Rancher to test against, created or reused (a privileged pod in the cluster, Docker locally)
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
    Questions.ts                 the questions agents ask the user and the answers, as files of the run folder
    PausableTimer.ts             the step and run timeouts, stopped while an agent waits for the user
    RunManager.ts                starts runs with the current settings, tracks/cancels/deletes them; callbacks, idempotency
    RunResult.ts                 a run's outcome for API callers (status, steps, every step's latest artifact)
    Workspaces.ts                one git worktree per run (RANCHER_HARNESS_WORKSPACES), created and removed with the run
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

## Pipeline config (`harness.config.json`)

| Key | Meaning |
|---|---|
| `steps[]` | `{ id, agent, dependsOn?, optional?, requires? }`. Each step becomes a LangGraph node. Steps whose dependencies are satisfied run in parallel. `requires`: steps this one is only useful with – when one of them is turned off for a run, this one is turned off too. The **Pipeline** page of the dashboard has a preview of them: the stages, what each step does and hands on, and what turns it off. |
| `loop` | `{ from, to, until: { field, equals }, feedbackField }`. After `from` runs, the loop gate re-runs `to` and everything downstream of it, passing along `from.artifact[feedbackField]`. Steps that depend on `from` run **once, after the loop passed** (all of them in parallel); `from` must be their only direct dependency. They don't run when the loop is exhausted. |
| `limits` | `maxIterations`, `retries` (extra attempts per step), `stepTimeoutSec`, `runTimeoutSec` |
| `runner` / `runners` | Default runner and command templates. Placeholders: `{prompt}` `{promptFile}` `{artifact}` `{markdown}` `{cwd}` `{runDir}` `{agentDir}` `{toolsDir}` `{mcpConfig}`. `title`, `icon`, `login` and `settings` (its credentials, `{ key, label, help?, secret? }`) make up its Settings card; `simulate` takes `speed` and `failFirst`. |
| `toolsDir` | The config's own tools, relative to the config; they add to the harness's [`tools/`](./tools) (a tool is looked up in `toolsDir` first). An agent's `tools` entries that are files there are listed with their path in its prompt and copied next to its skill by `install`; other entries (`git`, `gh`…) are CLIs. |
| `inputs` | The run inputs, e.g. the issue URL: `[{ key, label, type: "url" \| "urls" \| "list" \| "text", required?, placeholder?, help? }]`. They are the fields of the New-run form, set with `--input key=value` (`--issue <url>` is `--input issue=<url>`) or `inputs` in `POST /api/runs` and the MCP `startRun`; a run can't start without the `required` ones. Every agent gets all of them in its prompt. |
| `install` | Targets of `install`: `skills` (folders), `orchestrator` (`{ source, targets }`), `mcp`, `hint`. |
| `demo` | `{ title?, inputs? }` used by `run --demo` / `npm run demo`. |
| `target` | Target repo (`repo`, e.g. `rancher/rancher-ai-ui`) and local checkout (`path`, relative to the config file; overridden by `--target` or the `target` setting). `repo` is a GitHub `owner/name` or any git URL; `prepare` clones it into the path when it is missing, then runs `setup` (a command, e.g. `["yarn", "install", "--frozen-lockfile"]`) in the fresh checkout. `setup` also runs in each run's own workspace (see *One checkout per run*). |

The config is validated at load time. Validation rejects unknown agents, agent folders with files other than `agent.json` and `SKILL.md`, invalid `inputs`, MCP servers that an agent lists but `mcp/mcp.json` doesn't define, unknown dependencies, cycles, a loop whose `from` step doesn't depend on its `to` step, and an undefined default runner.

## Step contract

For every step attempt the orchestrator:

1. Builds a prompt and saves it to `.runs/<id>/prompts/<step>-<iteration>.md`. The prompt contains:
   - the task inputs
   - the upstream artifacts
   - the loop feedback, for the loop target only
   - the agent `SKILL.md`
   - the output contract
2. Runs the agent in the target repo, with the step's abort signal and timeout.
3. Reads `.runs/<id>/artifacts/<step>-<iteration>.json` and checks it:
   - **Missing file, invalid JSON or missing required fields**: the attempt fails and LangGraph's `retryPolicy` decides whether to retry.
   - **`"status": "skipped"`**: the step is marked skipped.
   - **`"status": "error"` or `"failed"`**: the attempt fails.
   - **`"status": "blocked"`** (the agent can't do its job: no access, missing credentials, tools or input): the step fails without retries, even when optional, and stops the run for a human to fix.
   - **`"status": "done"` but the artifact or report says a source could not be read** (e.g. `403`, `forbidden`, `not accessible`, `couldn't read/access/fetch`): the step completes with **access warnings**, shown as a warning icon on the card and a banner in the step detail (`warnings` in `state.json`, a `step.warning` event). The agent should have reported `blocked`; the warning makes the silent gap visible. Detection is keyword-based, so check the flagged lines.

After retries run out, an optional step is marked skipped and a required step fails the run.

## Adding an agent

1. Create `agents/<name>/SKILL.md` (frontmatter `name` and `description`) and `agent.json` (`title`, `icon`, `description`, `args` (`{ "rerunEnabled": true, "enabled": true }`), `settings` (the variables it needs, see [Agent settings and MCP servers](#agent-settings-and-mcp-servers)), `mcp` (server names from `mcp/mcp.json`), `tools` (CLIs, or bundled tools of the harness's `tools/`), `output.required`, optional `output.nonEmptyUnless`: `{ "<array field>": "<reason field>" }` rejects an empty array unless the reason is given, e.g. `{ "checksAdded": "skipReason" }`).
2. Add a step to `harness.config.json`.
3. Put any new bundled tool in the harness's `tools/` (never in the agent folder), keep it free of configuration-specific values (take them as arguments or environment variables), and list it in `tools`.

To remove an agent, delete its step from the config (and from other steps' `dependsOn` and from `loop`). Validation reports any dangling reference. The folder itself can stay.

## Chat

Every run has a chat at the right of its page, while it runs and after it ended. **Chat** in the header opens and closes
it, for each run on its own; drag its left edge to resize it.

- **Ask the harness** anything about the run – "why did this fail?", "why did you do that?", "is the tester stuck?". It
  reads the run's logs, prompts, artifacts and files, the code, the configuration and the other runs. It is told to only
  explain, and to change nothing.
- **Tag an agent** to write to that one only: type `#` and the first letters of its id, or **+** → *Tag an agent*. A
  message has at most one tag, and only that agent replies. The reply comes from a new session of the agent, which reads
  its own prompts, logs and results: an agent at work cannot be reached. What you write also goes into its prompt
  in its next iterations and reruns of the run ("do not use watchers").
- **Built-in agents** too: tell `#memory` what to remember, change or forget, and it updates the document it keeps.
- **Attach files** with **+**, or paste them with Ctrl+V (up to 10, 5 MB each).
- While an agent waits for your reply ([Interrupt Mode](#interrupt-mode)), its tag is fixed: answer it first.

Every message starts an agent with the run's runner, so it uses tokens and takes a while; **Stop** ends it. An agent has
its own settings and MCP servers only, as in a run; the harness has none. Other agents can write in it too, through the
[API](#api-for-other-agents-rest--mcp). Its messages, and the prompt and log of each reply, are in the
run's folder (`chat/`).

## Desktop notifications

**Settings → Desktop notifications** (off by default) tells you what happens while you are not looking at the dashboard:
a run that passed or failed (not one you cancelled), a question of an agent, a reply in a chat – of any run, not only the
open one. Click a notification to open its run. Turning it on asks for the browser's permission; both belong to that
browser. The dashboard must be open in a tab – a browser may check a tab in the background only once a minute – and be
served over HTTPS or from localhost.

## Interrupt Mode

Interrupt Mode is **off** by default: the agents decide by themselves and never ask you anything. Turn it **on** – in
the New-run form (for one run), in **Settings → Default Interrupt Mode** (for every run), or with `--interrupt-mode` in the CLI – and
the agents can ask you a question when only you can answer it.

- The question appears in the run's [chat](#chat), with the agent's avatar and colour. Click one of the
  suggested answers, write your own, or choose *Let the agent decide*. The run list and the agent's card show *Your turn*; the chat
  opens by itself for each question, and a click on that card or run brings you back to it.
- The agent waits for your reply, and no later step starts meanwhile. A step that was already running in parallel
  finishes its work. The time spent waiting does not count for `stepTimeoutSec` and `runTimeoutSec`.
- Your answers also go to the steps that run afterwards, and to the Memory agent.
- From a terminal: the run prints the question; reply with `node src/cli.ts answer <run-id> <question-id> "<answer>"`.
- Runs started or rerun through the [API for other agents](#api-for-other-agents-rest--mcp) (REST `/api/v1`, MCP) only have
  it when the request asks for it, whatever the setting; an agent then waits for 30 minutes at most.
- It is always off for LangGraph Studio's runs and for the built-in agents.

Any agent of any configuration can ask: the harness tells it how, and when, in its prompt – whenever something is not settled
and the answer would change the result, instead of guessing, leaving it out or only recording an open question. Its `SKILL.md`
needs nothing, but can say which doubts matter in its task (worded so that it also works with Interrupt Mode off). API of the dashboard: `POST /api/runs/:id/questions/:question` with `{ "answer": "<text>", "attachments": […] }` or `{ "dismiss": true }` (409 when
the agent is no longer waiting).

## Rerunning from a card

In the dashboard, hover a card and click its edit icon (or use `rerun --from <step>` in the CLI). The dialog lets you change the **run prompt**: the new prompt replaces the previous one, is sent to every card that reruns (as a "Developer prompt" section that takes precedence over older instructions in upstream artifacts) and is shown in the run header. Earlier prompts stay in the rerun history (header tooltip). Skills and agent files are not changed. The icon is disabled, with the reason as tooltip, when the rerun is not allowed.

- The run restarts **in the same run**. The chosen card, every card after it and any card without a result run again; the other cards keep their result. Earlier attempts stay in the card's iteration history.
- Iterations restart at 1, so the implement ⇄ test loop gets a fresh budget of `maxIterations`. Each rerun is numbered, and its prompts, logs and artifacts are named `<step>-r<rerun>-<iteration>`, so nothing from earlier attempts is overwritten.
- Restarting the loop target keeps the loop source's last failures as feedback.
- **While the run is executing**, the current work stops and the run restarts from the card. Interrupted cards are not counted as failures.
- **Turning steps off**: the harness gives every agent an `<AGENT>_ENABLED` setting (a checkbox in the agent's Settings, e.g. `TESTER_ENABLED` for `tester`; **Settings → Default agents** has them all in one list). Its default is `args.enabled` in `agent.json`, else `true`. A step whose agent is off is reported `skipped` and its agent does not start, and so are the steps that list it in their `requires` (transitively, e.g. `"requires": ["test"]` on a step that only prepares the tests); the steps after it still run, and a loop source that is off ends the loop as passed. A run can turn steps on or off: the Agents dropdown of the New-run form, `--disable <step…>` / `--enable <step…>` of the CLI, `enabled: { "<step id>": false }` in `POST /api/runs` and the MCP `startRun` (`getPipeline` returns the defaults as `enabled`). In a cluster: `--set settings.env.TESTER_ENABLED=false`.
- **`args.rerunEnabled`** in `agent.json` (default `true`) protects non-idempotent agents, for example one that pushes commits. With `false`, the run cannot restart from that agent, and no rerun can interrupt it while it runs: wait until it has finished. Cards after it can still run again in a later rerun.
- A run executing in another process (CLI, LangGraph Studio) can only be rerun from that process, or after it has finished.

API: `POST /api/runs/:id/rerun` with `{ "step": "<step id>", "prompt": "<text>" }` (409 when the rerun is not allowed).

## Configuring another Rancher project

The engine in `src/` is repo-agnostic. Everything specific to a target repo lives in its configuration, so pointing the harness at another Rancher repository (e.g. `rancher/dashboard`, an extension or a backend) needs no code changes: create a configuration repository (start from a copy of [rancher-ai-ui-harness-config](https://github.com/torchiaf/rancher-ai-ui-harness-config)) and select it with `--config <folder>/harness.config.json` or `RANCHER_HARNESS_CONFIG`. Then adapt:

1. **Pipeline config (`harness.config.json`):**
   - `name`
   - `target.repo` (e.g. `rancher/dashboard`) and `target.path` (a local clone, relative to the config file). You can also override the path per run with `--target <path>`, the `target` setting in `harness.settings.json`, or `RANCHER_HARNESS_TARGET` for LangGraph Studio.
   - `steps` (which agent each step uses, dependencies, optional steps) and `loop`, if you change step ids
2. **Agent skills (`agents/<name>/SKILL.md`).** Replace the repo-specific instructions: package paths, build, test, lint and e2e commands, conventions, reference PRs, and the CI scripts used to spawn Rancher.
3. **Agent manifests (`agents/<name>/agent.json`).** Update `title`, `description`, `settings`, `tools`, `mcp` and the `output` contract if the artifacts change. Settings and MCP servers appear in the dashboard on their own.
4. **MCP servers.** Add any new server to `mcp/mcp.json` and list it in the `mcp` of the agents that need it. Listing it in `agent.json` does not install it, and validation rejects a name that `mcp.json` doesn't define.
5. **Orchestrator agent** (only if you use `install`). Update the agent file the config's `install.orchestrator.source` points to.

To keep several projects side by side, copy the repo-specific agents under new folder names (e.g. `agents/<agent>-<project>/`) and reference them from that project's config.

Things to keep in mind:
- **An agent's name is its folder name.** If you rename a folder, update its `"agent"` value in the config steps. Validation reports unknown agents.
- **Simulate mode works with any agent**: it writes a generic artifact that meets each agent's output contract and fails the loop source for the first `failFirst` iterations.
- **Run inputs**: notes (the run prompt) and title are built in; everything else, the issue URL included, is declared in the config `inputs` (e.g. `--input <key>=<value>`). Every agent's prompt lists them all under "Run input: <label>" and in the task inputs.

## Credentials and MCP servers

Runs are unattended, so no agent ever has to open a browser. Credentials are set up once and the harness passes them to every run.

### Agent settings and MCP servers

Each agent declares what it needs in its `agent.json`, and only gets that (least privilege):

```json
{
  "mcp": ["browser"],
  "settings": [
    { "key": "SERVICE_URL", "label": "Service URL", "help": "Instance the tests run against" },
    { "key": "SERVICE_PASSWORD", "label": "Service password", "secret": true }
  ]
}
```

- **`settings`**: `{ key, label, help?, secret? }`. The dashboard shows the fields on the agent's card in the **Agents** page, with its own Save button, next to the agent's MCP servers and their status; the CLI asks for them in `npm run setup` and shows their owners in `npm run settings`. Values are saved under `env` in `harness.settings.json`. Several agents may declare the same key; they share the value.
- **`mcp`**: the MCP servers of `mcp/mcp.json` the agent uses. Each agent session gets an MCP config with only these servers.
- **MCP server variables**: the `${VAR}` references in an `mcp.json` entry belong to that server, and so to the agents that use it. An entry can describe them with a harness-only `"settings"` field (same shape as above), which is shown on the server's row and removed before the config reaches the agent. `${VAR:-default}` is different: the harness fills it in (the variable, else the default, which may be empty), it is not a setting, and it never leaves a server out – e.g. `"PLAYWRIGHT_MCP_CDP_ENDPOINT": "${BROWSER_CDP_URL:-}"` uses the chart's browser sidecar in Kubernetes and a local browser elsewhere.
- **Scoping**: a variable declared by an agent or used by an MCP server is passed only to its owners. It is also removed from the environment other agents inherit from your shell. Runner logins and custom variables (Settings → Other environment variables) are not owned, so every agent gets them.

A configuration documents what its agents and MCP servers own in its own README.

**MCP servers with OAuth.** Remote servers in the config's `mcp/mcp.json` that use OAuth are connected once, the same way rancher-ai-agent connects its MCP servers ([src/oauth/McpOAuth.ts](./src/oauth/McpOAuth.ts)):

1. **Settings → MCP servers → Connect** (or `node src/cli.ts mcp login <server>`) discovers the server's authorization server from its `401` (RFC 9728, RFC 8414) and registers the harness as a client (RFC 7591 dynamic registration).
2. You sign in once in the browser (authorization code + PKCE). The callback is `http://localhost:<port>/api/mcp/oauth/callback`.
3. The tokens are saved in `harness.oauth.json` next to the settings (mode 600, gitignored) and refreshed before they expire.
4. Every agent session gets its own MCP config with `Authorization: Bearer <token>` for the connected servers. The file is mode 600 and deleted when the agent exits.

Servers without dynamic registration (e.g. GitHub's) need a pre-registered OAuth app: add `"oauth": { "clientId": "…", "clientSecret": "${MY_SECRET}" }` to their entry in `mcp.json` (values may reference settings variables; the harness removes this field before passing the config to the agent). A server whose config references a variable that is not set (e.g. `${MY_TOKEN}`) is left out of the run, with a log line, instead of failing. `node src/cli.ts mcp list` shows every server and its status; `mcp logout <server>` forgets the tokens.

Local (stdio) servers need no sign-in.

## Runners

Runners are declared in the config's `runners` (command template, `modelArgs`, login fields). A runner named `simulate`
is the harness's built-in offline runner. The runners of [rancher-ai-ui-harness-config](https://github.com/torchiaf/rancher-ai-ui-harness-config):

| Runner | Command (+ `--model <model>` and `extraArgs` from settings) |
|---|---|
| `copilot` | `copilot -p <prompt> --allow-all-tools --allow-all-paths --add-dir <run dir> --add-dir <tools dir> --additional-mcp-config @<mcp config>` (GitHub Copilot CLI). Headless mode can't approve permission prompts: `--allow-all-paths` lets commands use any path (newer CLIs otherwise refuse e.g. `2>/dev/null`), and `--add-dir` grants write access to the run folder (artifacts) and read access to the tools folder (bundled tools). Without it the agent can't write its artifact. `--additional-mcp-config` loads the config's MCP servers with the OAuth tokens of connected servers (see [Credentials and MCP servers](#credentials-and-mcp-servers)). |
| `claude` | `claude -p <prompt> --permission-mode acceptEdits --mcp-config <mcp config>` (Claude Code) |
| `simulate` | Built in and offline. Writes a generic artifact for every agent from its output contract and fails the loop source `failFirst` times. In [Interrupt Mode](#interrupt-mode) the loop target asks two example questions and, unless you reply first, answers them in your place after a few seconds. Speed: `RANCHER_HARNESS_SIM_SPEED=0.1`. `npm run demo` uses the config `demo` block. |

If your CLI version takes the model differently, change `modelArgs` for that runner in the config's `harness.config.json` (for example `["--model", "{model}"]`). Check with `copilot --help` or `claude --help`.

## LangGraph Studio

```bash
npx @langchain/langgraph-cli dev     # serves langgraph.json → src/studio.ts:graph
```

Open the printed Studio URL and start a thread with input `{ "inputs": { "issue": "<url>" } }`. Studio runs are also saved to `.runs/studio-*`, so they show up in the dashboard.

Environment variables: `RANCHER_HARNESS_RUNNER`, `RANCHER_HARNESS_TARGET`, `RANCHER_HARNESS_CONFIG`, `RANCHER_HARNESS_RUNS`.
