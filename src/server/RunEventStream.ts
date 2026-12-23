import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import type { ChatService } from '../chat/ChatService.ts';
import type { RunRepository } from '../storage/RunRepository.ts';

/**
 * Streams a run to the browser over Server-Sent Events:
 *  - `run-event`: each new line of events.jsonl (tailed by byte offset, so any process may be writing it)
 *  - `state`: the state.json snapshot whenever it changes
 *  - `chat`: the messages of the run's chat whenever they change
 * Works the same for runs executing in this server, in the CLI, or in LangGraph Studio.
 */
export class RunEventStream {
  static readonly POLL_MS = 300;
  static readonly PING_MS = 15_000;

  readonly #repository: RunRepository;
  readonly #id: string;
  readonly #res: Response;
  readonly #eventsFile: string;
  readonly #chat: ChatService;
  #offset = 0;
  #partial = '';
  #lastState = '';
  #lastChat = '[]';
  #timers: ReturnType<typeof setInterval>[] = [];

  constructor(repository: RunRepository, chat: ChatService, id: string, res: Response) {
    const dir = repository.runDir(id);

    if (!dir) {
      throw new Error(`invalid run id ${ id }`);
    }
    this.#repository = repository;
    this.#chat = chat;
    this.#id = id;
    this.#res = res;
    this.#eventsFile = path.join(dir, 'events.jsonl');
  }

  start(): void {
    this.#res.writeHead(200, {
      'content-type':  'text/event-stream',
      'cache-control': 'no-store',
      connection:      'keep-alive'
    });
    this.#tick();
    this.#timers = [
      setInterval(() => this.#tick(), RunEventStream.POLL_MS),
      setInterval(() => this.#res.write(': ping\n\n'), RunEventStream.PING_MS)
    ];
    this.#res.on('close', () => this.stop());
  }

  stop(): void {
    for (const t of this.#timers) {
      clearInterval(t);
    }
    this.#timers = [];
  }

  #send(event: string, data: string): void {
    this.#res.write(`event: ${ event }\ndata: ${ data }\n\n`);
  }

  #tick(): void {
    try {
      this.#sendNewEvents();
      this.#sendStateIfChanged();
      this.#sendChatIfChanged();
    } catch (e) {
      this.#send('error', JSON.stringify({ message: (e as Error).message }));
    }
  }

  #sendNewEvents(): void {
    const size = fs.existsSync(this.#eventsFile) ? fs.statSync(this.#eventsFile).size : 0;

    if (size <= this.#offset) {
      return;
    }
    const fd = fs.openSync(this.#eventsFile, 'r');
    const buf = Buffer.alloc(size - this.#offset);

    fs.readSync(fd, buf, 0, buf.length, this.#offset);
    fs.closeSync(fd);
    this.#offset = size;
    const lines = (this.#partial + buf.toString()).split('\n');

    // The last element is an incomplete line (or ''): keep it for the next read.
    this.#partial = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      this.#send('run-event', line);
    }
  }

  // Compares content, not mtime: two writes within the same timestamp tick would otherwise leave the page stale.
  #sendStateIfChanged(): void {
    const state = this.#repository.get(this.#id);
    const json = JSON.stringify(state);

    if (!state || json === this.#lastState) {
      return;
    }
    this.#lastState = json;
    this.#send('state', json);
  }

  #sendChatIfChanged(): void {
    const json = JSON.stringify(this.#chat.messages(this.#id));

    if (json !== this.#lastChat) {
      this.#lastChat = json;
      this.#send('chat', json);
    }
  }
}
