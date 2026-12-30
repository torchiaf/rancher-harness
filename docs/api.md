# API for other agents (REST + MCP)

Other agents and services drive the harness through its API – the same one the dashboard uses.

Without authentication of its own, it is reached locally on localhost only, and in a cluster through Rancher's service
proxy (Rancher login or `Authorization: Bearer <Rancher API token>`) or, for clients in the cluster, through its Service.

## REST

`/api/v1/…`, described by [`openapi.yaml`](../openapi.yaml), also served at `/api/v1/openapi.yaml` and `/api/v1/openapi.json`.
Runs take minutes, so it is asynchronous:

| Call | What it does |
|---|---|
| `GET /api/v1/config` | the pipeline: its name, the repositories it works on (`repos`; `checkout` is the one that is the agents' working directory, if any), its steps, with the repository each one's work is for (`target`), agents and run inputs (key, label, type, `required`; `form: false`: only for a harness that starts the run as a part of its own) |
| `POST /api/v1/runs` | starts a run with `inputs: { <key>: <value> }`; answers `202 Accepted` with the run id and a `Location` |
| `GET /api/v1/runs/{id}/wait?since=<cursor>` | follows it: returns as soon as something happened or the run ended – at most 240 s –, with only what is new since the previous call's `cursor`: the steps that finished, questions, chat replies |
| `GET /api/v1/runs?status=running` | a summary of each run; `view=full` for whole states |
| `GET /api/v1/runs/{id}/result` | the status, each step's status and summary (and its `result` when the status does not say it: `fail` of a check, `failed` when its run in another harness failed) and the latest artifact of every step in `outputs` |
| `GET /api/v1/runs/{id}/events` | everything as it happens (SSE) |

- **For services**: a `callbackUrl` is called with the result when the run ends, also after a rerun; an `Idempotency-Key` header
  makes a repeated request return the same run.
- **Again as a new run**: `POST /api/v1/runs` with `from: <run id>` takes the same inputs, prompt, runner, iterations and agents
  (built-in steps included), overridable (e.g. `enabled`) – like **Rerun** on a finished run in the dashboard. `rerunRun` restarts
  the same run from one step.
- **The served description** (and the MCP `startRun` tool) has the schema of the configuration's inputs.

## Runs that start runs

An agent of one harness can start a run of another: through MCP, or with a tool that calls the REST API. When that tool records the
run in its own run's folder, in a file of its own, `<run folder>/subruns/<name>.json`:

```json
{ "url": "http://the-other-harness", "id": "<run id>" }
```

then:

- **Cancelling the run cancels that one too.** The timeline says so, also when the other harness could not be reached and its run
  may still be going. When the run *fails*, the runs it started go on: a rerun may pick them up.
- **The card of the step opens it**, when `<name>` is the id of the step that started it (of several, name the others `<step>-2`…). An address inside the cluster
  (`http://<service>.<namespace>.svc…`) opens through Rancher's service proxy, like this dashboard.
- **The chat reaches it**: the agents that reply know where that run is. A question about its work is asked there, and what you write to
  the agent of that step is passed on to the agent it is for ([Chat](runs.md#chat)).

## The chat of a run

`POST …/runs/{id}/chat` with `{ "text", "agent"? }` (`sendMessage`) writes in the run's [chat](runs.md#chat): it asks the harness, or one
agent, about the run, or tells the agent what to do differently – also after the run ended.
`GET …/chat/{message}/reply` (`waitForReply`) waits for the reply, and `GET …/chat` (`listMessages`) returns the whole chat; a caller
following the run gets the replies from `…/wait` too.

The dashboard marks these messages *via API* and does not notify you of their replies. Built-in agents that keep a document
(`memory`) only take messages from the dashboard.

## The agents' questions

[Interrupt Mode](runs.md#interrupt-mode) is off, whatever the setting, unless the request that starts or reruns the run has an
`interruptMode`:

- `"all"`: a user answers, through the caller or in the dashboard;
- `"agents"`: the caller answers by itself. The dashboard then asks nobody, and the run's chat stays open.

(`true` and `false`, of versions up to 2.0.1, are `all` and `off`.) `…/wait` then returns the open `questions`; answer with
`POST …/runs/{id}/questions/{question}` (`answerQuestion`). After 30 minutes without an answer, the agent decides by itself.

## MCP

`POST /mcp` (streamable HTTP, stateless) exposes the operations of `openapi.yaml` marked `x-mcp-tool` as tools – `getPipeline`,
`listRuns`, `startRun`, `waitForRun`, `getRunResult`, `cancelRun`, `rerunRun`, `sendMessage`, `waitForReply`, `listMessages`,
`answerQuestion`, `getRunFile`. A tool call is the same REST request, so the REST API and the MCP tools share one contract.

Any MCP client – a coding agent, or an AI assistant that takes its tools from MCP servers – can use the harness this way:
its MCP URL is `<harness>/mcp`. [rancher-harness-ai-agent](https://github.com/torchiaf/rancher-harness-ai-agent) makes it an agent of
Rancher's AI assistant, Liz:

![Rancher's AI assistant (Liz) using the harness through MCP: it asks to confirm startRun, posts the run link, then reports each step as it finishes](images/assistant.png)
