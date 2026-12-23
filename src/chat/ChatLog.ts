import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../types.ts';

/** The messages of a run's chat, in its folder (`chat/messages.json`), next to the prompt, log and text of each reply. */
export class ChatLog {
  readonly dir: string;

  constructor(runDir: string) {
    this.dir = path.join(runDir, 'chat');
  }

  path(file: string): string {
    return path.join(this.dir, file);
  }

  messages(): ChatMessage[] {
    try {
      return JSON.parse(fs.readFileSync(this.path('messages.json'), 'utf8')) as ChatMessage[];
    } catch {
      return [];
    }
  }

  save(messages: ChatMessage[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.path('messages.json.tmp'), JSON.stringify(messages, null, 2));
    fs.renameSync(this.path('messages.json.tmp'), this.path('messages.json'));
  }

  /** What the user wrote to an agent, with its replies, for its next prompts. */
  static toldTo(runDir: string, agent: string, heading: string): string[] {
    const messages = new ChatLog(runDir).messages();
    const told = messages.filter((m) => m.role === 'user' && m.agent === agent);

    return told.length ? [
      `${ heading } What the user wrote to you in the chat of this run`, '',
      'Follow what they ask for; the later message wins. Your replies, from another session, are there for context.', '',
      ...told.flatMap((m) => {
        const reply = messages.find((r) => r.replyTo === m.id)?.text;

        return [
          `- **User:** ${ ChatLog.indent(m.text) }`,
          ...ChatLog.files(runDir, m).map((f) => `  - ${ f }`),
          ...(reply ? [`  - **You replied:** ${ ChatLog.indent(reply.length > 1000 ? `${ reply.slice(0, 1000) }…` : reply) }`] : [])
        ];
      }), ''
    ] : [];
  }

  static files(runDir: string, { attachments = [] }: Pick<ChatMessage, 'attachments'>): string[] {
    return attachments.map((f) => `Attached file \`${ f.name }\`: \`${ path.join(runDir, f.path) }\``);
  }

  static indent(text: string): string {
    return text.replace(/\n/g, '\n  ');
  }
}
