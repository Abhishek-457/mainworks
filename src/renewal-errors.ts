// Concern: classifying failed lease renewals and control-plane calls, and retrying them through a restart (moved from session-watch.ts, GY-5413).
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { submittedEpochCode, unknownWorkCode } from './model/refusal.js';
import { setting } from './setting.js';

export const errorText = (error: unknown, max = 300) => (error instanceof Error ? error.message : String(error)).slice(0, max);
export const retryWait = (attempt: number, remainingMs: number, retryMs = 1000, retryMaxMs = 10_000) => Math.min(retryMs * 2 ** attempt, retryMaxMs, remainingMs);

function errorPayload(error: object): Record<string, unknown> | null {
  const body = (error as { body?: unknown }).body;
  if (body && typeof body === 'object') return body as Record<string, unknown>;
  if (!(error instanceof Error)) return null;
  try { const parsed = JSON.parse(error.message); return parsed && typeof parsed === 'object' ? parsed : null; } catch { return null; }
}

/** Whether a failed renewal is a connection error, timeout, unanswered race or 5xx (control plane unreachable or restarting). */
export function unreachableRenewalFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object' || definiteRenewalRefusal(error)) return false;
  const { status, unanswered, code, name } = error as { status?: unknown; unanswered?: unknown; code?: unknown; name?: unknown };
  // GY-5083: hung renewals (AbortSignal timeout / attempt-bound unanswered) are the same outage as fetch failed.
  if (unanswered === true) return true;
  if (typeof status === 'number') return status >= 500;
  if (typeof code === 'string' && /^ECONN(RESET|REFUSED|ABORTED)|^ETIMEDOUT$|^EPIPE$|^E(HOST|NET)UNREACH$|^EAI_AGAIN$/.test(code)) return true;
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (error instanceof TypeError || error instanceof SyntaxError) return true;
  return error instanceof Error && /Control plane unreachable|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|aborted due to timeout|operation was aborted/i.test(error.message);
}

/** Whether a failed renewal is a definite server refusal (409, unknown-work 404, or definite flag). */
export function definiteRenewalRefusal(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { confirmedRefusal, status, definite } = error as { confirmedRefusal?: unknown; status?: unknown; definite?: unknown };
  if (definite === true) return true;
  if (status === 404) return confirmedRefusal === true && errorPayload(error)?.code === unknownWorkCode;
  if (typeof status === 'number') return status === 409;
  return confirmedRefusal === true;
}

/** Whether a definite renewal refusal says this epoch's lease ended when its submission landed (GY-4532). */
export function submittedRenewalRefusal(error: unknown): boolean {
  if (!definiteRenewalRefusal(error)) return false;
  const payload = errorPayload(error as object);
  if (payload?.code === submittedEpochCode) return true;
  const text = typeof payload?.error === 'string' ? payload.error : error instanceof Error ? error.message : '';
  return text.includes('ended when') && text.includes('was submitted');
}

/** Remaining server-recorded renewal fault grace in ms, or null for any other failure (GY-558). */
export function renewalGraceMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const grace = ((error as { renewalFault?: { graceUntil?: string; now?: string } }).renewalFault ?? errorPayload(error)?.renewalFault) as { graceUntil?: string; now?: string } | undefined;
  const ms = Date.parse(grace?.graceUntil ?? '') - Date.parse(grace?.now ?? '');
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Whether a failed control-plane call is transient and retried through a restart (GY-1506). */
export function transientControlPlaneFailure(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { confirmedRefusal, definite, status } = error as { confirmedRefusal?: unknown; definite?: unknown; status?: unknown };
  if (definite === true || confirmedRefusal === true) return false;
  if (typeof status === 'number') return status !== 409 && status >= 400;
  return error instanceof TypeError || error instanceof SyntaxError || ['TimeoutError', 'AbortError'].includes((error as Error).name);
}

/** Retry one control-plane call with backoff until `until` passes on transient failures (GY-1506). */
export async function throughRestart<T>(call: () => Promise<T>, until: number, options: { retryMs?: number; retryMaxMs?: number } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); }
    catch (error) {
      const wait = retryWait(attempt, until - performance.now(), options.retryMs, options.retryMaxMs);
      if (!transientControlPlaneFailure(error) || wait <= 0) throw error;
      console.error(`Mainworks control plane is unavailable (${errorText(error)}); retrying in ${Math.round(wait)} ms.`);
      await delay(wait);
    }
  }
}

type ControlPlaneApi = (path: string, data?: unknown, requestId?: string) => Promise<any>;

/** Wraps `api` so each call retries through a restart while keeping one idempotency key (GY-1506). */
export function restartTolerantApi(api: ControlPlaneApi, until: () => number, options: { retryMs?: number; retryMaxMs?: number } = {}): ControlPlaneApi {
  return (path, data, requestId = setting('REQUEST_ID') ?? randomUUID()) => throughRestart(() => api(path, data, requestId), until(), options);
}
