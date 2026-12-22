import type { AccessFact, Extractor } from '../units.js';

// SQL strings: CREATE TABLE defines a table; INSERT INTO, UPDATE, DELETE FROM, FROM and JOIN access one; FOR UPDATE SKIP LOCKED polls it.
const operations: Record<string, AccessFact['op']> = { INSERT: 'insert', UPDATE: 'write', DELETE: 'write', FROM: 'read', JOIN: 'read' };
export const sql: Extractor = {
  name: 'sql',
  files: path => path.endsWith('.sql'),
  source: text => {
    const lines = text.split('\n');
    const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
    const tables = [...text.matchAll(/\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?\s*\(/gi)].map(match => {
      const line = lineOf(match.index);
      return { name: match[1]!, line, text: lines[line - 1]!.trim() };
    });
    const access = [...text.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+"?(\w+)"?/g)].map(match => {
      const line = lineOf(match.index);
      const polls = /\bSKIP\s+LOCKED\b/.test(lines.slice(line - 1, line + 3).join(' '));
      return { table: match[2]!, op: match[1] === 'FROM' && polls ? 'poll' as const : operations[match[1]!.split(/\s/)[0]!]!, line, text: lines[line - 1]!.trim() };
    });
    return { tables, access };
  },
};
