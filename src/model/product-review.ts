import type { Work } from './work.js';
/** `could-not-run` (GY-3331): the reviewer's own environment failed — no URL, no CLI, no browser tool, an unreachable app — so nobody judged the feature; it is retried on another reviewer and never returns the item to its worker. */
export const productVerdicts = ['approved', 'changes-requested', 'rejected', 'could-not-run'] as const;
export type ProductVerdict = typeof productVerdicts[number];

/** One product review, bound to the exact head (and its merge base) the session judged. */
export interface ProductReview {
  sha: string; baseSha: string;
  /** GY-5068: the main commit the head was merged onto before it was built and walked. */
  mainSha?: string;
  verdict: ProductVerdict;
  reviewer: string;
  /** The reviewer's whole verdict body: the findings of a change request, the reason for a reject. */
  findings: string;
  /** The screenshots the reviewer captured, as the verdict named them (paths or URLs). */
  screenshots: string[];
  at: string;
}

declare module './work.js' {
  interface Work {
    /** GY-2989: the standing product review of a user-facing feature, replaced by each fresh verdict. */
    productReview?: ProductReview | null;
  }
  interface Observation {
    /** The paths that changed between the standing product review's head and this head, when the observer read them; without it a new head is reviewed afresh. */
    headDelta?: string[];
  }
}

/** Whether a head's changed paths touch the dashboard: every page's shell, components, styles and pages live under web/. */
export const touchesWeb = (files?: readonly string[]) => !!files?.some(file => file.startsWith('web/'));

/** The control plane's routes: the API a dashboard page reads (src/server/routes.ts assembles them). */
export const pageApiPaths = ['src/server/routes.ts', 'src/server/routes'];
export const touchesPageApi = (files?: readonly string[]) => !!files?.some(file => pageApiPaths.some(path => file === path || file.startsWith(`${path}/`)));
/**
 * GY-5103: a head whose pages or their API changed is served on the install's own data — its
 * repository checkout and a snapshot of its database — so the review sees the pages as the owner
 * does, never on an empty database.
 */
export const changesPages = (files?: readonly string[]) => touchesWeb(files) || touchesPageApi(files);

/**
 * Who owes one: any head that changes a file under web/ (GY-4790) — the dashboard, whatever the
 * item's type, because a bug or a chore breaks a page as a feature does — and a feature a user can
 * see, which carries an `e2e:` proof (GY-3037). The head's files are the control plane's own
 * observation of it; a head it has not read owes nothing until it does.
 */
export function needsProductReview(work: Pick<Work, 'type' | 'criteria' | 'observation'>): boolean {
  return touchesWeb(work.observation?.files) || (work.type === 'feature' && work.criteria.some(criterion => criterion.proofs.some(proof => proof.startsWith('e2e:'))));
}

export const short = (sha: string) => sha.slice(0, 12);

const productGlobCache = new Map<string, RegExp>();
/** One anchored glob over path segments (`web/**` names the tree; `web/*` its own files). */
export function productGlob(glob: string): RegExp {
  let compiled = productGlobCache.get(glob);
  if (!compiled) {
    const source = (glob.endsWith('/') ? `${glob}**` : glob).split(/(\*\*\/?|\*|\?)/)
      .map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
    productGlobCache.set(glob, compiled = new RegExp(`^(?:${source})$`));
  }
  return compiled;
}
