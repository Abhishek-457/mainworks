import type { DashboardCounts } from '../../src/model/dashboard-snapshot';
import type { RefObject } from 'react';
import type { Work } from '../../src/model';
import type { Board } from '../groups';
import type { WorkFilter } from './work';
import type { IntegrationJob } from '../../src/coordination';
import type { Features } from '../features';

/**
 * The dashboard state every page reads and the actions it may take. The App in
 * web/main.tsx owns the state; pages under web/pages/ render one view of it each.
 */
export interface Dashboard {
  token: string; work: Work[]; status: any; counts?: DashboardCounts;
  /**
   * The board as `GET /api/board` last served it (GY-200): the Work page's groups, each item's next
   * actor and command. Null or absent until the first read answers; the page derives no groups of its own.
   */
  board?: Board | null; error: string; connected: boolean; lastUpdated: string | null;
  view: string; setView(view: string): void;
  /** The Work list's filter (GY-3600, GY-5361), kept in the URL hash and `?filter=`; null shows every open task and today's shipped ones. */
  filter: WorkFilter | null; setFilter(filter: WorkFilter | null): void;
  /** The Work list's milestone/goal filter (GY-5361), persisted in the URL hash so Back navigation restores it. */
  goalFilter?: string | null; setGoalFilter?(goal: string | null): void;
  selected: string | null; setSelected(id: string | null): void;
  /** Opens the New work item dialog; `goal` is the goal the new item is filed under (GY-5393: '+ File work here' on a feature). */
  creating: boolean; setCreating(creating: boolean, goal?: string): void;
  /** The goal the open New work item dialog files its item under; '' files it under none. */
  creatingGoal: string;
  /** The Delegate goal dialog (GY-4956): outcome, success criterion and priority, previewed before it is filed. */
  delegating: boolean; setDelegating(delegating: boolean): void;
  busy: boolean; setBusy(busy: boolean): void;
  observedAt: number; jobs: IntegrationJob[];
  query: string; setQuery(query: string): void;
  operatorAgents: any[]; events: any[];
  /** Why the operator-automation read failed, when it did; null when it answered. */
  operatorAgentsError: string | null;
  /** Which optional features have anything configured; see web/features.ts. */
  features: Features;
  editingRequirements: boolean; setEditingRequirements(value: boolean | ((value: boolean) => boolean)): void;
  /** Bumped on sign-out so a stale response never lands in a newer session. */
  sessionEpoch: RefObject<number>;
  /** With `etags`, a GET sends the ETag it last got for `path` and answers null when the server says nothing changed (304). */
  api(path: string, data?: unknown, signal?: AbortSignal, etags?: Map<string, string>): Promise<any>;
  refresh(epoch: number): Promise<void>;
  action(id: string, command: string, data?: unknown): Promise<void>;
  setError(message: string): void;
  signOut(): void;
}
