# Built-in agents

Besides the agents of a configuration, the harness has agents of its own, in its
[`builtins/`](../builtins) folder – the same shape as a configuration: `agents/<name>/` holds each agent's `agent.json`
and `SKILL.md`, and `builtins.json` attaches each built-in step to a phase of every run (`after`: once the pipeline has
ended – passed or failed, and again after each rerun pass). Every pipeline runs them, and they are treated like the
configuration's agents everywhere:

- **On and off**: each has the `<AGENT>_ENABLED` setting of every agent (its card on the **Agents** page), and a run turns
  it on or off with `enabled` – the Agents selection of the New-run form, `--disable`/`--enable` of the CLI, `enabled`
  in the REST API and the MCP `startRun`; `getPipeline` lists them in `builtins`, their agents in `agents` (flagged
  `builtin`) and their defaults in `enabled`. A disabled built-in step is skipped: its agent does not start, no LLM is
  called. Rerunning a run from a step keeps the steps it turned off; `from` copies them. A harness that starts runs of another one
  chooses its built-in agents too, with a setting of type `steps` ([configurations.md](configurations.md#agent-settings-and-mcp-servers)).
- **Running**: with the run's runner, in the run's working directory, with its `SKILL.md` and output contract; it never changes
  the run's result. The run stays **running** meanwhile: it is only passed or failed – with its
  notification, callback and result – once the built-in steps are done. Cancelling then stops only them; a rerun
  stops them too, and they run again after it.
- **Shown**: in a **Builtin** column after the pipeline's steps (logs, prompt and artifact, like any step), marked
  in the *Built-in* column of the **Pipeline** page (last in its preview, *After the pipeline*), tagged *builtin* on the **Agents** page; `node src/cli.ts agents` lists
  them too.
- **Reserved**: a configuration may not use their step ids and agent names.

## Memory

*Memory* (`memory`, `state: MEMORY.md`, `shares: steps`) is the first built-in agent. Its `SKILL.md` makes it keep what
a developer would remember from a run – first what made a failing check pass (above all after a rerun), then the
user's decisions and preferences, the code's patterns and conventions, requirements of the task – leaving out file
lists, run narration and environment problems, merging with what is already there, with a section per issue. Since the
document is shared, every agent of the next runs gets it. Its **Level** setting (`MEMORY_LEVEL`, Agents page) says how
much it keeps: `1` very little (only what fixed failing checks and your explicit decisions), `2` normal, `3` (default)
complete – its `SKILL.md` reads it, like any agent setting.

## The documents they keep

The documents are kept in the `<release>-state` ConfigMap (key `<step>__<file>`, kept across `helm upgrade`, or
`state.existingConfigMap` to survive `helm uninstall`); locally in `harness.state/` beside the settings file, or
`$RANCHER_HARNESS_STATE_DIR`. `npm run state:list`, `npm run state:show -- <step>` and `npm run state:clear [-- <step>]`
show or remove them. To move them to another harness, download them all as one JSON file – the **State** page,
**Download**, or `npm run state:export -- <file>` – and upload it there (**Upload…**, then confirm; or
`npm run state:import -- <file>`):
the documents in the file replace that harness's (their previous versions are kept as `.prev`), the others stay, and a
file with an unknown document, an empty one or one over 64 KB is refused as a whole.

## Declaring one

A built-in is configuration only: the engine has no code for any of them. Besides `id`, `agent` and `phase`, a step of
`builtins.json` can declare (its `chat` names the built-in agent that replies in the [chat](runs.md#chat)):

- `state` – a document kept across runs (e.g. `MEMORY.md`). Before the agent starts, the engine puts the current one in
  the run's folder (`builtins/<step>/<file>`) and tells the agent to update it in place; when the agent succeeds, the
  engine saves it. Safeguards: an existing document is never emptied, none may exceed 64 KB, and the previous version
  is kept (`<step>__<file>.prev`). A failed agent, or the simulate runner, leaves it as it was.
- `shares: "steps"` – the document goes into the prompt of every step of the next runs (a section titled with the
  agent's name, its headings one level down), as long as the built-in is enabled for that run.
- `shareNote` – how the steps should read it, put above the document (e.g. memory's: follow the lessons unless told
  otherwise; an `Issue <url>` section only applies to that issue).
