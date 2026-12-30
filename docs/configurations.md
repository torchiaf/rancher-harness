# Writing a configuration

The harness is only the engine. Everything specific to a project – the pipeline, the agents and what they know, the tools they
use – is a **configuration**: a folder, usually in its own repository. Pointing the harness at another Rancher repository, or
giving it another job there, needs no code changes.

```text
harness.config.json      pipeline: steps (DAG), loop, limits, runners
agents/<name>/           an agent is only these two files (validation rejects anything else):
  SKILL.md               the agent skill (portable: Copilot CLI / Claude Code skill format)
  agent.json             title, icon, settings, MCP servers, tools, output contract (required fields)
mcp/mcp.json             MCP servers (+ `oauth` / `settings` harness fields)
```

The harness loads `--config <file>`, else `$RANCHER_HARNESS_CONFIG`, else `harness.config.json` in the current directory; the agents
and `mcp/` are found next to that file.

## Creating one

Start from a copy of the [existing configuration](../README.md#configurations) closest to what you want – one that implements issues, or
one that reviews pull requests – and adapt:

1. **Pipeline config (`harness.config.json`):**
   - `name`, and `url`: the page its name opens in the dashboard (optional)
   - `checkout.repo` (e.g. `<owner>/<repo>`), the repository the agents work in, if they work in one, and `checkout.path` (a local clone, relative to the config file). You can also override the path per run with `--checkout <path>`, the `checkout` setting in `harness.settings.json`, or `RANCHER_HARNESS_CHECKOUT` for LangGraph Studio.
   - `steps` (which agent each step uses, dependencies, optional steps) and `loop`, if you change step ids
2. **Agent skills (`agents/<name>/SKILL.md`).** Replace the repo-specific instructions: package paths, build, test, lint and e2e commands, conventions and reference pull requests.
3. **Agent manifests (`agents/<name>/agent.json`).** Update `title`, `description`, `settings`, `tools`, `mcp` and the `output` contract if the artifacts change. Settings and MCP servers appear in the dashboard on their own.
4. **MCP servers.** Add any new server to `mcp/mcp.json` and list it in the `mcp` of the agents that need it. Listing it in `agent.json` does not install it, and validation rejects a name that `mcp.json` doesn't define.
5. **Orchestrator agent** (only if you use `install`). Update the agent file the config's `install.orchestrator.source` points to.

To keep several projects side by side, copy the repo-specific agents under new folder names (e.g. `agents/<agent>-<project>/`) and reference them from that project's config.

Things to keep in mind:
- **An agent's name is its folder name.** If you rename a folder, update its `"agent"` value in the config steps. Validation reports unknown agents.
- **Simulate mode works with any agent**: it writes a generic artifact that meets each agent's output contract and fails the loop source for the first `failFirst` iterations.
- **Run inputs**: notes (the run prompt) and title are built in; everything else, the issue URL included, is declared in the config `inputs` (e.g. `--input <key>=<value>`). Every agent's prompt lists them all under "Run input: <label>" and in the task inputs.

## `harness.config.json`

| Key | Meaning |
|---|---|
| `steps[]` | `{ id, agent, dependsOn?, target?, optional?, requires? }`. Each step becomes a LangGraph node. Steps whose dependencies are satisfied run in parallel. `requires`: steps this one is only useful with – when one of them is turned off for a run, this one is turned off too. `target`: the repository the step's work is for, if any – the one whose code it changes, or that gets its review (`owner/name`, or a git URL): the Pipeline page links it, and a run shows all those of its steps. Where the agents work is another thing: the config's `checkout`. The **Pipeline** page of the dashboard has a preview of them: the stages, what each step does and hands on, and what turns it off. |
| `loop` | `{ from, to, until: { field, equals }, feedbackField }`. After `from` runs, the loop gate re-runs `to` and everything downstream of it, passing along `from.artifact[feedbackField]`. Steps that depend on `from` run **once, after the loop passed** (all of them in parallel); `from` must be their only direct dependency. They don't run when the loop is exhausted. A `from` that is off, or reports `"status": "skipped"`, ends the loop as passed: the steps after it must check for that when it matters to them. An optional `from` that crashes does not. |
| `limits` | `maxIterations`, `retries` (extra attempts per step), `stepTimeoutSec`, `runTimeoutSec` |
| `runner` / `runners` | Default runner and command templates. Placeholders: `{prompt}` (one too long for the command line, over 127 KB, is replaced by a request to read `{promptFile}`) `{promptFile}` `{artifact}` `{markdown}` `{cwd}` `{runDir}` `{agentDir}` `{toolsDir}` `{mcpConfig}`. `title`, `icon`, `login` and `settings` (its credentials, `{ key, label, help?, secret? }`) make up its Settings card; `simulate` takes `speed` and `failFirst`. |
| `toolsDir` | The config's own tools, relative to the config; they add to the harness's [`tools/`](../tools) (a tool is looked up in `toolsDir` first). An agent's `tools` entries that are files there are listed with their path in its prompt and copied next to its skill by `install`; other entries (`git`, `gh`…) are CLIs. |
| `inputs` | The run inputs, e.g. the URL of an issue or a pull request: `[{ key, label, type: "url" \| "urls" \| "list" \| "text", required?, form?, placeholder?, help? }]`. They are the fields of the New-run form – except those with `"form": false`, which only a caller gives, e.g. another harness: a rerun as a new run keeps them. They are set with `--input key=value` (`--issue <url>` is `--input issue=<url>`) or `inputs` in `POST /api/runs` and the MCP `startRun`; a run can't start without the `required` ones, which must be in the form. `issue` is the run's main input: its URL becomes the run's title and link. It can be a pull request or any other URL; set its `label` to say what it is. The other links are shown under the title – a GitHub issue or pull request by its name (`repo#12`), any other by its `label`. Every agent gets all of them in its prompt. |
| `install` | Targets of `install`: `skills` (folders), `orchestrator` (`{ source, targets }`), `mcp`, `hint`. |
| `demo` | `{ title?, inputs? }` used by `run --demo` / `npm run demo`. |
| `name`, `url` | The name of the configuration, shown under the title of the dashboard, and the page it opens, e.g. its folder on GitHub. Without a `url`, or with an empty one, the name is not a link. |
| `checkout` | The repository the harness checks out, the agents' working directory: `repo`, and its local `path` (relative to the config file; overridden by `--checkout` or the `checkout` setting). There is one at most, however many repositories the steps work for (their `target`). A pipeline that works inside no repository – e.g. one that has other harnesses do the work – leaves it out: each run then starts in an empty folder of its own, `work/` in the run's folder, removed once the run passed. Up to 1.4.1 it was named `target`. `repo` is a GitHub `owner/name` or any git URL; `prepare` clones it into the path when it is missing, then runs `setup` (a command, e.g. `["yarn", "install", "--frozen-lockfile"]`) in the fresh checkout. `setup` also runs in each run's own workspace (see [One checkout per run](deployment.md#one-checkout-per-run)). |

The config is validated at load time. Validation rejects unknown agents, agent folders with files other than `agent.json` and `SKILL.md`, invalid `inputs`, a `url` that is not http(s), a step's `target` that is not one repository, MCP servers that an agent lists but `mcp/mcp.json` doesn't define, unknown dependencies, cycles, a loop whose `from` step doesn't depend on its `to` step, and an undefined default runner.

## Adding an agent

1. Create `agents/<name>/SKILL.md` (frontmatter `name` and `description`) and `agent.json` (`title`, `icon`, `description`, `args` (`{ "rerunEnabled": true, "enabled": true }`), `settings` (the variables it needs, see [Agent settings and MCP servers](#agent-settings-and-mcp-servers)), `mcp` (server names from `mcp/mcp.json`), `tools` (CLIs, or bundled tools of the harness's `tools/`), `output.required`, optional `output.nonEmptyUnless`: `{ "<array field>": "<reason field>" }` rejects an empty array unless the reason is given, e.g. `{ "checksAdded": "skipReason" }`).
   An agent whose work is a run of another harness is named after it and has `"type": "harness"`: the dashboard draws its card with two more cards behind it, and shows the name in the *Ref* column of the Pipeline page ([how to open that run from its card, and cancel it with this one](api.md#runs-that-start-runs)). When that run failed and this one should go on, the agent reports `"status": "done"` with `"result": "failed"`: its card then says *Failed*.
2. Add a step to `harness.config.json`.
3. Put any new bundled tool in the harness's `tools/` (never in the agent folder), keep it free of configuration-specific values (take them as arguments or environment variables), and list it in `tools`.

To remove an agent, delete its step from the config (and from other steps' `dependsOn` and from `loop`). Validation reports any dangling reference. The folder itself can stay.

## Step contract

For every step attempt the orchestrator:

1. Builds a prompt and saves it to `.runs/<id>/prompts/<step>-<iteration>.md`. The prompt contains:
   - the task inputs
   - the upstream artifacts
   - the loop feedback, only for the step the loop goes back to
   - the agent `SKILL.md`
   - the output contract
2. Runs the agent in the checkout (or the run's own folder), with the step's abort signal and timeout.
3. Reads `.runs/<id>/artifacts/<step>-<iteration>.json` and checks it:
   - **Missing file, invalid JSON or missing required fields**: the attempt fails and LangGraph's `retryPolicy` decides whether to retry.
   - **`"status": "skipped"`**: the step is marked skipped.
   - **`"status": "error"` or `"failed"`**: the attempt fails.
   - **`"status": "blocked"`** (the agent can't do its job: no access, missing credentials, tools or input): the step fails without retries, even when optional, and stops the run for a human to fix.
   - **`"status": "done"` with `"unread": ["<what> – <why>"]`** (the agent did its job, but a source it needed could not be read): the step completes with a warning, shown as an icon on the card and a banner in the step detail (`warnings` in `state.json`, a `step.warning` event). Every agent is told about it in its prompt; its `SKILL.md` needs nothing.

After retries run out, an optional step is marked skipped and a required step fails the run.

## Agent settings and MCP servers

Runs are unattended, so no agent ever has to open a browser. Credentials are set up once and the harness passes them to every run.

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

- **`settings`**: `{ key, label, help?, secret?, required?, type?, default? }`. `"type": "boolean"` is a checkbox. `"type": "steps"` chooses which agents of another harness run, its built-in ones too: `"harness"` is the key of the setting with its URL, and `"defaults"` (`{ "<step>": true|false }`) says which run while nothing is chosen, instead of what that harness does by itself. The dashboard asks that harness for the list, and it is a text while it does not answer. It is saved as `<step>=on` or `<step>=off`, separated by commas, only for what differs from that. The dashboard shows the fields on the agent's card in the **Agents** page, with its own Save button, next to the agent's MCP servers and their status; the CLI asks for them in `npm run setup` and shows their owners in `npm run settings`. Values are saved under `env` in `harness.settings.json`. Several agents may declare the same key; they share the value.
- **`mcp`**: the MCP servers of `mcp/mcp.json` the agent uses. Each agent session gets an MCP config with only these servers.
- **MCP server variables**: the `${VAR}` references in an `mcp.json` entry belong to that server, and so to the agents that use it. An entry can describe them with a harness-only `"settings"` field (same shape as above), which is shown on the server's row and removed before the config reaches the agent. `${VAR:-default}` is different: the harness fills it in (the variable, else the default, which may be empty), it is not a setting, and it never leaves a server out – e.g. `"PLAYWRIGHT_MCP_CDP_ENDPOINT": "${BROWSER_CDP_URL:-}"` uses the chart's browser sidecar in Kubernetes and a local browser elsewhere.
- **Scoping**: a variable declared by an agent or used by an MCP server is passed only to its owners. It is also removed from the environment other agents inherit from your shell. Runner logins and custom variables (Settings → Other environment variables) are not owned, so every agent gets them.

A configuration documents what its agents and MCP servers own in its own README.

### MCP servers with OAuth

Remote servers in the config's `mcp/mcp.json` that use OAuth are connected once ([src/oauth/McpOAuth.ts](../src/oauth/McpOAuth.ts)):

1. **Settings → MCP servers → Connect** (or `node src/cli.ts mcp login <server>`) discovers the server's authorization server from its `401` (RFC 9728, RFC 8414) and registers the harness as a client (RFC 7591 dynamic registration).
2. You sign in once in the browser (authorization code + PKCE). The callback is `http://localhost:<port>/api/mcp/oauth/callback`.
3. The tokens are saved in `harness.oauth.json` next to the settings (mode 600, gitignored) and refreshed before they expire.
4. Every agent session gets its own MCP config with `Authorization: Bearer <token>` for the connected servers. The file is mode 600 and deleted when the agent exits.

Servers without dynamic registration (e.g. GitHub's) need a pre-registered OAuth app: add `"oauth": { "clientId": "…", "clientSecret": "${MY_SECRET}" }` to their entry in `mcp.json` (values may reference settings variables; the harness removes this field before passing the config to the agent). A server whose config references a variable that is not set (e.g. `${MY_TOKEN}`) is left out of the run, with a log line, instead of failing. `node src/cli.ts mcp list` shows every server and its status; `mcp logout <server>` forgets the tokens.

Local (stdio) servers need no sign-in.

## Bundled tools

Any configuration's agents can list these in their `agent.json` `tools`; they are part of the harness, in [`tools/`](../tools):

| Tool | What it does |
|---|---|
| `figma.ts` | Figma REST API: node tree, styles, text, PNG/SVG exports (`FIGMA_TOKEN`) |
| `browser-sidecar.ts` | runs a command in the chart's browser sidecar (`$BROWSER_SIDECAR_URL`) |
| `screen-record.ts` | records a browser page over CDP (`$BROWSER_CDP_URL`) into an MP4 video |
| `ask-user.ts` | asks a question – to the user, or to the harness that started the run – and waits for the answer (given to every agent of a run in [Interrupt Mode](runs.md#interrupt-mode)) |
| `deploy-rancher.sh` | a Rancher to test against, created or reused (a privileged pod in the cluster, Docker locally) |

A configuration adds its own with `toolsDir`: a tool that knows about one product or repository belongs there.

## Runners

Runners are declared in the config's `runners` (command template, `modelArgs`, login fields). A runner named `simulate`
is the harness's built-in offline runner. The ones the existing configurations declare:

| Runner | Command (+ `--model <model>` and `extraArgs` from settings) |
|---|---|
| `copilot` | `copilot -p <prompt> --allow-all-tools --allow-all-paths --add-dir <run dir> --add-dir <tools dir> --additional-mcp-config @<mcp config>` (GitHub Copilot CLI). Headless mode can't approve permission prompts: `--allow-all-paths` lets commands use any path (newer CLIs otherwise refuse e.g. `2>/dev/null`), and `--add-dir` grants write access to the run folder (artifacts) and read access to the tools folder (bundled tools). Without it the agent can't write its artifact. `--additional-mcp-config` loads the config's MCP servers with the OAuth tokens of connected servers (see [Agent settings and MCP servers](#agent-settings-and-mcp-servers)). |
| `claude` | `claude -p <prompt> --permission-mode acceptEdits --mcp-config <mcp config>` (Claude Code) |
| `simulate` | Built in and offline. Writes a generic artifact for every agent from its output contract and fails the loop source `failFirst` times. In [Interrupt Mode](runs.md#interrupt-mode) the step the loop goes back to asks two example questions and, unless you reply first, answers them in your place after a few seconds. Speed: `RANCHER_HARNESS_SIM_SPEED=0.1`. `npm run demo` uses the config `demo` block. |

If your CLI version takes the model differently, change `modelArgs` for that runner in the config's `harness.config.json` (for example `["--model", "{model}"]`). Check with `copilot --help` or `claude --help`.
