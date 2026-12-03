import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RunEvent, RunState } from '../types.ts';

/**
 * Writes one run to disk. Every run is a folder, so runs survive restarts and the dashboard can follow
 * runs started by any process (CLI, CI, LangGraph Studio, a teammate's shell on a shared volume):
 *
 *   <runsDir>/<runId>/state.json      current snapshot (written atomically)
 *   <runsDir>/<runId>/events.jsonl    append-only event log
 *   <runsDir>/<runId>/artifacts/      step outputs (<step>-<iteration>.json / .md / screenshots)
 *   <runsDir>/<runId>/prompts/        exact prompts sent to the agent (<step>-<iteration>.md)
 *   <runsDir>/<runId>/logs/           raw agent output (<step>-<iteration>.log)
 *   <runsDir>/<runId>/CANCEL          created to request cancellation
 *   <runsDir>/<runId>/SUMMARY.md      final report
 */
export class RunStore {
  readonly runsDir: string;
  readonly runId: string;
  readonly dir: string;

  constructor(runsDir: string, runId: string = RunStore.newId()) {
    this.runsDir = runsDir;
    this.runId = runId;
    this.dir = path.join(runsDir, runId);
    for (const sub of ['artifacts', 'prompts', 'logs']) {
      fs.mkdirSync(path.join(this.dir, sub), { recursive: true });
    }
  }

  /** `YYYYMMDD-HHMMSS-xxxx`: sortable and unique enough for concurrent runs. */
  static newId(): string {
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

    return `${ ts }-${ crypto.randomBytes(2).toString('hex') }`;
  }

  path(...parts: string[]): string {
    return path.join(this.dir, ...parts);
  }

  writeState(state: RunState): void {
    const tmp = this.path('state.json.tmp');

    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.path('state.json'));
  }

  appendEvent(event: RunEvent): void {
    fs.appendFileSync(this.path('events.jsonl'), `${ JSON.stringify(event) }\n`);
  }

  appendLog(file: string, text: string): void {
    fs.appendFileSync(this.path('logs', file), text);
  }

  writeFile(rel: string, content: string): void {
    fs.writeFileSync(this.path(rel), content);
  }

  cancelRequested(): boolean {
    return fs.existsSync(this.path('CANCEL'));
  }

  /** Forgets a cancellation request, so a cancelled run can be resumed. */
  clearCancel(): void {
    fs.rmSync(this.path('CANCEL'), { force: true });
  }
}
