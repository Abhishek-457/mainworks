import { execFileSync } from 'node:child_process';
import { defineCommands } from './registry.js';
import { setting } from '../setting.js';
import { investigatorReadOnlyArgs, runInvestigator, type InvestigatorCandidate } from '../investigator.js';

/**
 * GY-3530 / GY-4033 / GY-4206 / GY-4336: one throwaway read-only investigator on the item head.
 * When a host coordinator is polling the control plane, `ask` delegates to it so the investigator
 * runs outside a Builder's bwrap confinement with the investigator account's own login home and a
 * writable run directory; otherwise it runs locally with the same environment setup.
 */
function resolveAskHead(head: string): string {
  if (head !== 'HEAD') return head;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() || head;
  } catch {
    return head;
  }
}

/**
 * GY-5867: a diagnostic failure on main names, in its description, the full verified commit it failed on.
 * Without a candidate, ask reads that commit rather than the workspace branch or the caller's HEAD.
 */
function diagnosticCommit(work: { title?: string; description?: string | null }): string | null {
  if (!work.title?.startsWith('Diagnostic failure on main: ')) return null;
  return /\bverified commit ([0-9a-f]{40})\b/.exec(work.description ?? '')?.[1] ?? null;
}

export const askCommands = defineCommands([{
  name: 'ask',
  scope: 'work',
  help: ['  ask GY-N QUESTION            One read-only investigator answers on the item head; the answer is noted on the item'],
  async run({ args, api, print, individualHostId }, work) {
    const question = args.join(' ').trim();
    if (!question) throw new Error('Use ask GY-N QUESTION');
    // Precedence: the candidate, then a diagnostic failure's verified commit, then the workspace branch, then the caller's HEAD.
    const head = resolveAskHead(work.candidate?.sha ?? diagnosticCommit(work) ?? work.workspaces?.at(-1)?.branch ?? 'HEAD');
    const explicitKind = setting('ASK_RUNTIME') ?? null;
    const bound = Number(setting('ASK_TIMEOUT_SECONDS') ?? 600);
    if (explicitKind && !(explicitKind in investigatorReadOnlyArgs)) {
      throw new Error(`MAINWORKS_ASK_RUNTIME must be one of ${Object.keys(investigatorReadOnlyArgs).join(', ')}`);
    }
    const host = individualHostId();

    const delegated = await api(`work/${encodeURIComponent(work.id)}/ask`, {
      question,
      head,
      host,
      ...(explicitKind ? { explicitKind } : {}),
      ...(Number.isFinite(bound) && bound > 0 ? { boundSeconds: Math.round(bound) } : {}),
    }).catch((error: Error & { status?: number }) => (error?.status === 404 ? { delegated: false } : Promise.reject(error)));
    // GY-5113: a local investigator starts with the same repository digest the delegated job carries.
    const knowledgeDigest = delegated?.knowledgeDigest ?? null;
    if (delegated?.delegated) {
      const { delegated: _ignored, ...recorded } = delegated;
      return print(recorded);
    }

    let registryError: string | null = null;
    const registered: InvestigatorCandidate[] = await api(`agent-registry/investigator?host=${encodeURIComponent(host)}`)
      .then((body: any) => Array.isArray(body?.candidates) ? body.candidates : [])
      .catch((error: unknown) => {
        registryError = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
        return [];
      });
    const note = await runInvestigator({
      work: { key: work.key, title: work.title },
      head,
      question,
      knowledgeDigest,
      candidates: registered,
      registryError,
      explicitKind,
      boundSeconds: bound,
    });
    return print(await api(`work/${encodeURIComponent(work.id)}/note`, { question, head, ...note }));
  },
}]);
