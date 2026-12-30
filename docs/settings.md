# Settings and connecting to an LLM

The pipeline runs each step in a coding agent CLI: for example GitHub Copilot CLI or Claude Code, whichever [runners](configurations.md#runners) the configuration declares. Install one and log in once (`copilot` → `/login`, or `claude`). Then point the harness at it:

```bash
npm run setup                      # interactive: default runner, model, tokens, checkout
npm run settings                   # show the current settings (secrets hidden)
npm run settings:test              # check the CLI is installed and which credentials are set
npm run settings:test -- --live    # also send a one-line prompt through the model (uses tokens)
```

You can also do this in the dashboard: **Settings** (gear icon) has the runner and MCP server fields, plus **Check connection** and **Send test prompt**; the values agents declare are on each card of the **Agents** page.

## The settings file

Both the CLI and the dashboard edit `harness.settings.json`.

- **Where it lives:** in the harness folder. It's gitignored and written with mode 600. Override the path with `RANCHER_HARNESS_SETTINGS`. See [harness.settings.example.json](../harness.settings.example.json) for what each field takes.
- **What it holds:**

| Key | Meaning |
|---|---|
| `defaultRunner` | a runner of the config's `runners` (e.g. `copilot`, `claude` or `simulate`) |
| `runners.<name>.model` | Passed to the CLI through the runner's `modelArgs` (default `--model <model>`). Empty means the CLI's default. |
| `runners.<name>.extraArgs` | Extra arguments appended to the runner command |
| `env` | Variables for the agent processes. Runner settings (declared in the config's `runners.<name>.settings`, e.g. `GH_TOKEN` for Copilot, `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` for Claude) and any custom variable go to every agent. Variables declared by an agent or used by an MCP server only go to those agents (see [Agent settings and MCP servers](configurations.md#agent-settings-and-mcp-servers)). |
| `checkout`, `maxIterations` | Defaults for `--checkout` and `--max-iterations` |
| `interruptMode` | Whom the agents may ask: `off` (default), nobody; `agents`, other harnesses; `all`, you too (see [Interrupt Mode](runs.md#interrupt-mode)). A run can override it. |

- **Precedence:** CLI flags (or the New-run form) beat `harness.settings.json`, which beats `harness.config.json`. For `env`, from the strongest: a variable of the shell that started the harness (`API=… npm start`), the file, the harness's `.env`, the default. A shell variable is marked "from shell" in the dashboard: a change there has no effect on it.
- **Dashboard layout:** Settings is generated from the config: one card per runner (`title`, `icon`, `login` in `harness.config.json`), one row per MCP server in `mcp/mcp.json` (connect, token, used by), plus custom variables. Agent settings are on each agent's card in the **Agents** page. Nothing in the UI is specific to an agent.
- **Security:** secret values are never sent back by the API, so the UI only shows a hint such as `••••1234`. `PATH`, `NODE_OPTIONS`, `LD_*`, `DYLD_*` and `HOME` can't be set from settings.

## From the command line

```bash
npm run settings -- set defaultRunner claude
npm run settings -- set runners.claude.model <model>
npm run settings -- set env.ANTHROPIC_API_KEY <key>
npm run settings -- unset env.ANTHROPIC_API_KEY
```
