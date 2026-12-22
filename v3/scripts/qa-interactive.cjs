#!/usr/bin/node
// Run from an operator-owned wrapper: qa-interactive.cjs <candidate preview URL> <absolute model executable>
// Isolated synthetic previews only. See v3/docs/qa.md for the model protocol and network isolation.
const { chromium } = require('playwright')
// The layout probe ships beside the driver and is loaded from the driver's own directory,
// so both files must be installed together (see v3/docs/qa.md, "Install the scripts").
const { observeLayout } = require('./qa-layout.cjs')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { MW_QA_DIR, MW_REVISION, MW_OBSERVED_REVISION, MW_TITLE = '', MW_CRITERIA = '', MW_QA_VIDEO, MW_QA_STEP_MS, MW_QA_MAX_STEPS, MW_QA_RUN_MS,
  MW_ID = '', MW_TEST_EVIDENCE = '', MW_REQUIRED_ASSERTS = '[]' } = process.env

const MAX_SHOT_BYTES = 8 << 20, MAX_REPLY = 16384, MAX_REASON = 1000, MAX_ACTIONS = 40, MAX_TEXT = 200, MAX_MESSAGES = 5
// The project's InteractiveSteps and InteractiveMinutes arrive as MW_QA_MAX_STEPS and MW_QA_RUN_MS.
// Fixed ceilings bound spend whatever they say. MW_QA_STEP_MS can only shorten a step.
const MAX_STEPS = Math.max(1, Math.min(60, Math.floor(Number(MW_QA_MAX_STEPS)) || 8))
const RUN_MS = Math.max(10000, Math.min(1800000, Number(MW_QA_RUN_MS) || 600000))
const STEP_MS = Math.min(120000, RUN_MS, Number(MW_QA_STEP_MS) || 120000)
// Bounded grace after a click's own dispatch for a slow prepare-then-offer download to start.
const DOWNLOAD_MS = 2000
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 }, short: { width: 390, height: 460 } }
const VERDICTS = ['pass', 'fail', 'blocked']
const ACTIONS = ['click', 'tap', 'press', 'fill', 'clear', 'select', 'check', 'reload', 'scroll', 'viewport', 'restart']
// Typed text must be short, single-line, human-readable synthetic data. Combining marks are
// fine (accents), but invisible joins and directional marks are not.
const SYNTHETIC = /^[\p{L}\p{N}\p{P}\p{S}\p{Zs}\p{M}]*$/u
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/
const CONTROLS = 'a[href], button, summary, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="option"], [role="switch"], input:not([type="hidden"]):not([type="password"]):not([type="file"]), textarea, select'
// Fields the driver must never type into. The same test runs inside the page, where closures do not exist.
const EXCLUDED = token => /^(cc-|one-time-code$|current-password$|new-password$)/.test(token)
// Keys a model may send to the focused element. Deliberately minimal: keyboard actions stay bounded until a
// separate keyboard contract lands. Tab and Shift+Tab let a model walk focus; the rest cover common dialogs.
const KEYS = ['Tab', 'Shift+Tab', 'Enter', 'Escape', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
const SCROLL_EDGES = ['top', 'center', 'bottom']
const MAX_PX = 4096 // Any model-supplied pixel offset must be a bounded integer.
// Explains the expanded field to the model. It describes the controls only and never suggests a verdict.
const NOTES = 'In actions, expanded is the current disclosure state read from the page before this step: true means the control is open now, false means it is closed and null means unknown. It is read again after every click, tap, key press, scroll, viewport change, reload and restart. Clicking, tapping or pressing Enter or Space on a control whose expanded is true closes it. To see more of content that is already open, scroll instead.'

class Stop extends Error {} // An expected reason to block the run.

// Automated Test Runner evidence for this work item and exact candidate, kept apart from the visible journey in
// MW_CRITERIA. See v3/docs/qa.md#test-runner-evidence. The wrapper checked it already. The driver checks it again
// against its own MW_ID and MW_REVISION and treats anything unexpected as missing proof.
const FLOW = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/, SUITE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,127}$/
const ASSERTION = /^[a-zA-Z0-9][a-zA-Z0-9_.:@\/+-]{0,127}$/, WORK_ID = /^[1-9]\d{0,14}$/
const MAX_EVIDENCE = 65536, MAX_ITEMS = 64
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const named = (pattern, value) => typeof value === 'string' && pattern.test(value)

function testEvidence() {
  const missing = { status: 'missing', flows: {} }
  if (!MW_TEST_EVIDENCE || !WORK_ID.test(MW_ID) || !MW_REVISION) return missing
  let parsed
  try {
    const stat = fs.statSync(MW_TEST_EVIDENCE)
    if (!stat.isFile() || stat.size > MAX_EVIDENCE) return missing
    parsed = JSON.parse(fs.readFileSync(MW_TEST_EVIDENCE, 'utf8'))
  } catch {
    return missing
  }
  if (!plain(parsed) || !['matched', 'stale', 'missing'].includes(parsed.status) || parsed.work !== Number(MW_ID) || parsed.revision !== MW_REVISION) return missing
  if (parsed.status !== 'matched') return { status: parsed.status, flows: {} }
  const raw = parsed.flows ?? {}, flows = {}
  if (!plain(raw) || Object.keys(raw).length > MAX_ITEMS) return missing
  for (const [name, suites] of Object.entries(raw)) {
    if (!named(FLOW, name) || !plain(suites) || Object.keys(suites).length > MAX_ITEMS) return missing
    const proof = {}
    for (const [id, receipt] of Object.entries(suites)) {
      const assertions = plain(receipt) ? receipt.assertions ?? [] : null
      if (!named(SUITE, id) || !Array.isArray(assertions) || receipt.status !== 'passed' || !Number.isInteger(receipt.cases) ||
        receipt.cases < 1 || assertions.length > MAX_ITEMS || !assertions.every(a => named(ASSERTION, a))) return missing
      proof[id] = { status: 'passed', cases: receipt.cases, assertions: [...new Set(assertions)] }
    }
    flows[name] = proof
  }
  return { status: 'matched', flows }
}

// The scenario's explicit mapping of fixture-only requirements to assertions, or null when it is invalid.
function requiredAsserts() {
  let list
  try { list = JSON.parse(MW_REQUIRED_ASSERTS || '[]') } catch { return null }
  if (!Array.isArray(list) || list.length > MAX_ITEMS) return null
  if (!list.every(a => plain(a) && named(FLOW, a.flow) && named(SUITE, a.suite) && named(ASSERTION, a.assertion))) return null
  return list.map(({ flow, suite, assertion }) => ({ flow, suite, assertion }))
}

// Mapped assertions that the receipt of their own journey and suite does not list. A passing suite name, its case
// count or another journey never proves an assertion.
function unproven(tests, asserts) {
  return asserts.filter(({ flow, suite, assertion }) => {
    const suites = tests.status === 'matched' && Object.hasOwn(tests.flows, flow) ? tests.flows[flow] : {}
    const receipt = Object.hasOwn(suites, suite) ? suites[suite] : null
    return !(receipt?.status === 'passed' && receipt.cases >= 1 && receipt.assertions.includes(assertion))
  })
}

// Run the trusted model once in its own process group, with no inherited environment and a bounded reply.
function ask(model, brief, deadline) {
  // The run limit may expire while a screenshot or settle is still in flight.
  if (Date.now() >= deadline) return Promise.reject(new Stop(`Run time limit of ${Math.round(RUN_MS / 1000)} seconds reached`))
  return new Promise((resolve, reject) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-qa-model-'))
    const child = spawn(model, [], { cwd, env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
    let out = '', done = false, timer
    // Kill the whole group so that a wrapper's descendants cannot hold the reply pipe open or outlive the step.
    const finish = (error, reply) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch {}
      child.stdout?.destroy()
      child.stdin?.destroy()
      fs.rmSync(cwd, { recursive: true, force: true })
      error ? reject(new Stop(error)) : resolve(reply)
    }
    timer = setTimeout(() => finish('Model timed out'), Math.max(0, Math.min(STEP_MS, deadline - Date.now())))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk; if (out.length > MAX_REPLY) finish('Model reply too long') })
    child.on('error', () => finish('Model unavailable'))
    child.on('close', code => finish(code === 0 ? null : 'Model unavailable', out))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(brief))
  })
}

// Accept only the offered choices. Every verdict needs a reason.
function parse(text, choices, actions) {
  let reply
  try { reply = JSON.parse(text) } catch { throw new Stop('Malformed model reply') }
  const action = reply?.action
  if (!choices.includes(action)) {
    throw new Stop(ACTIONS.includes(action) ? `Step limit of ${MAX_STEPS} reached without a verdict` : 'Unsupported model action')
  }
  if (VERDICTS.includes(action)) {
    if (typeof reply.reason !== 'string' || !reply.reason.trim()) throw new Stop('Verdict without a reason')
    return { verdict: action, reason: reply.reason.trim().slice(0, MAX_REASON) }
  }
  const control = Number.isInteger(reply.target) ? actions[reply.target] : undefined
  const kind = control?.kind
  if (action === 'click' && control) return { action, control }
  // Touch a point inside an observed control, at whole-pixel offsets from its top-left corner. The driver
  // re-measures the frame and refuses a stale, off-control, off-screen or covered point at action time.
  if (action === 'tap' && control &&
    Number.isInteger(reply.x) && reply.x >= 0 && reply.x <= MAX_PX &&
    Number.isInteger(reply.y) && reply.y >= 0 && reply.y <= MAX_PX) return { action, control, x: reply.x, y: reply.y }
  // Send one whitelisted key, and nothing else, to the focused element.
  if (action === 'press' && KEYS.includes(reply.key) && Object.keys(reply).every(key => key === 'action' || key === 'key')) return { action, key: reply.key }
  // Synthetic form input. Text must be short, single-line and free of invisible characters; a select
  // option must be one the driver offered; a check needs an explicit boolean for a checkbox or radio.
  if (action === 'fill' && kind === 'text' && typeof reply.text === 'string' && reply.text.length <= MAX_TEXT && SYNTHETIC.test(reply.text) && !INVISIBLE.test(reply.text)) {
    return { action, control, text: reply.text }
  }
  if (action === 'clear' && kind === 'text') return { action, control }
  if (action === 'select' && kind === 'select' && control.options.includes(reply.option)) return { action, control, option: reply.option }
  if (action === 'check' && (kind === 'checkbox' && typeof reply.checked === 'boolean' || kind === 'radio' && reply.checked === true)) {
    return { action, control, checked: reply.checked }
  }
  if (action === 'reload' && Object.keys(reply).every(key => key === 'action')) return { action }
  // Precise bounded scrolling: place an observed control's top, centre or bottom edge at a whole-pixel offset
  // from the viewport top (clamped into the viewport), or jump to the page's top or bottom.
  if (action === 'scroll' && plain(reply.to)) {
    const to = reply.to
    const offset = Number.isInteger(to.offset) && Math.abs(to.offset) <= MAX_PX ? Math.max(0, Math.min(to.offset, MAX_PX)) : null
    if (Number.isInteger(to.target) && actions[to.target] && SCROLL_EDGES.includes(to.edge) && offset !== null &&
      Object.keys(to).every(key => key === 'target' || key === 'edge' || key === 'offset'))
      return { action, to: { control: actions[to.target], edge: to.edge, offset } }
    if ((to.viewport === 'top' || to.viewport === 'bottom') && Object.keys(to).every(key => key === 'viewport'))
      return { action, to: { viewport: to.viewport } }
  }
  if (action === 'scroll' && ['up', 'down'].includes(reply.direction)) return { action, direction: reply.direction }
  if (action === 'viewport' && Object.hasOwn(VIEWPORTS, reply.name)) return { action, name: reply.name }
  // Restart accepts no destination: the driver decides, using only the validated preview URL.
  if (action === 'restart' && Object.keys(reply).every(key => key === 'action')) return { action }
  throw new Stop('Invalid model action')
}

// Short visible evidence for the history. Only aria-label or title text qualifies: never a filled
// value, raw markup, a token or anything the model or the page can steer beyond these attributes.
const clean = text => String(text).replace(/[^\p{L}\p{N} ()_.,:/-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
const evidenceOf = control => control && (control.labelled || control.title) ? clean(control.labelled || control.title) : ''

// Prior observations from the same run: path without query or fragment, viewport, action and short
// visible evidence, and for a click that started a download inside that click's own bounded window
// the fixed word "started". Never a filename, a URL, bytes, a screenshot, a filled value, raw markup
// or a token. Shown bounded.
function record(history, step, page, viewport, reply, control, download) {
  history.push({ step, path: new URL(page.url()).pathname, viewport, action: reply.action,
    ...((reply.action === 'click' || reply.action === 'tap') && evidenceOf(control) ? { evidence: evidenceOf(control) } : {}),
    ...(reply.action === 'click' && download ? { download: 'started' } : {}) })
  if (history.length > 24) history.splice(0, history.length - 24)
}

// List the visible, unobstructed, enabled controls in the viewport, in document order. Payment,
// one-time-code and password fields are never offered, even for synthetic data: autocomplete holds
// space-separated tokens such as "billing cc-number", in any case, and the owner form counts too.
// This runs in the page, so it uses literals. Returns the exact elements; the driver holds them.
function visibleControlNodes([selector, limit]) {
  const found = []
  for (const node of document.querySelectorAll(selector)) {
    const box = node.getBoundingClientRect()
    const x = box.left + box.width / 2, y = box.top + box.height / 2
    if (!node.checkVisibility() || node.disabled || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue
    if (document.elementFromPoint(x, y)?.closest(selector) !== node) continue
    const tokens = ((node.getAttribute('autocomplete') || node.form?.getAttribute('autocomplete')) || '').toLowerCase().split(/\s+/)
    if (tokens.some(token => /^(cc-|one-time-code$|current-password$|new-password$)/.test(token))) continue
    found.push(node)
    if (found.length === limit) break
  }
  return found
}

// Describe the collected nodes for the model brief. Runs right after visibleControlNodes, on the
// same exact elements, so every listed entry names one element handle the driver keeps privately.
function describeControls(nodes, selector) {
  const typing = ['text', 'email', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week']
  const all = [...document.querySelectorAll(selector)]
  return [...nodes].map(node => {
    const index = all.indexOf(node)
    const box = node.getBoundingClientRect()
    const tag = node.tagName, type = tag === 'INPUT' ? node.type : ''
    let kind = 'button'
    if (tag === 'SELECT') kind = 'select'
    else if (type === 'radio') kind = 'radio'
    else if (type === 'checkbox' || node.getAttribute('role') === 'checkbox') kind = 'checkbox'
    else if ((tag === 'TEXTAREA' || typing.includes(type)) && !node.readOnly) kind = 'text'
    const named = ['submit', 'button', 'reset'].includes(type) ? node.value : ''
    const text = ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag) ? node.labels?.[0]?.innerText || node.placeholder || named || node.name : node.innerText
    const label = (node.getAttribute('aria-label') || text || node.title || tag).replace(/\s+/g, ' ').trim()
    const entry = { label: label.slice(0, 80), kind, index, focused: node === document.activeElement,
      x: box.left + box.width / 2, y: box.top + box.height / 2,
      labelled: node.getAttribute('aria-label') || '', title: node.title || '' }
    if (kind === 'text') entry.value = node.value.slice(0, 200)
    if (kind === 'select') {
      entry.value = node.selectedOptions[0]?.label.trim().slice(0, 100) || ''
      entry.options = [...node.options].slice(0, 30).map(option => option.label.trim().slice(0, 100))
    }
    if (kind === 'checkbox' || kind === 'radio') entry.checked = tag === 'INPUT' ? node.checked : node.getAttribute('aria-checked') === 'true'
    // Only the first summary of a native details element, or an aria-expanded of exactly true or false, states the
    // open state reliably. Every other control stays unknown (null). No markup or selector leaves the page.
    const details = tag === 'SUMMARY' && node.parentElement?.tagName === 'DETAILS' ? node.parentElement : null
    const aria = node.getAttribute('aria-expanded')
    entry.expanded = details && details.querySelector(':scope > summary') === node ? details.open === true : aria === 'true' ? true : aria === 'false' ? false : null
    return entry
  })
}

// Read the visible status and alert messages, such as a validation error or a saved notice.
function visibleMessages(limit) {
  const found = []
  for (const node of document.querySelectorAll('[role="alert"], [role="status"], [aria-live], output')) {
    const text = node.checkVisibility() ? node.innerText.replace(/\s+/g, ' ').trim() : ''
    if (text) found.push(text.slice(0, 200))
    if (found.length === limit) break
  }
  return found
}

// Re-check a listed control on its own held element handle immediately before acting, so a swap,
// move, disable or disqualification during the model's think time can never divert a click or a
// write. Returns '' when the exact listed node is still offered under its point.
function stillOffered(node, [x, y, selector, kind]) {
  const box = node.getBoundingClientRect()
  const cx = box.left + box.width / 2, cy = box.top + box.height / 2
  // A detached or moved node no longer owns its listed point; another control there means a swap.
  if (Math.abs(cx - x) > 2 || Math.abs(cy - y) > 2) return 'replaced'
  if (!node.isConnected || node.disabled || !node.checkVisibility()) return 'gone'
  if (document.elementFromPoint(cx, cy)?.closest(selector) !== node) return 'replaced'
  const tokens = ((node.getAttribute('autocomplete') || node.form?.getAttribute('autocomplete')) || '').toLowerCase().split(/\s+/)
  if (tokens.some(token => /^(cc-|one-time-code$|current-password$|new-password$)/.test(token))) return 'excluded'
  const typing = ['text', 'email', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week']
  const tag = node.tagName, type = tag === 'INPUT' ? node.type : ''
  let now = 'button'
  if (tag === 'SELECT') now = 'select'
  else if (type === 'radio') now = 'radio'
  else if (type === 'checkbox' || node.getAttribute('role') === 'checkbox') now = 'checkbox'
  else if ((tag === 'TEXTAREA' || typing.includes(type)) && !node.readOnly) now = 'text'
  if (now !== kind) return 'changed'
  return ''
}

async function confirm(page, control) {
  const why = await control.el.evaluate(stillOffered, [control.x, control.y, CONTROLS, control.kind])
  if (why) throw new Stop(why === 'replaced'
    ? `The control "${control.label}" was replaced on screen`
    : `The control "${control.label}" is no longer offered`)
}

// Page-side guard for a key press: true only when nothing holds focus, or when the focused element
// is enabled, listed (so never a password, file or autocomplete-excluded field) and, while it sits
// in the viewport, is not covered by another control. Activation keys (Enter, Space) additionally
// require the focused element to be on screen: an offscreen element cannot be activated safely, but
// navigation keys may still walk focus through controls that are merely scrolled out of view.
function keyTarget([selector, activating]) {
  const node = document.activeElement
  if (!node || node === document.body || node === document.documentElement) return true
  if (!node.matches(selector) || node.disabled || !node.checkVisibility()) return false
  const tokens = ((node.getAttribute('autocomplete') || node.form?.getAttribute('autocomplete')) || '').toLowerCase().split(/\s+/)
  if (tokens.some(token => /^(cc-|one-time-code$|current-password$|new-password$)/.test(token))) return false
  const box = node.getBoundingClientRect()
  const cx = box.left + box.width / 2, cy = box.top + box.height / 2
  if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return !activating
  // Another interactive control under the point would take the key; inert chrome such as a sticky
  // header or plain text is harmless, so focus behind it may still receive the press.
  const covering = document.elementFromPoint(cx, cy)?.closest(selector)
  if (covering) return covering === node || node.contains(covering)
  return true
}

// Write synthetic text into the exact held node inside one page script: focus it, native-set the
// value, dispatch input and change, and re-check eligibility on the same node before and after. No
// synthetic text is ever sent to whatever the page happens to have focused, so a field that moves
// focus on focus, focusin or a timer can never receive the write. Returns '' or a failure reason.
function writeValue(node, [text, x, y, selector, kind]) {
  const why = stillOffered(node, [x, y, selector, kind])
  if (why) return why
  node.focus()
  if (document.activeElement !== node) return 'focus'
  let proto = Object.getPrototypeOf(node)
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'value')) proto = Object.getPrototypeOf(proto)
  if (!proto) return 'write'
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, text)
  node.dispatchEvent(new InputEvent('input', { bubbles: true, data: text || undefined, inputType: text ? 'insertText' : 'deleteContent' }))
  node.dispatchEvent(new Event('change', { bubbles: true }))
  if (document.activeElement !== node) return 'focus'
  return stillOffered(node, [x, y, selector, kind])
}

// Re-measure the held control at action time and resolve a tap point given as whole-pixel offsets
// from its top-left corner. Returns the viewport point only when the control itself is still the
// listed one and the point lies inside it, inside the viewport and on the control, so a point
// hidden behind a sticky header or any other overlay is refused.
function tapPoint(node, [dx, dy, selector, kind, x, y]) {
  const stale = stillOffered(node, [x, y, selector, kind])
  if (stale === 'replaced') return { error: 'Tap target was replaced' }
  if (stale) return { error: 'Tap target is gone' }
  const box = node.getBoundingClientRect()
  if (dx < 0 || dy < 0 || dx > box.width || dy > box.height) return { error: 'Tap point left the control' }
  const px = box.left + dx, py = box.top + dy
  if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) return { error: 'Tap point is outside the viewport' }
  const hit = document.elementFromPoint(px, py)
  if (!hit || !(hit === node || node.contains(hit))) return { error: 'Tap point is covered' }
  return { x: px, y: py }
}

// Page functions are serialized without their closure, so a page function that calls a helper
// carries the helper's source with it.
function bundled(fn, helpers) {
  return new Function(`return (...args) => {\n${helpers.map(helper => helper.toString()).join('\n')}\nreturn (${fn.toString()})(...args)\n}`)()
}

// Perform one browser action. Nothing here evaluates model text as code or leaves the preview.
// Clicks and writes both revalidate the exact listed element handle immediately before acting.
async function act(page, reply, viewport, mark) {
  const { action } = reply
  if (action === 'scroll') {
    if (reply.to) {
      const scrolled = await page.evaluate(scrollToFrame, [reply.to, CONTROLS])
      if (scrolled.error) throw new Stop(scrolled.error)
      return
    }
    return page.mouse.wheel(0, (reply.direction === 'down' ? 0.8 : -0.8) * VIEWPORTS[viewport].height)
  }
  // Keys land on whatever holds focus; never let them reach an excluded, obscured or unlisted
  // control. The guard runs on the real activeElement right before the press: an autofocus
  // password, card or one-time-code field, or an unlisted button reached by Tab, is blurred
  // and the run blocks instead.
  if (action === 'press') {
    const ok = await page.evaluate(keyTarget, [CONTROLS, ['Enter', 'Space'].includes(reply.key)]).catch(() => false)
    if (!ok) {
      await page.evaluate(() => { const node = document.activeElement; if (node && node !== document.body) node.blur() }).catch(() => {})
      throw new Stop('Keys land only on a listed control or on empty focus; blurred whatever held focus')
    }
    return page.keyboard.press(reply.key)
  }
  if (action === 'reload') return page.reload()
  const control = reply.control
  await confirm(page, control)
  if (action === 'tap') {
    // Re-measure the held control and hit target now, then touch the exact point with emulated touch.
    const point = await control.el.evaluate(bundled(tapPoint, [stillOffered]), [reply.x, reply.y, CONTROLS, control.kind, control.x, control.y])
    if (point.error) throw new Stop(point.error)
    return page.touchscreen.tap(point.x, point.y)
  }
  if (action === 'click') {
    // ElementHandle.click carries a hit-target interceptor: if the page swaps the control on
    // pointerenter, the events are swallowed. That can resolve silently, so a capture listener
    // confirms the click was really delivered to the page.
    try {
      // The page itself stamps the moment the click is delivered: the observation window starts at
      // the click's actual dispatch, never during the driver's preparation (confirm, hit-target set-up).
      await control.el.evaluate(node => { window.__qaClick = false; window.__qaClickAt = 0; node.ownerDocument.addEventListener('click', () => { window.__qaClick = true; window.__qaClickAt = Date.now() }, { capture: true, once: true }) })
      await control.el.click({ timeout: 5000, noWaitAfter: true })
      const delivered = await page.evaluate(() => ({ ok: window.__qaClick === true, at: window.__qaClickAt || 0 })).catch(() => ({ ok: true, at: 0 })) // A navigation counts as delivered.
      if (mark) mark.dispatchedAt = delivered.at || Date.now()
      if (!delivered.ok) {
        const why = await control.el.evaluate(bundled(stillOffered, []), [control.x, control.y, CONTROLS, control.kind]).catch(() => '')
        throw why === 'replaced'
          ? new Stop(`The control "${control.label}" was replaced on screen`)
          : new Stop(`The click on "${control.label}" did not land on it`)
      }
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop(`Could not click "${control.label}"`)
    } finally {
      await control.el.dispose().catch(() => {})
    }
    return
  }
  const target = control.el
  try {
    if (action === 'fill' || action === 'clear') {
      // The whole write is one script on the held node, never an insertText to the focused element.
      const why = await target.evaluate(bundled(writeValue, [stillOffered]), [action === 'clear' ? '' : reply.text, control.x, control.y, CONTROLS, control.kind])
      if (why) throw why === 'replaced'
        ? new Stop(`The control "${control.label}" was replaced on screen`)
        : why === 'focus'
          ? new Stop(`Focus moved away from "${control.label}" during the ${action}`)
          : new Stop(`The control "${control.label}" is no longer offered`)
    }
    else if (action === 'select') {
      // Pick by index among the offered labels: duplicate or long labels stay unambiguous.
      const index = control.options.indexOf(reply.option)
      if (index < 0) throw new Stop(`"${reply.option}" is no longer offered in "${control.label}"`)
      await target.selectOption({ index }, { timeout: 5000 })
    }
    else await target.setChecked(reply.checked, { timeout: 5000 })
  } catch (error) {
    if (error instanceof Stop) throw error
    throw new Stop(`Could not ${action} "${reply.control.label}"`)
  } finally {
    await target.dispose().catch(() => {})
  }
}

// Precise bounded scrolling: scroll by exactly the distance that places the chosen control edge at the requested
// whole-pixel offset from the viewport top, or jump to the page ends. The result is clamped into the page.
function scrollToFrame([to, selector]) {
  const max = Math.max(0, document.documentElement.scrollHeight - innerHeight)
  let top
  if (to.viewport) top = to.viewport === 'top' ? 0 : max
  else {
    const node = document.querySelectorAll(selector)[to.control.index]
    if (!node || !node.checkVisibility()) return { error: 'Scroll target is gone' }
    const box = node.getBoundingClientRect()
    const edge = to.edge === 'top' ? box.top : to.edge === 'bottom' ? box.bottom : box.top + box.height / 2
    top = scrollY + edge - Math.max(0, Math.min(to.offset, innerHeight))
  }
  window.scrollTo(0, Math.max(0, Math.min(Math.round(top), max)))
  return { y: scrollY }
}

async function run(target, model) {
  if (!MW_QA_DIR || !MW_REVISION || !MW_OBSERVED_REVISION) throw new Stop('Missing QA environment')
  if (!target || !model || !path.isAbsolute(model)) throw new Stop('Usage: qa-interactive.cjs <preview URL> <absolute model path>')
  const asserts = requiredAsserts(), tests = testEvidence()
  if (!asserts) throw new Stop('The mapped fixture assertions are invalid')
  const start = new URL(target), base = start.origin
  const deadline = Date.now() + RUN_MS
  const browser = await chromium.launch({ chromiumSandbox: true })
  try {
    const video = MW_QA_VIDEO === '1' ? { recordVideo: { dir: process.cwd(), size: VIEWPORTS.desktop } } : {}
    const context = await browser.newContext({ viewport: VIEWPORTS.desktop, hasTouch: true, serviceWorkers: 'block', acceptDownloads: false, ...video })
    // Requests stay on the preview. The operator must still isolate the host network.
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort('blockedbyclient'))
    const page = await context.newPage()
    context.on('page', popup => popup.close().catch(() => {}))
    page.on('dialog', dialog => dialog.dismiss().catch(() => {}))
    page.setDefaultTimeout(15000)
    const recording = page.video()
    async function observe() {
      const response = await page.request.get(base + '/api/version', { maxRedirects: 0, timeout: 15000 })
      const revision = response.ok() && (await response.json().catch(() => ({}))).revision
      if (!revision || revision !== MW_REVISION) throw new Stop('Wrong version')
      return revision
    }

    await observe()
    const response = await page.goto(start.href)
    if (!response?.ok() || new URL(page.url()).origin !== base) throw new Stop('Preview unavailable')
    let shots = 0, interactions = 0, viewport = 'desktop', result, history = [], pending
    // A download start is observed only inside the bounded window of the click being observed:
    // from the moment the page itself records the click's dispatch until a short grace expires,
    // always closed before the driver settles, takes the screenshot or waits for the model. Each
    // event is timestamped on arrival and reserved to at most one click; the driver always waits
    // the whole grace before deciding, so a later event in the same window cannot be collapsed
    // into an earlier one unnoticed. A download at any other time — during the driver's
    // preparation of a click, while it settles, takes a screenshot or waits for the model, on a
    // scroll, viewport change or restart, before the first click or after the verdict — falls
    // outside every window and is discarded, never attributed. acceptDownloads stays false: the
    // transfer is cancelled and no filename, URL or byte is ever read. "started" never means
    // saved or correct; no event stays silent either way.
    let downloads = []
    page.on('download', () => { downloads.push({ at: Date.now(), used: false }); if (downloads.length > 64) downloads.splice(0, downloads.length - 64) })
    while (!result) {
      if (Date.now() > deadline) throw new Stop(`Run time limit of ${Math.round(RUN_MS / 1000)} seconds reached after ${shots} steps`)
      await page.waitForLoadState().catch(() => {})
      await page.waitForTimeout(500) // Let the last action settle on screen.
      if (new URL(page.url()).origin !== base) throw new Stop('Left the preview')
      if (pending) { record(history, pending.step, page, viewport, pending.reply, pending.control, pending.download); pending = null }
      const screenshot = await page.screenshot({ path: path.join(MW_QA_DIR, ++shots + '.png') })
      if (screenshot.length > MAX_SHOT_BYTES) throw new Stop('Screenshot too large')
      const last = shots === MAX_STEPS
      // Collect the exact element handles in the trusted driver. The model's JSON brief never holds them.
      let actions = []
      if (!last) {
        const nodes = await page.evaluateHandle(visibleControlNodes, [CONTROLS, MAX_ACTIONS])
        actions = await nodes.evaluate(bundled(describeControls, []), CONTROLS)
        let at = 0
        for (const item of (await nodes.getProperties()).values()) {
          actions[at++].el = item.asElement()
        }
        await nodes.dispose()
        if (actions.length !== at) throw new Stop('The preview page could not be inspected')
      }
      const messages = await page.evaluate(visibleMessages, MAX_MESSAGES)
      const choices = last ? VERDICTS : [...ACTIONS, ...VERDICTS]
      // Layout observations come from this same page, so no extra request, page or screenshot is made.
      const layout = await page.evaluate(observeLayout, viewport)
      const brief = { title: MW_TITLE, criteria: MW_CRITERIA, step: shots, maxSteps: MAX_STEPS,
        secondsLeft: Math.max(0, Math.round((deadline - Date.now()) / 1000)), viewport,
        path: new URL(page.url()).pathname, choices,
        actions: actions.map(({ x, y, el, index, ...shown }, id) => ({ id, ...shown })),
        messages, history: history.slice(-5), layout, notes: NOTES, screenshot: screenshot.toString('base64'),
        // Automated proof the model cannot see on screen, kept apart from the visible criteria.
        tests, asserts, fixtureOnly: asserts.length > 0 }
      const reply = parse(await ask(model, brief, deadline), choices, actions)
      // The run limit may expire while the model was thinking; a late reply must not act.
      if (Date.now() >= deadline) throw new Stop(`Run time limit of ${Math.round(RUN_MS / 1000)} seconds reached after ${shots} steps`)
      let clickDownload = false
      if (reply.verdict) result = reply
      else if (reply.action === 'viewport') await page.setViewportSize(VIEWPORTS[viewport = reply.name])
      else if (reply.action === 'restart') await page.goto(start.href) // Only the original validated preview URL.
      else if (reply.action === 'click') {
        // act() reads back the exact dispatch time the page stamped, so nothing before or after
        // the click's own bounded window — preparation, settle, screenshot, model wait — can be
        // credited to it. The grace is always awaited in full, then the first event that no
        // earlier click has already reserved is attributed to this click.
        const mark = {}
        await act(page, reply, viewport, mark)
        const from = mark.dispatchedAt, until = from + DOWNLOAD_MS
        while (Date.now() < until) await page.waitForTimeout(Math.min(50, until - Date.now()))
        const hit = downloads.find(d => !d.used && d.at >= from && d.at <= until)
        if (hit) hit.used = true
        clickDownload = !!hit
        // A reload or a lone key changes nothing on screen by itself: like restart, it is not interaction.
        interactions++
      }
      else {
        await act(page, reply, viewport)
        // A reload or a lone key changes nothing on screen by itself: like restart, it is not interaction.
        if (reply.action !== 'reload' && reply.action !== 'press') interactions++
      }
      if (!reply.verdict) pending = { step: shots, reply, control: reply.control, download: clickDownload }
    }
    if (result.verdict === 'pass' && !interactions) throw new Stop('A pass requires interaction')
    // A pass on the visible flow completes fixture-only requirements only with the mapped assertions proven.
    // Missing or stale proof is inconclusive. A fail is never changed.
    const gaps = result.verdict === 'pass' ? unproven(tests, asserts) : []
    if (gaps.length) {
      const state = tests.status === 'stale' ? 'stale' : 'missing'
      throw new Stop(`Automated proof is ${state} for mapped fixture assertions: ${gaps.map(a => `${a.flow} ${a.suite} ${a.assertion}`).join(', ')}`.slice(0, MAX_REASON))
    }
    const revision = await observe()
    await context.close() // Flush the final video frames before copying.
    if (recording) await recording.saveAs(path.join(MW_QA_DIR, 'run.webm'))
    fs.writeFileSync(MW_OBSERVED_REVISION, revision)
    return result
  } finally {
    await browser.close()
  }
}

run(process.argv[2], process.argv[3]).then(result => {
  console.log(JSON.stringify(result))
}, error => {
  if (!(error instanceof Stop)) console.error(error.message)
  console.log(JSON.stringify({ verdict: 'blocked', reason: error instanceof Stop ? error.message : 'Interactive QA failed' }))
  process.exitCode = 75
})
