# Rancher Harness

An AI harness for building **Rancher**: it runs pipelines of specialised AI agents, each inside a coding agent CLI
(GitHub Copilot CLI, Claude Code…), and shows every run live in a dashboard. It is built on LangGraph.js and runs
locally or in a Rancher cluster.

What a pipeline does is up to its **configuration**: implement an issue, review a pull request, or any other job you can
split between agents. The harness is only the engine, with nothing in it about a specific project.

```mermaid
flowchart LR
  C["Configuration<br/>pipeline · agents · MCP servers"] --> H
  I["Run inputs<br/>e.g. the URL of an issue or a pull request"] --> H
  H["Rancher Harness<br/>runs the steps, checks each result,<br/>loops until it is good"] --> A["Agents<br/>in a coding agent CLI"]
  A --> H
  H --> D["Dashboard · CLI · REST API · MCP"]
```

- **Pipelines** – steps run in order or in parallel, retry, and can loop until a check passes.
- **Checked results** – every agent hands on a structured result, validated before the next step reads it.
- **You stay in control** – chat with a run, let the agents ask you questions, change the prompt and rerun from any step.
- **Least privilege** – each agent gets only the credentials and MCP servers it declares.
- **Memory** – a built-in agent keeps what each run taught, for the next ones.
- **Open to other agents** – every run can be started and followed through REST and MCP.

![The dashboard during a run: the pipeline graph with a card for each agent](docs/images/run.png)

*An example run, with a configuration that implements GitHub issues.*

## Quick start

You need Node.js ≥ 22.18.

```bash
npm install
npm run build
```

**Try it** without an LLM or a configuration: this simulates a run of a small example pipeline and opens the dashboard on
http://localhost:4848.

```bash
node src/cli.ts run --config test/fixtures/pipeline/harness.config.json --runner simulate \
  --issue https://github.com/rancher/dashboard/issues/1 --dashboard
```

**Use it** with a [configuration](#configurations):

```bash
git clone https://github.com/<owner>/<my-harness-config> ../my-harness-config
echo "RANCHER_HARNESS_CONFIG=$PWD/../my-harness-config/harness.config.json" > .env   # gitignored; shell variables win
npm run setup            # choose the agent CLI, model and credentials
npm start                # the dashboard, on http://localhost:4848
```

Then click **New run**. The configuration's README says which credentials its agents need.

## Configurations

A configuration is a folder, usually a repository of its own: `harness.config.json` (the pipeline), a `SKILL.md` and an
`agent.json` for each agent, and the MCP servers. These exist already:

| Configuration | What its pipeline does |
|---|---|
| [rancher-ai-ui-harness-config](https://github.com/torchiaf/rancher-ai-ui-harness-config) | implements issues of `rancher/rancher-ai-ui` |
| [rancher-dashboard-reviewer-harness-config](https://github.com/torchiaf/rancher-dashboard-reviewer-harness-config) | reviews pull requests of `rancher/dashboard` |
| [rancher-ai-agent-reviewer-harness-config](https://github.com/torchiaf/rancher-ai-agent-reviewer-harness-config) | reviews pull requests of `rancher/rancher-ai-agent` |
| [rancher-shell-adapter-harness-config](https://github.com/torchiaf/rancher-shell-adapter-harness-config) | adapts the Rancher shell for extensions (a mock for now) |

To write yours, see [Writing a configuration](docs/configurations.md).

## Documentation

| | |
|---|---|
| [Writing a configuration](docs/configurations.md) | the pipeline, agents, step contract, MCP servers, bundled tools, runners |
| [Settings](docs/settings.md) | connecting to an LLM, credentials, defaults |
| [Running a pipeline](docs/runs.md) | turning steps off, chat, Interrupt Mode, reruns, notifications |
| [Built-in agents](docs/builtin-agents.md) | Memory, and the documents kept across runs |
| [CLI](docs/cli.md) | every command |
| [API for other agents](docs/api.md) | REST and MCP |
| [Deploying to Rancher](docs/deployment.md) | the Helm chart |
| [Developing the harness](docs/development.md) | tests, dashboard, source layout, LangGraph Studio |

## License

[Apache-2.0](LICENSE)
