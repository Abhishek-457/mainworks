import { z } from 'zod';
import { deliveryModes, deploymentAdapters } from '../model/delivery-policy.js';
import { integrationBranchName, projectDeliveryShape } from './project-applications.js';
import { applicationProblems } from '../model/project-applications.js';
/** One classified check: its name, the command that runs it when one is known, and why it sits where it does. */
export const gateCheckSchema = z.object({
  check: z.string().trim().min(1).max(100),
  command: z.string().max(500).nullable(),
  source: z.enum(['script', 'workflow', 'framework']),
  paths: z.array(z.string().min(1)).optional(),
  selection: z.object({
    command: z.string().min(1),
    pattern: z.string().min(1),
    durations: z.string().min(1).optional(),
  }).strict().optional(),
  /** GY-3209: Compose services the trial starts beside the check, one project, reached at MAINWORKS_SERVICE_<SERVICE>_HOST and _PORT. */
  services: z.array(z.object({
    file: z.string().trim().min(1).max(300),
    service: z.string().trim().min(1).max(100),
    port: z.number().int().min(1).max(65535),
  }).strict()).min(1).max(8).refine(services => new Set(services.map(entry => entry.file)).size === 1, 'every service of a check comes from one Compose file').optional(),
  reason: z.string().max(300),
}).strict();

export const mergeGateSchema = z.object({
  /** Required on every pull request: build, typecheck, lint and fast unit checks only. */
  preMerge: z.array(gateCheckSchema).max(20),
  /** Run once per release candidate against its pinned SHA, never as a pull-request requirement. */
  perCandidate: z.array(gateCheckSchema).max(20),
}).strict();

const cron = z.string().trim().regex(/^\S+(?: \S+){4}$/, 'candidateSchedule is a five-field cron expression, or null for on-demand candidates only');

/** Per-branch deploy target (GY-5368): command run when that branch advances, with an optional live/preview URL. */
export const branchDeployTargetSchema = z.object({
  command: z.string().trim().min(1).max(1000),
  url: z.string().trim().url().max(500).refine(url => /^https?:/.test(url), 'A branch deploy URL is an http or https URL').nullable().optional(),
}).strict();

export const deliveryPolicySchema = z.object({
  mode: z.enum(deliveryModes),
  mergeGate: mergeGateSchema,
  /** When the candidate workflow cuts main's tip; null cuts on demand (workflow_dispatch) only. */
  candidateSchedule: cron.nullable(),
  // The retired Railway adapter (GY-3204): Railway deploys from git on its own, so a committed
  // `adapter: "railway"` reads as the command adapter and a committed `project` is ignored.
  deploy: z.preprocess(deploy => {
    if (!deploy || typeof deploy !== 'object') return deploy;
    const { project: _, ...rest } = deploy as Record<string, unknown>;
    return rest.adapter === 'railway' ? { ...rest, adapter: 'command' } : rest;
  }, z.object({
    adapter: z.enum(deploymentAdapters).default('command'),
    /** Command adapter only: the command that deploys $MAINWORKS_CANDIDATE_SHA to UAT, and to production. Never guessed. */
    uat: z.string().trim().min(1).max(1000).nullable().default(null),
    production: z.string().trim().min(1).max(1000).nullable().default(null),
    /** GY-5368: per-branch deploy targets (branch name → { command, url? }), run when each branch advances. */
    branches: z.record(integrationBranchName, branchDeployTargetSchema).optional(),
  }).strict()),
  ...projectDeliveryShape,
}).strict().superRefine((policy, context) => {
  for (const message of applicationProblems(policy)) context.addIssue({ code: 'custom', path: ['cases'], message });
});
