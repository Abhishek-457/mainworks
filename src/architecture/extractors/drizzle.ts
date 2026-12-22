import type { AccessFact, Extractor } from '../units.js';

// Drizzle: `const outbox = pgTable('outbox', …)` defines a table; db.insert/update/delete/from(outbox) accesses it.
const operations: Record<string, AccessFact['op']> = { insert: 'insert', update: 'write', delete: 'write', from: 'read' };
export const drizzle: Extractor = {
  name: 'drizzle',
  source: text => {
    if (!text.includes('pgTable') && !/\.(insert|update|delete|from)\(/.test(text)) return {};
    const lines = text.split('\n');
    const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
    const tables = [...text.matchAll(/^[ \t]*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*pgTable\(\s*(['"`])(\w+)\2/gm)].map(match => {
      const line = lineOf(match.index);
      return { name: match[3]!, variable: match[1]!, line, text: lines[line - 1]!.trim() };
    });
    const access = [...text.matchAll(/\.(insert|update|delete|from)\(\s*(\w+)\s*\)/g)].map(match => {
      const line = lineOf(match.index);
      return { variable: match[2]!, op: operations[match[1]!]!, line, text: lines[line - 1]!.trim() };
    });
    return { tables, access };
  },
};
