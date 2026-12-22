/**
 * GY-5617: the items a live install's Tests list names, as the review measured them (2.28 MB over 670 cases): items whose
 * criteria name cases, a smoke-like case (`ids[0]`) named by 580 of them and a create-work-item-like one (`ids[1]`) by 753,
 * every item naming one more case, and 1,222 manual proofs, each criterion and title in the words an item takes.
 */
export const listItems = 1400, manualProofs = 1222;
const vocabulary = ['the', 'owner', 'opens', 'page', 'reads', 'every', 'item', 'case', 'merge', 'release', 'served', 'fold', 'shows', 'count', 'runs', 'without', 'loading', 'line', 'phone', 'desktop'];
const words = (seed: number, length: number) => { let text = ''; for (let n = seed; text.length < length; n = (n * 7 + 3) % 9973) text += `${vocabulary[n % vocabulary.length]} `; return text.slice(0, length).trim(); };
/** Item `n` as the owner files it through the create command, naming cases of `ids`. */
export function listItem(ids: readonly string[], n: number) {
  const other = ids[2 + n % (ids.length - 2)]!, named = n < 580 ? ids[0]! : n < 1333 ? ids[1]! : other;
  return { title: `Item ${n}: ${words(n, 70)}`, why: words(n + 1, 120), simplest: words(n + 2, 80), description: words(n + 3, 400), type: 'feature', priority: 1,
    criteria: [{ id: 'AC-1', text: `With ${n} seeded items ${words(n + 4, 230)}`, proofs: [...new Set([`e2e:${named}`, `e2e:${other}`])] },
      ...(n < manualProofs ? [{ id: 'AC-2', text: `The owner walks item ${n}: ${words(n + 5, 230)}`, proofs: [`manual:owner-walk/item-${n}-reads-its-page`] }] : [])] };
}
