// Concern: launch-fault classification and the account start-failure log.
import { readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { MasterConfig } from './profiles.js';
import { atomicPrivateWrite } from '../private-file.js';
import { errorHeadAndTail } from '../hosts.js';
import { runtimeSessionId } from '../model/token-costs.js';

export interface AccountStartFailure { account: string; kind: string; reason: string; at: string }
const accountStartFailureSchema = z.object({ kind: z.string().min(1).max(40), failures: z.number().int().min(1), reason: z.string().min(1).max(500), at: z.string() }).strict();
const accountStartFailureLogSchema = z.object({ version: z.literal(1), accounts: z.record(z.string(), accountStartFailureSchema).default({}) }).strict();
export type AccountStartFailures = z.infer<typeof accountStartFailureLogSchema>['accounts'];
export const accountStartFailurePath = (config: Pick<MasterConfig, 'credentialFile'>) =>
  resolve(dirname(config.credentialFile), `${basename(config.credentialFile).replace(/\.token$/, '')}.start-failures.json`);
export async function readAccountStartFailures(config: Pick<MasterConfig, 'credentialFile'>): Promise<AccountStartFailures> {
  try { return accountStartFailureLogSchema.parse(JSON.parse(await readFile(accountStartFailurePath(config), 'utf8'))).accounts; }
  catch { return {}; }
}
export async function recordAccountStartFailure(config: Pick<MasterConfig, 'credentialFile'>, account: string, kind: string, reason: string, now = Date.now()) {
  const log = await readAccountStartFailures(config);
  log[account] = { kind: kind.slice(0, 40), failures: (log[account]?.failures ?? 0) + 1, reason: reason.slice(0, 500), at: new Date(now).toISOString() };
  await atomicPrivateWrite(accountStartFailurePath(config), { version: 1, accounts: log });
  return log[account];
}
export async function clearAccountStartFailures(config: Pick<MasterConfig, 'credentialFile'>, account: string) {
  const log = await readAccountStartFailures(config);
  if (!log[account]) return;
  delete log[account];
  await atomicPrivateWrite(accountStartFailurePath(config), { version: 1, accounts: log });
}
export const describeStartFailures = (failures: readonly AccountStartFailure[], launchedOn: string | null) =>
  `${failures.map(failure => `${failure.account} failed to start: ${failure.reason}`).join('; ')}; launched on ${launchedOn ?? 'no named account'}`;

export type RemoteLaunchFaultStep = 'ssh' | 'transfer' | 'container-boot';
const remoteLaunchStepLabels: Record<RemoteLaunchFaultStep, string> = {
  ssh: 'SSH',
  transfer: 'commit or image transfer',
  'container-boot': 'container boot',
};
export interface RemoteLaunchFault { step: RemoteLaunchFaultStep; stepLabel: string; detail: string; cooldownReason: string }
export class RemoteLaunchFaultError extends Error {
  constructor(
    readonly host: string,
    readonly step: RemoteLaunchFaultStep,
    readonly stepLabel: string,
    readonly cooldownReason: string,
    readonly epoch: number,
    readonly cool = true,
  ) {
    super(`remote Builder launch on ${host} failed during ${stepLabel}: ${cooldownReason}`);
  }
}
/** GY-5076: classify pre-start remote transport, transfer or container-boot failures; post-start agent failures return null. */
export function classifyRemoteLaunchFault(output: string): RemoteLaunchFault | null {
  if (!output.trim()) return null;
  if (runtimeSessionId(output) || output.includes('\u001emainworks-started')) return null;
  const cleaned = output
    .split('\n')
    // GY-5513: a commit bundle the Lead could not make is the Lead's step, not the host's.
    .filter(line => !/^Preparing \S+: sending this commit and any test image it lacks\s*$|^could not bundle the commits of /.test(line.trim()))
    .join('\n')
    .trim();
  if (!cleaned) return null;
  let step: RemoteLaunchFaultStep | null = null;
  if (/\b(?:receive-pack|receive-image|prepare-run|need-image|git bundle|bundle transfer|commit transfer|image transfer|image load|image send|warm image|docker save|docker load|no byte progress|pack-objects|unpack-objects|unbundle)\b/i.test(cleaned)) {
    step = 'transfer';
  } else if (/before the agent started|wrote no output before startup timeout|before writing any output|\brun-session\b|docker:\s*Error|docker run|OCI runtime|container boot|container start|Cannot connect to the Docker daemon|unable to find image|No such image|CreateDiff|overlayfs|starting container process|helper Docker launch/i.test(cleaned)) {
    step = 'container-boot';
  } else if (/\bssh:|ssh_exchange_identification|kex_exchange_identification|Permission denied \(publickey|Host key verification failed|Could not resolve hostname|Connection refused|Connection reset|Connection timed out|No route to host|ControlPath|ControlMaster|mux_client|ssh exited 255|\bSSH\b[^\n]*(?:fail|error|refused|reset|timed?\s*out|closed|dropped)/i.test(cleaned)) {
    step = 'ssh';
  }
  if (!step) return null;
  const stepLabel = remoteLaunchStepLabels[step];
  const detail = errorHeadAndTail(cleaned, 300).replace(/\s+/g, ' ');
  return { step, stepLabel, detail, cooldownReason: `${stepLabel} failed: ${detail}` };
}
