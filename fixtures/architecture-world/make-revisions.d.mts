/** Architecture world fixture repository builder. */
export const revisionNames: string[];
export const branchNames: string[];
export function makeRevisions(directory: string): {
  root: string;
  revisions: { name: string; sha: string; tree: string }[];
  branch: { name: string; sha: string; tree: string }[];
};
