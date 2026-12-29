import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AttachmentInput, RunAttachment, RunEvent, RunState } from '../types.ts';

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * Writes one run to disk. Every run is a folder, so runs survive restarts and the dashboard can follow
 * runs started by any process (CLI, CI, LangGraph Studio, a teammate's shell on a shared volume):
 *
 *   <runsDir>/<runId>/state.json      current snapshot (written atomically)
 *   <runsDir>/<runId>/events.jsonl    append-only event log
 *   <runsDir>/<runId>/artifacts/      step outputs (<step>-<iteration>.json / .md / screenshots)
 *   <runsDir>/<runId>/prompts/        exact prompts sent to the agent (<step>-<iteration>.md)
 *   <runsDir>/<runId>/logs/           raw agent output (<step>-<iteration>.log)
 *   <runsDir>/<runId>/questions/      what the agents asked the user (<id>.json) and the replies (<id>.answer.json)
 *   <runsDir>/<runId>/chat/           the chat's messages (messages.json), and the prompt, log and text of each reply
 *   <runsDir>/<runId>/subruns/        the runs of other harnesses its agents started (see SubRuns)
 *   <runsDir>/<runId>/CANCEL          created to request cancellation
 *   <runsDir>/<runId>/HEARTBEAT       touched every few seconds by the process executing the run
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
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
      .replace('T', '-');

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

  /** Saves base64-encoded prompt attachments under `<runDir>/attachments/` with safe, collision-free filenames. */
  saveAttachments(files: AttachmentInput[]): RunAttachment[] {
    if (!files.length) {
      return [];
    }
    if (files.length > MAX_ATTACHMENTS) {
      throw new Error(`at most ${ MAX_ATTACHMENTS } files may be attached`);
    }
    const dir = this.path('attachments');

    fs.mkdirSync(dir, { recursive: true });
    const saved: RunAttachment[] = [];

    for (const f of files) {
      const rawName = path.basename(String(f.name || '').trim()).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
      const base = rawName || 'attachment';
      const buf = Buffer.from(f.content, 'base64');

      if (buf.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(`attachment "${ base }" exceeds the ${ Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024) } MB limit`);
      }
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      let file = base;

      for (let n = 2; fs.existsSync(path.join(dir, file)); n++) {
        file = `${ stem }-${ n }${ ext }`;
      }
      fs.writeFileSync(path.join(dir, file), buf);
      saved.push({
        name: f.name.trim() || file,
        path: `attachments/${ file }`,
        size: buf.length,
        ...(f.type ? { type: f.type } : {})
      });
    }

    return saved;
  }

  /** Tells readers (any process) that the run is still being executed: see RunRepository's interrupted runs. */
  heartbeat(): void {
    try {
      fs.writeFileSync(this.path('HEARTBEAT'), new Date().toISOString());
    } catch {
      // Called from a timer: a failed write (e.g. a full disk) must not crash the harness. Readers then see the run as
      // interrupted, which a full disk makes true soon anyway.
    }
  }

  cancelRequested(): boolean {
    return fs.existsSync(this.path('CANCEL'));
  }

  /** Forgets a cancellation request, so a cancelled run can be resumed. */
  clearCancel(): void {
    fs.rmSync(this.path('CANCEL'), { force: true });
  }
}
