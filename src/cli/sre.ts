import { parseArgs } from 'node:util';
import { defineCommands } from './registry.js';
import type { Work } from '../model.js';

/**
 * GY-5230: the install SRE's upstream fault reporting command. Authenticates against this
 * install's control plane to verify the SRE role, redacts title, description and reason through
 * `redactUpstreamFault`, and submits once through `upstreamFiler`.
 */
export const sreCommands = defineCommands([
  {
    name: 'sre',
    help: [
      '  sre report-fault TITLE DESCRIPTION [--reason TEXT]',
      '                                File one anonymised Mainworks fault upstream through the install\'s upstream peer (SRE role only)',
    ],
    async run(context) {
      if (context.id !== 'report-fault') throw new Error('Use mainworks sre report-fault TITLE DESCRIPTION [--reason TEXT]');
      const { values, positionals } = parseArgs({
        args: context.args,
        options: { reason: { type: 'string' } },
        allowPositionals: true,
      });
      const [rawTitle, rawDescription, ...extra] = positionals;
      const title = rawTitle?.trim() ?? '';
      const description = rawDescription?.trim() ?? '';
      if (!title || !description || extra.length) throw new Error('Use mainworks sre report-fault TITLE DESCRIPTION [--reason TEXT]');
      const reason = values.reason?.trim() || 'Filed by the install SRE';

      const status = await context.api('status') as { actor?: { id?: string; role?: string }; hosts?: { host?: string; login?: string }[] };
      if (status?.actor?.role !== 'sre') throw new Error('Only an identity with the SRE role may report an upstream fault');

      const [{ loadMasterConfig }, { redactUpstreamFault, sreFaultItem, upstreamFiler }] = await Promise.all([
        import('../master/config.js'),
        import('../daemon/control-plane.js'),
      ]);
      const config = await loadMasterConfig(context.repositoryRoot());
      if (!config.upstream) throw new Error('No upstream install is configured (upstream in master.json); configure an upstream peer on this install first');

      const work = await context.api('work').catch(() => []) as Pick<Work, 'key' | 'title'>[];
      const hosts = Array.isArray(status.hosts)
        ? status.hosts.filter((entry): entry is { host: string; login?: string } => Boolean(entry && typeof entry.host === 'string'))
        : [];
      const redact = (text: string) => redactUpstreamFault(text, config, Array.isArray(work) ? work : [], hosts);
      const item = sreFaultItem({
        title: redact(title),
        description: redact(description),
        reason: redact(reason),
      });
      const filed = await upstreamFiler(config.upstream)(item, item.faultKey);
      context.print({ key: filed.key ?? null, faultKey: item.faultKey, title: item.title });
    },
  },
]);
