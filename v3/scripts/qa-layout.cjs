#!/usr/bin/node
// Bounded, privacy-safe layout observations for interactive QA briefs.
// Reports visible nested horizontal overflow and clipping at the current viewport, where the
// document-width check alone sees nothing. Each observation carries only a generic element
// kind, an overflow mode and rough geometry: no raw HTML, no private text, no URLs and no
// selectors. A scrollable region is an observation, never an automatic defect; the model
// still reaches its own independent verdict. qa-interactive.cjs sends this with every step;
// qa-layout tests and journey tests reuse the same probe.
'use strict'
module.exports = { observeLayout }

// Runs inside the page, so it carries its own bounds and kinds. The only argument is the driver's
// viewport name. Bounded to four issues, four pixels of tolerance and eight-pixel geometry.
function observeLayout(viewportName) {
  const MAX_ISSUES = 4, MIN_OVERFLOW_PX = 4, ROUND_PX = 8
  const KINDS = {
    TABLE: 'table', IMG: 'image', PICTURE: 'image', SVG: 'media', VIDEO: 'media', CANVAS: 'media',
    BUTTON: 'control', A: 'control', INPUT: 'control', SELECT: 'control', TEXTAREA: 'control', SUMMARY: 'control',
    P: 'text', H1: 'text', H2: 'text', H3: 'text', H4: 'text', H5: 'text', H6: 'text',
    LI: 'text', DT: 'text', DD: 'text', TD: 'text', TH: 'text',
  }
  const round = n => Math.round(n / ROUND_PX) * ROUND_PX
  const issues = []
  const visible = node => {
    if (node.tagName === 'HTML' || node.tagName === 'BODY' || node === document.scrollingElement) return false
    if (!node.checkVisibility?.()) return false
    const box = node.getBoundingClientRect()
    return box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight
  }
  // Content that paints outside its box is clipped when its own or an ancestor's overflow-x hides it.
  const hiddenAncestor = node => {
    for (let p = node.parentElement; p && p !== document.body; p = p.parentElement)
      if (getComputedStyle(p).overflowX === 'hidden') return true
    return false
  }
  // Document order is outside-in, so the widest culprit is reported and its descendants skipped.
  for (const node of document.body?.querySelectorAll('*') || []) {
    if (issues.length === MAX_ISSUES) break
    if (!visible(node) || node.scrollWidth - node.clientWidth < MIN_OVERFLOW_PX) continue
    const overflowX = getComputedStyle(node).overflowX
    const mode = overflowX === 'auto' || overflowX === 'scroll' ? 'scrollable'
      : overflowX === 'hidden' || hiddenAncestor(node) ? 'clipped' : 'overflows'
    if (issues.some(issue => issue._node.contains(node))) continue
    const box = node.getBoundingClientRect()
    issues.push({ _node: node, kind: KINDS[node.tagName] || 'box', mode, overflowPx: round(node.scrollWidth - node.clientWidth),
      box: { left: round(box.left), top: round(box.top), width: round(box.width), height: round(box.height) } })
  }
  const doc = document.scrollingElement || document.documentElement
  return {
    viewport: { name: String(viewportName), width: innerWidth, height: innerHeight },
    // Sideways document scroll is what a document-width-only journey test catches.
    documentOverflowPx: Math.max(0, round(doc.scrollWidth - doc.clientWidth)),
    issues: issues.map(({ _node, ...issue }) => issue),
  }
}
