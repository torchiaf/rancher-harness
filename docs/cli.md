# CLI

The CLI is built on [Commander](https://github.com/tj/commander.js): every command has `--help` (e.g. `node src/cli.ts run --help`), and missing or invalid arguments are reported with a usage hint. All commands are also available as npm scripts. Pass flags after `--`.

| npm script | Command |
|---|---|
| `npm run harness:run -- --issue <url> [...]` | `node src/cli.ts run …`: run the pipeline |
| `npm run harness:runs` | list runs |
| `npm run harness:cancel -- <run-id>` | cancel a run |
| `npm run harness -- answer <run-id> <question-id> <answer>` | reply to an agent that asked a question (see [Interrupt Mode](runs.md#interrupt-mode)) |
| `npm run harness:rerun -- <run-id> --from <step> [--prompt <text>]` | restart a finished run from a step (see [Rerunning from a card](runs.md#rerunning-from-a-card)) |
| `npm run harness:delete -- <run-id>... [--force]` / `-- --finished` | delete runs; `--force` also deletes runs still marked running (e.g. left by a crashed process), `--finished` deletes every passed/failed/cancelled run |
| `npm run harness:list` | list agents and their skills |
| `npm run harness:install -- --target <repo>` | install skills + agent into a repo |
| `npm start` / `npm run dashboard` | build + start the dashboard on :4848 |
| `npm run demo` | simulated run + dashboard (always uses the `simulate` runner); `npm run demo -- --interrupt-mode` adds an example conversation in the chat (your replies are simulated too) |
| `npm run setup` / `settings` / `settings:test` | the [LLM connection](settings.md) |
| `npm run chart:values` | `chart.values.json` for `helm install -f`: your config and settings (see [Deploying to Rancher](deployment.md)) |
| `npm run harness -- <any command>` | the raw CLI |

```bash
node src/cli.ts run [--input <key>=<value>…] [--issue <url>] [--notes <text>] [--demo]
                    [--disable <step…>] [--enable <step…>]
                    [--runner <runner>] [--checkout <path>]
                    [--max-iterations 3] [--interrupt-mode [agents|all] | --no-interrupt-mode] [--dashboard] [--verbose]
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
node src/cli.ts prepare                       # clone the config's checkout.repo when it is missing; nothing to do without a `checkout`
node src/cli.ts bundle [dir] [--configmap <name>] [--exclude <glob...>]   # a config folder as a ConfigMap / Helm values

# global options, before or after the command
--config <file>     pipeline config (default: $RANCHER_HARNESS_CONFIG, else ./harness.config.json)
--runs-dir <dir>    where runs are stored (default: .runs in the harness folder)
```

## `install`

`install` copies a configuration into a repo, so developers can also use its agents interactively, to the targets of the
config's `install` block:

- each agent's `SKILL.md` (with the bundled tools it lists) into the `skills` folders, e.g. `.github/skills/<skill>/`
- the orchestrator agent file to the `orchestrator.targets`, e.g. `.github/agents/<name>.agent.md`
- the MCP config to `mcp`, e.g. `.mcp.json`
