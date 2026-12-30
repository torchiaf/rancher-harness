import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatLog } from './ChatLog.ts';
import { HARNESS_HOME } from '../paths.ts';
import { MAX_STATE_BYTES } from '../storage/StateStore.ts';
import type {
  Agent, ChatMessage, HarnessConfig, RunState, StepState
} from '../types.ts';

export interface ChatPromptContext {
  config: HarnessConfig;
  run: RunState;
  runDir: string;
  /** The agent that replies. */
  agent: Agent;
  message: ChatMessage;
  /** The messages before it. */
  earlier: ChatMessage[];
  /** Where to write the reply. */
  replyFile: string;
  /** The state document of a built-in agent, which it may edit when the user asks. */
  document?: { file: string; name: string };
  /** Where the documents of the built-in steps are kept. */
  stateLocation: string;
}

/** The prompt of the agent that replies to a message of a run's chat: the message, the run, and where everything is. */
export class ChatPrompt {
  static readonly EARLIER = 20;

  static build(ctx: ChatPromptContext): string {
    const {
      run, runDir, agent, message, replyFile, document
    } = ctx;

    return [
      `# Rancher Harness · ${ agent.title } · chat of run \`${ run.id }\``, '',
      ...ChatPrompt.#role(ctx), '',
      '## The message to reply to', '',
      message.text, '',
      ...ChatLog.files(runDir, message).map((f) => `- ${ f }`), '',
      ...ChatPrompt.#conversation(ctx),
      ...ChatPrompt.#run(ctx),
      ...ChatPrompt.#places(ctx),
      ...ChatPrompt.#subRuns(ctx),
      ...(document ? [
        '## Your state document', '',
        `\`${ document.file }\` (${ document.name }) – kept across runs. Edit it in place **only when the user asks you to**`,
        'remember, change or remove something; then do exactly that, keep everything else as it is, and say in your reply',
        `what you changed. It is saved when you finish. Keep it under ${ MAX_STATE_BYTES / 1024 } KB and never empty it.`, ''
      ] : []),
      '## Skill', '', agent.skill, '',
      '## Your reply (mandatory)', '',
      `Write it to \`${ replyFile }\`: the user sees only this file, as a chat message. They see it as soon as it is there: write it once, whole, as the last thing you do.`,
      '- Answer the question first, then the reasons, with the evidence you found. Say what you could not find out.',
      '- Short, in the language of the user\'s message. Simple Markdown: paragraphs, lists, `code`, code blocks, bold.',
      '- Never write passwords, tokens or keys in it, also when you find them in a file.'
    ].join('\n');
  }

  static #role({ agent, run, document }: ChatPromptContext): string[] {
    const readOnly = `Only read and explain: do not change${ document ? ' any other file' : ' files' }, the git checkout, processes, the cluster or anything on a remote. Other agents may be working there right now.`;
    const own = [...Object.values(run.steps), ...Object.values(run.builtins || {})].some((s) => s.agent === agent.name);

    return own ? [
      `You are the ${ agent.title } agent (\`${ agent.name }\`) of this run, and the user writes to you in its chat. This is a new session:`,
      'you do not remember your work, so read your prompts, logs and artifacts (below) before you speak about it. If you are',
      'running, that work goes on in another session, which does not see this message.', '',
      `Reply to the message; do not carry out the task of your skill now. ${ readOnly }`,
      'When the user asks for something about your work, say what you will do: your next iterations and reruns in this run',
      'get this message. If you will not run again by yourself, tell them to rerun the run from your card.'
    ] : [
      `You are ${ agent.title }: you answer the user's questions about this run, in its chat.`, '',
      readOnly
    ];
  }

  /**
   * The work of some steps is a run of another harness: this one only has the progress it reported. That run has a chat
   * too, where a message can be answered from its files, or reach the agent it is for.
   */
  static #subRuns({ run, agent }: ChatPromptContext): string[] {
    const started = Object.entries(run.subRuns || {});
    const own = started.filter(([step]) => run.steps[step]?.agent === agent.name);

    return started.length ? [
      '## The runs of other harnesses', '',
      'These steps have their work done by a run of another harness. Its logs, files and code are there, not here:', '',
      ...started.map(([step, { url, id }]) => `- \`${ step }\`: \`${ url.replace(/\/+$/, '') }/api/v1/runs/${ id }\``), '',
      'At that address (RUN below), with `curl`:', '',
      '- `GET RUN/result`: its status, its steps and their results;',
      '- `POST RUN/chat` with the JSON `{ "text": "…" }` asks that harness about its run; its answer is `GET RUN/chat/<id of the message>/reply`,',
      '  again while its `status` is `pending`. **When the message is about that work, ask there** before you reply: it reads the logs and',
      '  the code. Make the question complete, it sees nothing of this chat;',
      ...(own.length ? [
        '- the same with `"agent": "<the agent of one of its steps>"` (`GET RUN`, `steps.<step>.agent`) writes to that agent, and its next iterations',
        '  follow it. **When the user wants something of that work done differently, pass it on** to the agent it is for, in the user\'s words.',
        '  This is the one thing you may do besides reading. Say in your reply to whom you passed it, and that it does not change what that agent is',
        '  doing right now.'
      ] : ['- to have something done differently there, the user writes to the agent of that step in this chat, or in the chat of that run.']),
      '', 'Say what comes from there. When it does not answer, say so, and answer from what is here.', ''
    ] : [];
  }

  static #conversation({ earlier, runDir }: ChatPromptContext): string[] {
    const shown = earlier.filter((m) => m.text).slice(-ChatPrompt.EARLIER);

    return shown.length ? [
      '## The conversation so far', '',
      ...shown.flatMap((m) => [
        `- **${ m.role === 'user' ? `User${ m.agent ? ` to \`${ m.agent }\`` : '' }` : m.agent ? `\`${ m.agent }\`` : 'Harness' }** (${ m.at }): ${ ChatLog.indent(m.text) }`,
        ...ChatLog.files(runDir, m).map((f) => `  - ${ f }`)
      ]), ''
    ] : [];
  }

  static #run({ run, runDir, config }: ChatPromptContext): string[] {
    const { loop } = config;

    return [
      '## The run', '',
      `- Now: ${ new Date().toISOString() }`,
      `- Status: **${ run.status }**${ run.outcome ? ` (the pipeline ${ run.outcome.status }; the built-in steps are at work)` : '' }${ run.error ? ` – ${ run.error }` : '' }; started ${ run.startedAt || run.createdAt }${ run.finishedAt ? `, finished ${ run.finishedAt }` : '' }`,
      `- Runner: \`${ run.runner }\`${ run.model ? ` (${ run.model })` : '' }; iteration ${ run.iteration } of ${ run.limits.maxIterations }; limits: ${ run.limits.stepTimeoutSec }s per step, ${ run.limits.runTimeoutSec }s per run`,
      ...(loop ? [`- Loop: \`${ loop.to }\` ⇄ \`${ loop.from }\`, until \`${ loop.from }\` reports \`${ loop.until.field }: ${ loop.until.equals }\``] : []),
      `- Inputs: \`${ JSON.stringify(run.inputs) }\``,
      ...(run.reruns || []).map((r) => `- Rerun ${ r.pass }, from \`${ r.from }\`: ${ r.prompt?.trim() || '(same prompt)' }`), '',
      '### Steps, in order', '',
      ...Object.values(run.steps).map((s) => ChatPrompt.#step(s, runDir)),
      ...Object.values(run.builtins || {}).map((s) => ChatPrompt.#step(s, runDir)), '',
      ...(run.questions?.length ? [
        '### What the agents asked, and the answers', '',
        ...run.questions.map((q) => `- \`${ q.step }\` (${ q.status }): ${ ChatLog.indent(q.question) }${ q.answer ? `\n  **Answer:** ${ ChatLog.indent(q.answer) }` : '' }`), ''
      ] : [])
    ];
  }

  static #step(s: StepState, runDir: string): string {
    const details = [
      `iteration ${ s.iteration }`,
      ...(s.attempts > 1 ? [`attempt ${ s.attempts }`] : []),
      ...(s.startedAt ? [`started ${ s.startedAt }`] : []),
      ...(s.finishedAt ? [`finished ${ s.finishedAt }`] : []),
      ...(s.status === 'running' ? [ChatPrompt.#lastOutput(s.id, runDir)] : [])
    ];

    return [
      `- \`${ s.id }\` – agent \`${ s.agent }\` (${ s.title }): **${ s.disabled ? 'turned off' : s.status }**, ${ details.join(', ') }${ s.error || s.summary ? ` – ${ s.error || s.summary }` : '' }`,
      ...(s.history.length > 1 ? s.history.map((h) => `  - ${ h.pass ? `rerun ${ h.pass }, ` : '' }iteration ${ h.iteration }: ${ h.result || h.status }${ h.summary || h.error ? ` – ${ h.summary || h.error }` : '' }`) : [])
    ].join('\n');
  }

  /** How long ago the step's newest log grew: a silent agent may be stuck, or waiting for a long command. */
  static #lastOutput(step: string, runDir: string): string {
    const dir = path.join(runDir, 'logs');
    const times = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => new RegExp(`^${ step }-(r\\d+-)?\\d+\\.log$`).test(f)).map((f) => fs.statSync(path.join(dir, f)).mtimeMs) : [];

    return times.length ? `last log output ${ Math.round((Date.now() - Math.max(...times)) / 1000) }s ago` : 'no log output yet';
  }

  static #places({
    config, run, runDir, stateLocation
  }: ChatPromptContext): string[] {
    const readme = path.join(HARNESS_HOME, 'README.md');

    return [
      '## Where everything is', '',
      `- This run: \`${ runDir }\` – \`state.json\`, \`events.jsonl\` (every event, with times), and per step \`<step>-<iteration>\``,
      '  (`<step>-r<rerun>-<iteration>` after a rerun): `prompts/*.md` (exactly what the agent was told), `logs/*.log` (what it did),',
      '  `artifacts/*.json` and `*.md` (its result); `attachments/`, `questions/`, `chat/`.',
      `- The code it works on: \`${ run.checkout.path }\`${ fs.existsSync(run.checkout.path) ? '' : ' (removed: the run passed)' }`,
      `- The other runs: \`${ path.dirname(runDir) }\``,
      `- The pipeline and its agents (\`agents/<agent>/SKILL.md\`): \`${ config.dir || '.' }\`; the built-in agents: \`${ path.join(HARNESS_HOME, 'builtins') }\``,
      `- The harness itself: \`${ path.join(HARNESS_HOME, 'src') }\`${ fs.existsSync(readme) ? `, its documentation \`${ readme }\` and \`${ path.join(HARNESS_HOME, 'docs') }\`` : '' }`,
      `- What the built-in agents keep across runs: ${ stateLocation }`,
      `- Temporary files and caches of the agents: \`${ os.tmpdir() }\`, \`${ os.homedir() }\`; their processes: \`ps\``, ''
    ];
  }
}
