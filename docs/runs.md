# Running a pipeline

## Starting a run

**New run** in the dashboard, or `node src/cli.ts run` ([CLI](cli.md)). A run takes the inputs the configuration declares, and
optionally a prompt for every agent, attached files, a runner, and which agents take part. The dashboard follows it live: each
agent's card, and for the selected one its log, prompt and artifact. Above them: what the run is about, its other links, its prompt
and its other inputs (**Show more** opens all of a long text), the runner and the repositories it works on.

The **Pipeline** page shows what a run will do before you start one: the steps, with the repository each one's
work is for, the inputs and a preview of the graph. The inputs marked **Sub-runs only** are not in the New-run form: a harness that
starts this one for a part of its own run gives them. **Rerun** as a new run keeps them.
A column that would be empty is hidden: the **+n** at the end of the header names it.

## Turning steps off

Every agent has an `<AGENT>_ENABLED` setting, added by the harness: a checkbox in the agent's Settings, e.g. `TESTER_ENABLED` for `tester`;
**Settings → Default agents** has them all in one list. Its default is `args.enabled` in `agent.json`, else `true`.

- A step whose agent is off is reported `skipped` and its agent does not start, and so are the steps that list it in their `requires`
  (transitively, e.g. `"requires": ["test"]` on a step that only prepares the tests).
- The steps after it still run. A loop source that is off, or skips its work (e.g. your prompt asks for no tests), ends the loop as passed.
- A run can turn steps on or off: the Agents dropdown of the New-run form, `--disable <step…>` / `--enable <step…>` of the CLI,
  `enabled: { "<step id>": false }` in `POST /api/runs` and the MCP `startRun` (`getPipeline` returns the defaults as `enabled`).
- In a cluster: `--set settings.env.TESTER_ENABLED=false`.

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
- **An agent whose work is a run of another harness** asks that run before it replies, and passes on what you want done differently to
  the agent there that it is for. The arrow on its card opens that run, with its own chat.
- **Built-in agents** too: tell `#memory` what to remember, change or forget, and it updates the document it keeps.
- **While you wait**, a row above the input shows what the agent does, from its log. The reply appears as soon as it is written, a few
  seconds before the agent ends (*Finishing…*). Until then **Stop** is in the place of Send: write your next message meanwhile, and
  send it when the reply is there, or stop it first – what is already written stays.
- **Attach files** with **+**, or paste them with Ctrl+V (up to 10, 5 MB each).
- While an agent waits for your reply ([Interrupt Mode](#interrupt-mode)), its tag is fixed: answer it first.

Every message starts an agent with the run's runner, so it uses tokens and takes a while; **Stop** ends it. An agent has
its own settings and MCP servers only, as in a run; the harness has none. Other agents can write in the chat too, through
the [API](api.md). The messages, and the prompt and log of each reply, are in the run's folder (`chat/`).

## Interrupt Mode

Whom the agents of a run may ask, when something is not settled and they cannot find it out:

| Mode | |
|---|---|
| **Off** (default) | nobody: they decide by themselves |
| **Agents** | other harnesses, never you – see [Harnesses that ask each other](#harnesses-that-ask-each-other) |
| **All** | you too |

Set it in the New-run form (for one run), in **Settings → Default Interrupt Mode** (for every run), or with `--interrupt-mode
[agents|all]` in the CLI. *Agents* is offered only by a pipeline that has other harnesses do some of its work: in any other it is
the same as *Off*.

With *All*:

- The question appears in the run's [chat](#chat), with the agent's avatar and colour. Click one of the
  suggested answers, write your own, or choose *Let the agent decide*. The run list and the agent's card show *Your turn*; the chat
  opens by itself for each question, and a click on that card or run brings you back to it.
- The agent waits for your reply, and no later step starts meanwhile. A step that was already running in parallel
  finishes its work. The time spent waiting does not count for `stepTimeoutSec` and `runTimeoutSec`.
- The answers also go to the steps that run afterwards, and to the Memory agent.
- From a terminal: the run prints the question; reply with `node src/cli.ts answer <run-id> <question-id> "<answer>"`.
- Runs started or rerun through the [API for other agents](api.md) (REST `/api/v1`, MCP) only have
  it when the request asks for it, whatever the setting; an agent then waits for 30 minutes at most.
- It is always off for LangGraph Studio's runs and for the built-in agents.

Any agent of any configuration can ask: the harness tells it how, and when, in its prompt – whenever something is not settled
and the answer would change the result, instead of guessing, leaving it out or only recording an open question. Its `SKILL.md`
needs nothing, but can say which doubts matter in its task (worded so that it also works with Interrupt Mode off).

API of the dashboard: `POST /api/runs/:id/questions/:question` with `{ "answer": "<text>", "attachments": […] }` or `{ "dismiss": true }` (409 when
the agent is no longer waiting).

### Harnesses that ask each other

A run that was started by an agent of another harness can ask **that agent**, when it is started with `interruptMode: "agents"`. The
question waits in the API (`…/wait`), not for you: the dashboard shows it in the chat, without *Your turn* or a notification, and
after 30 minutes without an answer the agent decides by itself.

The agent that started it answers as its `SKILL.md` says: from what it knows, by asking another run in its [chat](#chat) – which stays
open meanwhile, so two runs can ask each other at the same time –, or by asking you, when its own run is in the mode *All*.

When you rerun such a run yourself, from its own dashboard or the CLI, its agents ask nobody: the one that answered may not be
following it any more.

## Rerunning from a card

In the dashboard, hover a card that is no longer pending and click its edit icon (or use `rerun --from <step>` in the CLI). The dialog lets you change the **run prompt**: the new prompt replaces the previous one, is sent to every card that reruns (as a "Developer prompt" section that takes precedence over older instructions in upstream artifacts) and is shown in the run header. Earlier prompts stay in the rerun history (header tooltip). Skills and agent files are not changed. The icon is disabled, with the reason as tooltip, when the rerun is not allowed.

- The run restarts **in the same run**. The chosen card, every card after it and any card without a result run again; the other cards keep their result. Earlier attempts stay in the card's iteration history.
- Iterations restart at 1, so the loop gets a fresh budget of `maxIterations`. Each rerun is numbered, and its prompts, logs and artifacts are named `<step>-r<rerun>-<iteration>`, so nothing from earlier attempts is overwritten.
- Restarting the step the loop goes back to keeps the loop source's last failures as feedback.
- **While the run is executing**, the current work stops and the run restarts from the card. Interrupted cards are not counted as failures.
- **`args.rerunEnabled`** in `agent.json` (default `true`) protects non-idempotent agents, for example one that pushes commits. With `false`, the run cannot restart from that agent, and no rerun can interrupt it while it runs: wait until it has finished. Cards after it can still run again in a later rerun.
- A run executing in another process (CLI, LangGraph Studio) can only be rerun from that process, or after it has finished.

API: `POST /api/runs/:id/rerun` with `{ "step": "<step id>", "prompt": "<text>" }` (409 when the rerun is not allowed).

## Desktop notifications

**Settings → Desktop notifications** (off by default) tells you what happens while you are not looking at the dashboard:
a run that passed or failed (not one you cancelled), a run of another harness that failed for one of its steps, a question of an agent, a reply in a chat – of any run, not only the
open one. Click a notification to open its run. Turning it on asks for the browser's permission; both belong to that
browser. The dashboard must be open in a tab – a browser may check a tab in the background only once a minute – and be
served over HTTPS or from localhost.
