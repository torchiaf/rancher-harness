#!/usr/bin/env node
// Asks the user of the run a question and waits for the answer. The harness gives it to every agent of a run that is
// in interrupt mode (see docs/runs.md "Interrupt Mode"): no need to list it in agent.json `tools`.
//
//   node ask-user.ts ask [--option <text>]... <<'EOF'   ask (the question on stdin, so the shell never expands it), then
//   …                                                   wait and print the answer
//   node ask-user.ts wait <id>                          keep waiting for the answer to a question already asked
//
// Shell tools of agent CLIs cut commands off (often at 10 minutes): before that, it returns saying how to keep waiting.
// Environment, set by the harness: RANCHER_HARNESS_QUESTIONS (folder), RANCHER_HARNESS_ASKER; optional:
// RANCHER_HARNESS_ASK_WAIT_SEC (default 540).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Questions } from '../src/pipeline/Questions.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options:          {
    option: {
      type:     'string',
      multiple: true
    }
  }
});
const [command, arg] = positionals;
const dir = process.env.RANCHER_HARNESS_QUESTIONS;

async function main(): Promise<void> {
  if (!dir) {
    console.log('Nobody can answer: interrupt mode is off for this run. Decide yourself, and record the open question in your output.');

    return;
  }
  const questions = new Questions(dir);
  let id: string;

  if (command === 'ask') {
    id = questions.ask(process.env.RANCHER_HARNESS_ASKER || '', arg || fs.readFileSync(0, 'utf8'), values.option);
    console.log(`Asked the user (question ${ id }). Waiting for the answer…`);
  } else if (command === 'wait' && arg && questions.get(arg)) {
    id = arg;
  } else {
    throw new Error(command === 'wait' ? `unknown question "${ arg || '' }"` : 'usage: ask [--option <text>]... <<\'EOF\' … EOF | wait <id>');
  }
  const reply = await questions.wait(id, { timeoutMs: Number(process.env.RANCHER_HARNESS_ASK_WAIT_SEC || 540) * 1000 });

  if (!reply) {
    console.log(`No answer yet, the user may still be reading. Keep waiting, do not decide without them:\n  node ${ process.argv[1] } wait ${ id }`);
  } else if (reply.dismissed) {
    console.log('The user leaves this to you: decide yourself, and say in your output what you decided and why.');
  } else {
    console.log([`The user answered:\n${ reply.answer }`, ...(reply.attachments || []).map((f) => `Attached file ${ f.name }: ${ path.join(dir, '..', f.path) }`)].join('\n'));
  }
}

main().catch((err: Error) => {
  console.error(`✖ ${ err.message }`);
  process.exitCode = 1;
});
