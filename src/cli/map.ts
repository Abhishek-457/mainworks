import { parseArgs } from 'node:util';
import { defineCommands } from './registry.js';
import type { KnowledgeCard } from '../architecture/knowledge.js';

/**
 * GY-5113: `mainworks map [PATH|NAME]` reads the knowledge base the Map shows (GET /api/architecture/card):
 * what a file's component is for, what it depends on and what uses it, each link with the line it is
 * observed at. With no argument it prints one line per component.
 */
export const mapCommands = defineCommands([{
  name: 'map',
  help: [
    '  map [PATH|NAME] [--json]',
    '                                Print what a file\'s component is for and what uses it; with no argument, one line per component',
  ],
  async run(context) {
    const { values, positionals } = parseArgs({
      args: context.rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const query = positionals.join(' ').trim();
    const params = new URLSearchParams();
    if (query) params.set('query', query);
    // A refusal reaches the terminal as its one line, not the JSON body it travelled in.
    const reply = await context.api(`architecture/card${params.size ? `?${params}` : ''}`).catch((error: Error) => {
      let message = error.message;
      try { const body = JSON.parse(message) as { error?: unknown }; if (typeof body?.error === 'string') message = body.error; } catch { /* not a refusal body */ }
      throw new Error(message);
    }) as KnowledgeCard | { digest: string };
    if (values.json) return context.print(reply);
    if ('component' in reply) {
      const { formatKnowledgeCard } = await import('../architecture/knowledge.js');
      return void process.stdout.write(formatKnowledgeCard(reply));
    }
    process.stdout.write(`${reply.digest}\n`);
  },
}]);
