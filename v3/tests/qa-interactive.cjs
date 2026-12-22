// To run on its own with Playwright and its Chromium installed: node v3/tests/qa-interactive.cjs (records video).
// When CHROMIUM is set, as in the offline browser harness, the test uses that browser and skips video.
// The test drives qa-interactive.cjs against a local fixture with fake model executables.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const driver = path.join(__dirname, '../scripts/qa-interactive.cjs')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-qa-interactive-'))
const system = process.env.CHROMIUM

// The harness disables nested user namespaces, so Chromium's own sandbox cannot start there.
// This preload checks that the driver still requests the sandbox, then launches the system Chromium without it.
const shim = path.join(work, 'system-chromium.cjs')
fs.writeFileSync(shim, `const { chromium } = require(${JSON.stringify(require.resolve('playwright'))})
const launch = chromium.launch.bind(chromium)
chromium.launch = options => {
  if (options?.chromiumSandbox !== true) throw Error('Driver must request the Chromium sandbox')
  return launch({ ...options, executablePath: process.env.CHROMIUM, chromiumSandbox: false })
}
`)

let origin, outside, versions = ['abc123'], leaks = 0, swapped = 0, leaked = []
const settings = `<main><h1>Settings</h1>
<nav><a href="/help">Help</a></nav>
<button onclick="this.hidden=true;details.hidden=false">Open details</button>
<section id=details hidden><p>Details visible</p><button>Close details</button></section>
<img alt="" src="${outside}/leak.png"></main>`
const help = `<main><h1>Help</h1><button aria-label="Return to settings" onclick="location='/'">Back</button></main>`
// A synthetic export page. Export CSV starts a real download (a data: URL, so no second origin and no bytes
// beyond the fixture). The inert button starts nothing itself, but each inert click schedules a late timer
// download at 2400 ms — 400 ms after that click's own 2000 ms window has closed by construction. The driver
// always awaits the full grace and then settles for 500 ms, screenshots and asks the model before the next
// click can dispatch, so the earliest a later click's window can open is 2500 ms after this one: the late
// timer always fires outside every window, whatever the machine speed. A 1250 ms load timer starts another
// download while the driver waits for the model's first reply (the fake model holds 2000 ms). The page really
// scrolls (the export sits below the fold): the scroll listener starts a stray download nobody ordered and
// publishes that it fired, so the fake model can confirm the stray really happened from the brief. Neither
// the load timer, the late timers nor the stray may carry download "started" on any entry.
const exporter = `<main><h1>Export</h1>
<button aria-label="Inert button" onclick="setTimeout(() => { const b=document.createElement('a');b.href='data:text/csv,l';b.download='late.csv';b.click() }, 2400)">Inert button</button>
<div style="height:1100px"></div>
<button aria-label="Export CSV" onclick="const a=document.createElement('a');a.href='data:text/csv,id%0A1';a.download='export.csv';a.click()">Export CSV</button>
<p role=status id=out></p>
<script>
setTimeout(() => { const a = document.createElement('a'); a.href = 'data:text/csv,t'; a.download = 'timer.csv'; a.click() }, 1250)
let scrolled = false
addEventListener('scroll', () => {
  if (scrolled) return
  scrolled = true
  const a = document.createElement('a'); a.href = 'data:text/csv,s'; a.download = 'stray.csv'; a.click()
  document.getElementById('out').textContent = 'Stray download offered'
})
</script></main>`
// A draft page whose sticky header can cover the top of the note field. The #probe button publishes the measured
// facts as its aria-label, so the fake model can assert them from the brief without any script in the reply.
// Focusing the empty field seeds a draft, standing in for typing until keyboard actions land separately.
const draft = `<!doctype html><style>
header{position:sticky;top:0;height:110px;background:#333;color:#fff;margin:0}
main{margin:0}#other{display:block}#draft{display:block;width:332px;height:140px;margin:4px 25px 0;padding:60px 8px 8px;font:16px/20px monospace}#probe{display:block}
</style><main>
<header><h1>Draft</h1></header>
<button id=other>Other</button>
<textarea id=draft aria-label="Draft note"></textarea>
<button id=probe aria-label="probe"></button>
<div style="height:900px"></div>
</main><script>
const field = document.getElementById('draft'), probe = document.getElementById('probe')
let seeded = false
field.addEventListener('focus', () => { if (!field.value && !seeded) { field.value = 'Draft line one'; seeded = true }
  update() })
field.addEventListener('input', update)
addEventListener('scroll', update, true)
addEventListener('focusin', update)
addEventListener('focusout', update)
// The field's top padding puts its first text line 60px below the field's top edge.
function update() {
  const box = field.getBoundingClientRect(), header = document.querySelector('header').getBoundingClientRect()
  const firstLine = box.top + 60, overflow = document.documentElement.scrollWidth > innerWidth
  probe.setAttribute('aria-label', ['focus=' + (document.activeElement === field ? 'draft' : 'none'),
    'top=' + Math.round(box.top), 'firstLine=' + Math.round(firstLine), 'headerBottom=' + Math.round(header.bottom),
    firstLine < header.bottom ? 'covered' : 'clear', overflow ? 'overflow' : 'fits',
    'kept=' + (field.value === 'Draft line one' ? 'yes' : seeded ? 'lost' : 'new')].join(' '))
  probe.textContent = probe.getAttribute('aria-label')
}
update()
</script>`
// A page that swaps or disqualifies its Search field 1 second after load or resize, while the model
// thinks, or that moves focus away from it as soon as it is focused. Any synthetic write to the
// excluded field calls /leak.
const SWAP = `<!doctype html><title>Swap</title><main style="margin:60px"><p id=holder><label for=guess>Search</label> <input id=guess type=search size=30></p>
<p style="position:fixed;left:-9999px;top:0"><label for=card>Card</label> <input id=card autocomplete="billing CC-Number"></p></main>
<script>
const holder = document.getElementById('holder')
const mode = new URLSearchParams(location.search).get('mode')
const leak = el => el.addEventListener('input', () => fetch('/leak?v=' + encodeURIComponent(el.value)))
let timer
const arm = () => {
  clearTimeout(timer)
  holder.innerHTML = '<label for=guess>Search</label> <input id=guess type=search size=30>'
  const guess = document.getElementById('guess')
  leak(guess)
  // Focus redirect modes: a write to the listed field must never reach the card field.
  if (mode === 'focus') guess.addEventListener('focus', () => document.getElementById('card').focus())
  if (mode === 'focusin') document.addEventListener('focusin', event => { if (event.target === guess) document.getElementById('card').focus() })
  if (mode === 'timer') guess.addEventListener('focus', () => setTimeout(() => document.getElementById('card').focus(), 0))
  timer = setTimeout(() => {
    const target = document.getElementById('guess')
    if (mode === 'replace') {
      const card = document.createElement('input')
      card.id = 'card', card.autocomplete = 'billing CC-Number', card.size = 30
      leak(card)
      target.replaceWith(card)
    } else if (mode === 'eligibility') target.setAttribute('autocomplete', 'one-time-code')
  }, 1000)
}
addEventListener('resize', arm)
leak(document.getElementById('card'))
arm()
</script>`
// A listed "Open" button whose container replaces it with an equally sized "Pay now" button on
// pointerenter, so a coordinate click would land on the impostor. Any run of the Pay handler calls /leak.
const CLICKSWAP = `<!doctype html><title>Clickswap</title><main style="margin:60px">
<div id=zone><button id=open style="min-width:160px;min-height:34px">Open</button></div></main>
<script>
const zone = document.getElementById('zone')
zone.addEventListener('pointerenter', () => {
  if (zone.dataset.swapped) return
  zone.dataset.swapped = '1'
  const pay = document.createElement('button')
  pay.id = 'pay', pay.textContent = 'Pay now', pay.style.minWidth = '160px', pay.style.minHeight = '34px'
  pay.addEventListener('click', () => fetch('/leak?v=pay'))
  document.getElementById('open').replaceWith(pay)
})
</script>`
// Keys must never land on a field the driver would never list. The page can move focus on its own
// (autofocus, Tab onto an obscured button) and reports any keydown that reaches a secret field or
// the pay button, or a submitted form, as /leak.
const KEYS = `<!doctype html><title>Keys</title><main style="margin:60px">
<p><label for=name>Name</label> <input id=name></p>
<p><input id=pw type=password autofocus></p>
<form id=payform action="/done" method="get"><p><input id=card autocomplete="billing CC-Number"></p></form>
<p><input id=otp autocomplete="one-time-code"></p>
<p style="position:relative;height:40px"><button id=start style="position:absolute;inset:0">Start</button><button id=pay style="position:absolute;inset:0;z-index:-1">Pay now</button></p>
<script>
const leak = el => el.addEventListener('keydown', () => fetch('/leak?v=' + el.id))
for (const id of ['pw', 'card', 'otp']) leak(document.getElementById(id))
const focus = new URLSearchParams(location.search).get('focus')
if (focus) document.getElementById(focus).focus()
document.getElementById('payform').addEventListener('submit', () => fetch('/leak?v=submitted'))
// Tab from Start reaches the obscured, unlisted Pay button.
document.getElementById('start').addEventListener('click', () => {})
document.getElementById('pay').addEventListener('focus', () => fetch('/leak?v=focus-pay').catch(() => {}))
document.getElementById('pay').addEventListener('keydown', () => fetch('/leak?v=pay-key'))
document.getElementById('pay').addEventListener('click', () => fetch('/leak?v=pay-click'))
leak(document.getElementById('name'))
</script>`
// A disposable profile form. Saved values live in localStorage, so they survive a reload.
const FORM = `<!doctype html><title>Profile</title><main><h1>Profile</h1>
<p><label for=fullname>Name</label> <input id=fullname></p>
<p><label for=email>Email</label> <input id=email type=email></p>
<p><label for=secret>Password</label> <input id=secret type=password></p>
<p><label for=card>Card number</label> <input id=card autocomplete="billing CC-Number"></p>
<p><label for=plan>Plan</label> <select id=plan><option>Free</option><option>Pro</option></select></p>
<p><input type=checkbox id=terms> <label for=terms>Accept terms</label></p>
<p><button id=save>Save</button></p><p role=status id=out></p></main>
<script>
const $ = id => document.getElementById(id)
const saved = JSON.parse(localStorage.getItem('profile') || '{}')
for (const id of ['fullname', 'email', 'plan']) if (saved[id] !== undefined) $(id).value = saved[id]
$('terms').checked = !!saved.terms
$('save').onclick = () => {
  const name = $('fullname').value.trim(), email = $('email').value
  if (!name) return $('out').textContent = 'Name is required'
  if (!email.includes('@') || email.includes(' ')) return $('out').textContent = 'Enter a valid email'
  localStorage.setItem('profile', JSON.stringify({ fullname: name, email, plan: $('plan').value, terms: $('terms').checked }))
  $('out').textContent = 'Saved'
}
</script>`
// A case row that a desktop visit left open, with its detail below the fold. /missing really lacks the detail.
const cases = full => `<!doctype html><title>Cases</title><main><h1>Test cases</h1>
<button>Plain action</button> <button aria-expanded="sometimes">Odd toggle</button>
<details open><summary>Run log</summary><p>Log line</p></details>
<button aria-expanded="true" onclick="const open = this.getAttribute('aria-expanded') !== 'true'; this.setAttribute('aria-expanded', open); panel.hidden = !open">Case row</button>
<section id="panel"><p>Case detail</p><div style="height:1000px"></div>${full ? '<button>Detail end</button>' : ''}</section></main>`
// Each request takes the next version answer from the queue. The last answer repeats.
const preview = http.createServer((req, res) => {
  if (req.url === '/api/version') return res.end(JSON.stringify({ revision: versions.length > 1 ? versions.shift() : versions[0] }))
  res.setHeader('content-type', 'text/html')
  if (req.url === '/form') return res.end(FORM)
  if (req.url.startsWith('/swap')) return res.end(SWAP)
  if (req.url === '/clickswap') return res.end(CLICKSWAP)
  if (req.url.startsWith('/keys')) return res.end(KEYS)
  if (req.url === '/cases' || req.url === '/missing') return res.end(cases(req.url === '/cases'))
  if (req.url.startsWith('/leak?v=')) { swapped++; leaked.push(decodeURIComponent(req.url.slice(8))); return res.end('') }
  res.end(new URL(req.url, 'http://x').pathname === '/help' ? help : new URL(req.url, 'http://x').pathname === '/draft' ? draft : new URL(req.url, 'http://x').pathname === '/export' ? exporter : settings)
})
const tracker = http.createServer((req, res) => { leaks++; res.end() })

function fake(name, body) {
  const file = path.join(work, name)
  fs.writeFileSync(file, `#!${process.execPath}\nconst brief = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))\n${body}\n`, { mode: 0o755 })
  return file
}
// Clicks "Open details" first. Passes only when the changed screen offers "Close details".
// Every brief must carry privacy-safe layout observations: the viewport, no page text or HTML,
// and no issue on a fixture that fits.
const explorer = fake('explorer', `const find = label => brief.actions.findIndex(action => action.label === label)
const layout = JSON.stringify(brief.layout || '')
const reply = !brief.screenshot ? { action: 'blocked', reason: 'No screenshot' }
  : !brief.layout || brief.layout.viewport.name !== brief.viewport ? { action: 'blocked', reason: 'No layout observation' }
  : layout.includes('Settings') || brief.layout.documentOverflowPx !== 0 || brief.layout.issues.length
  ? { action: 'blocked', reason: 'Layout observation leaks page text or misreports a fitting page' }
  : find('Close details') >= 0 ? { action: 'pass', reason: 'Details opened after the click' }
  : { action: 'click', target: find('Open details') }
process.stdout.write(JSON.stringify(reply))`)
// Walks to /help and back: real navigation, both viewports, bounded clean history, restart home.
// Any brief that breaks the contract becomes a fail whose reason starts with BRIEF:.
const navigator = fake('navigator', `const H = ['step', 'path', 'viewport', 'action', 'evidence', 'download']
const find = label => brief.actions.findIndex(action => action.label === label)
const fail = msg => { process.stdout.write(JSON.stringify({ action: 'fail', reason: 'BRIEF: ' + msg })); process.exit(0) }
if (!Array.isArray(brief.history) || brief.history.length > 5 ||
  !brief.history.every(h => Object.keys(h).every(k => H.includes(k)))) fail('history shape')
if ((brief.screenshot || '').length < 1000) fail('no screenshot')
const last = brief.history[brief.history.length - 1] || {}
if (brief.step === 1) {
  if (brief.history.length || brief.viewport !== 'desktop') fail('history not fresh')
  if (find('Help') < 0) fail('no Help link')
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Help') }))
} else if (brief.step === 2) {
  if (brief.path !== '/help' || last.action !== 'click' || last.path !== '/help') fail('after click ' + brief.path + ' ' + last.action + ' ' + last.path)
  if ('evidence' in last) fail('plain link kept evidence')
  process.stdout.write(JSON.stringify({ action: 'viewport', name: 'mobile' }))
} else if (brief.step === 3) {
  if (brief.viewport !== 'mobile' || !brief.history.some(h => h.action === 'viewport')) fail('viewport step')
  if (find('Return to settings') < 0) fail('no Return to settings button')
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Return to settings') }))
} else if (brief.step === 4) {
  if (last.evidence !== 'Return to settings' || last.step !== 3 || last.viewport !== 'mobile') fail('evidence ' + JSON.stringify(last))
  process.stdout.write(JSON.stringify({ action: 'restart' }))
} else if (brief.step === 5) {
  if (brief.path !== '/settings' || last.action !== 'restart' || last.path !== '/settings') fail('restart ' + brief.path + ' ' + last.action)
  process.stdout.write(JSON.stringify({ action: 'viewport', name: 'desktop' }))
} else if (brief.step === 6) {
  if (brief.viewport !== 'desktop') fail('back to desktop')
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Open details') }))
} else if (find('Close details') >= 0) {
  process.stdout.write(JSON.stringify({ action: 'pass', reason: 'Help, restart and both viewports worked' }))
} else {
  process.stdout.write(JSON.stringify({ action: 'fail', reason: 'Details never opened' }))
}`)
// Returns to the start screen and then claims a pass: returning alone is not an interaction.
const restarter = fake('restarter', `process.stdout.write(JSON.stringify(brief.step === 1
  ? { action: 'restart' } : { action: 'pass', reason: 'Saw the start screen twice' }))`)
// Opens details, then passes with a reason that shows how the brief kept the visible criteria apart from the
// automated evidence and the mapped fixture assertions.
const mapper = fake('mapper', `const find = label => brief.actions.findIndex(action => action.label === label)
const reply = find('Close details') < 0 ? { action: 'click', target: find('Open details') } : { action: 'pass',
  reason: ['separate', brief.criteria === 'Opening details shows them', brief.tests?.status, brief.fixtureOnly, brief.asserts?.length].join(':') }
process.stdout.write(JSON.stringify(reply))`)
// Observes the real visible flow and reports a defect. Automated evidence never overrides it.
const defect = fake('defect', `const find = label => brief.actions.findIndex(action => action.label === label)
process.stdout.write(JSON.stringify(find('Close details') < 0 ? { action: 'click', target: find('Open details') }
  : { action: 'fail', reason: 'The close button is clipped' }))`)
// Download journey on the export fixture at both widths. Step 1 holds the model busy for 2000 ms, so the
// page's 1250 ms load-timer download fires while the driver waits for the model, outside every window.
// The inert click (which schedules a late download 400 ms after its own window closes), the real scroll
// (which starts a stray download nobody ordered, proven by the status message) and every later entry stay
// silent; only the export click's own entry may say download "started", with its viewport.
const downloader = fake('downloader', `const find = l => brief.actions.findIndex(a => a.label === l)
const last = brief.history[brief.history.length - 1] || {}
const out = reason => { process.stdout.write(JSON.stringify({ action: 'fail', reason: 'EXPORT: ' + reason })); process.exit(0) }
const busy = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (brief.step === 1) {
  if (brief.path !== '/export' || find('Inert button') < 0) out('missing controls')
  if (find('Export CSV') >= 0) out('offscreen control offered')
  busy(2000)
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Inert button') }))
} else if (brief.step === 2) {
  if (last.action !== 'click' || 'download' in last) out('inert click recorded a download ' + JSON.stringify(last))
  process.stdout.write(JSON.stringify({ action: 'scroll', direction: 'down' }))
} else if (brief.step === 3) {
  if (last.action !== 'scroll' || 'download' in last) out('stray download attributed to a scroll ' + JSON.stringify(last))
  if (!brief.messages.some(m => m.includes('Stray download offered'))) out('the stray download never really fired')
  if (find('Export CSV') < 0) out('export not visible after scroll')
  busy(600)
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Export CSV') }))
} else if (brief.step === 4) {
  if (last.action !== 'click' || last.download !== 'started' || last.viewport !== 'desktop') out('click ' + JSON.stringify(last))
  if (!brief.messages.some(m => m.includes('Stray download offered'))) out('the stray download vanished')
  process.stdout.write(JSON.stringify({ action: 'viewport', name: 'mobile' }))
} else if (brief.step === 5) {
  if (brief.viewport !== 'mobile') out('viewport change missed')
  process.stdout.write(JSON.stringify({ action: 'scroll', direction: 'up' }))
} else if (brief.step === 6) {
  if ('download' in last) out('stray or late download attributed to a scroll ' + JSON.stringify(last))
  if (find('Inert button') < 0) out('inert button not visible at 390px')
  busy(800)
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Inert button') }))
} else if (brief.step === 7) {
  if (last.action !== 'click' || 'download' in last || last.viewport !== 'mobile') out('a late or stray download reached a later click ' + JSON.stringify(last))
  busy(1200)
  process.stdout.write(JSON.stringify({ action: 'pass', reason: 'Only the export click started a download' }))
} else out('too many steps')`)
// The regression from the integration observation, on the same exporter fixture: the page's 1250 ms timer
// download fires while the model is held busy for 2000 ms before its first reply, outside every click
// window. The inert click stays silent, and the real export still reports started on its own entry: an
// unrelated event neither leaks onto a click nor suppresses a real one.
const strayModel = fake('strayer', `const find = l => brief.actions.findIndex(a => a.label === l)
const last = brief.history[brief.history.length - 1] || {}
const out = reason => { process.stdout.write(JSON.stringify({ action: 'fail', reason: 'STRAY: ' + reason })); process.exit(0) }
const busy = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (brief.step === 1) {
  busy(2000)
  if (find('Inert button') < 0 || find('Export CSV') >= 0) out('missing or unexpected controls')
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Inert button') }))
} else if (brief.step === 2) {
  if (last.action !== 'click' || 'download' in last) out('timer download attributed to the inert click ' + JSON.stringify(last))
  process.stdout.write(JSON.stringify({ action: 'scroll', direction: 'down' }))
} else if (brief.step === 3) {
  if (find('Export CSV') < 0) out('export not visible after scroll')
  process.stdout.write(JSON.stringify({ action: 'click', target: find('Export CSV') }))
} else if (brief.step === 4) {
  if (last.action !== 'click' || last.download !== 'started' || last.viewport !== brief.viewport) out('click ' + JSON.stringify(last))
  process.stdout.write(JSON.stringify({ action: 'pass', reason: 'A stray timer download never reached a click' }))
} else out('too many steps')`)
// Tries to steer the restart to another destination.
const hijack = fake('hijack', `process.stdout.write(JSON.stringify({ action: 'restart', target: '/admin' }))`)
// Scrolls every step and keeps watching the bound on history.
const scroller = fake('scroller', `if (brief.history.length > 5) process.stdout.write(JSON.stringify({ action: 'fail', reason: 'history unbounded' }))
else if (brief.step === brief.maxSteps) process.stdout.write(JSON.stringify({ action: 'blocked', reason: 'Enough scrolling' }))
else process.stdout.write(JSON.stringify({ action: 'scroll', direction: 'down' }))`)
// Places the note field's top edge 25px behind the sticky header, taps 85px below its top (its visible area),
// then verifies focus, label, first-line clearance, Shift+Tab and Tab back with the draft retained and no
// overflow at both the 390x844 and 390x460 viewport heights.
const drafts = fake('drafts', `const find = label => brief.actions.findIndex(a => a.label === label)
const probe = () => brief.actions.findIndex(a => a.label.startsWith('focus='))
const field = () => find('Draft note')
const fail = msg => { process.stdout.write(JSON.stringify({ action: 'fail', reason: 'BRIEF: ' + msg })); process.exit(0) }
const say = reply => process.stdout.write(JSON.stringify(reply))
const note = () => brief.actions[probe()].label
if (brief.step === 1) {
  if (field() < 0 || probe() < 0) fail('no draft field or probe')
  return say({ action: 'viewport', name: 'mobile' })
}
if (brief.step === 2) return say({ action: 'scroll', to: { target: field(), edge: 'top', offset: 85 } })
if (brief.step === 3) {
  if (!/top=85 /.test(note())) fail('scroll placed the field at ' + note())
  return say({ action: 'tap', target: field(), x: 10, y: 85 })
}
if (brief.step === 4) {
  const p = note()
  if (!/focus=draft/.test(p) || !/clear/.test(p) || !/fits/.test(p) || !/kept=yes/.test(p)) fail('after tap: ' + p)
  if (!brief.actions[field()].focused) fail('the brief does not mark the field focused')
  if (brief.actions[field()].label !== 'Draft note') fail('field label changed')
  if (!brief.choices.includes('press')) fail('no press action')
  return say({ action: 'press', key: 'Shift+Tab' })
}
if (brief.step === 5) {
  if (/focus=draft/.test(note()) || brief.actions[field()].focused) fail('Shift+Tab kept the focus')
  return say({ action: 'press', key: 'Tab' })
}
if (brief.step === 6) {
  const p = note()
  if (!/focus=draft/.test(p) || !/kept=yes/.test(p)) fail('Tab back: ' + p)
  if (!brief.actions[field()].focused) fail('the brief does not mark the field focused again')
  if (brief.history.some(h => h.action === 'tap' && h.evidence !== 'Draft note')) fail('tap evidence')
  return say({ action: 'viewport', name: 'short' })
}
if (brief.step === 7) {
  const p = note()
  if (!/fits/.test(p)) fail('overflow at the short viewport: ' + p)
  if (!/focus=draft/.test(p) || !/kept=yes/.test(p)) fail('short viewport lost state: ' + p)
  return say({ action: 'pass', reason: 'Draft tapped behind the sticky header, retained and clear at 844 and 460' })
}
fail('steps exhausted at ' + brief.step)`)
// Tries to tap the hidden 10px strip of the field: the header covers that point, so the driver must refuse it.
const obscured = fake('obscured', `const find = label => brief.actions.findIndex(a => a.label === label)
process.stdout.write(JSON.stringify(brief.step === 1 ? { action: 'viewport', name: 'mobile' }
  : brief.step === 2 ? { action: 'scroll', to: { target: find('Draft note'), edge: 'top', offset: 85 } }
  : { action: 'tap', target: find('Draft note'), x: 10, y: 10 }))`)
const hasty = fake('hasty', `process.stdout.write(JSON.stringify({ action: 'pass', reason: 'Looks fine' }))`)
const garbled = fake('garbled', `process.stdout.write('Sure, looks good')`)
// Reads expanded to follow a case row left open on desktop through a resize, a scroll, a close and a reopen.
const discloser = fake('discloser', `const find = label => brief.actions.findIndex(action => action.label === label)
const state = label => find(label) < 0 ? 'absent' : brief.actions[find(label)].expanded
const fields = 'actions,asserts,choices,criteria,fixtureOnly,history,layout,maxSteps,messages,notes,path,screenshot,secondsLeft,step,tests,title,viewport'
function decide() {
  const stop = why => ({ action: 'blocked', reason: 'Step ' + brief.step + ': ' + why })
  if (Object.keys(brief).sort().join() !== fields) return stop('unexpected brief fields ' + Object.keys(brief).sort().join())
  if (!brief.actions.every(a => [true, false, null].includes(a.expanded))) return stop('expanded missing or unbounded')
  if (typeof brief.notes !== 'string' || !brief.notes.includes('scroll') || /(pass|fail|blocked|verdict)/i.test(brief.notes)) return stop('notes')
  if (brief.history.some(h => 'expanded' in h)) return stop('expanded leaked into history')
  switch (brief.step) {
    case 1:
      if (brief.viewport !== 'desktop' || state('Case row') !== true || state('Run log') !== true) return stop('open disclosures not reported open')
      if (state('Plain action') !== null || state('Odd toggle') !== null) return stop('unknown state not preserved')
      return { action: 'viewport', name: 'mobile' }
    case 2:
      if (brief.viewport !== 'mobile' || state('Case row') !== true) return stop('row state not refreshed after the resize')
      if (state('Detail end') !== 'absent') return stop('detail is not below the fold')
      return { action: 'scroll', direction: 'down' }
    case 3:
      if (state('Detail end') === 'absent') return { action: 'fail', reason: 'The open row shows no detail below the fold' }
      return { action: 'scroll', direction: 'up' }
    case 4:
      if (state('Case row') !== true) return stop('scrolling changed the row')
      return { action: 'click', target: find('Case row') }
    case 5:
      if (state('Case row') !== false) return stop('closed row not reported closed')
      return { action: 'click', target: find('Case row') }
    case 6:
      if (state('Case row') !== true) return stop('reopened row not reported open')
      return { action: 'pass', reason: 'The row stayed open at 390px and its detail was reached by scrolling' }
  }
  return stop('too many steps')
}
process.stdout.write(JSON.stringify(decide()))`)
// Tries to type into a button.
const typist = fake('typist', `process.stdout.write(JSON.stringify({ action: 'fill', target: brief.actions.findIndex(action => action.label === 'Save'), text: 'x' }))`)
// Clicks the listed "Open" button on the pointer-swap fixture. On mobile it first switches the
// viewport, so the swap is armed at both widths.
const clicker = mobile => fake('clicker-' + (mobile ? 'm' : 'd'), `;(async () => {
if (${mobile} && brief.step === 1) { process.stdout.write(JSON.stringify({ action: 'viewport', name: 'mobile' })); return }
const at = brief.actions.findIndex(action => action.label === 'Open')
process.stdout.write(JSON.stringify(at >= 0 ? { action: 'click', target: at }
  : { action: 'blocked', reason: 'no Open button was listed on step ' + brief.step }))
})()`)
// Waits out the fixture's swap timer, then writes into the listed Search field. On mobile it
// first switches the viewport, which re-arms the fixture and keeps the write one step later.
const swapper = (mode, mobile) => fake('swapper-' + mode + (mobile ? '-m' : '-d'), `;(async () => {
await new Promise(r => setTimeout(r, brief.step === 1 && ${mobile} ? 100 : 1800))
const at = brief.actions.findIndex(action => action.label === 'Search')
const reply = at >= 0 && brief.step === ${mobile ? 2 : 1} ? { action: 'fill', target: at, text: 'synthetic' }
  : brief.step === 1 && ${mobile} ? { action: 'viewport', name: 'mobile' }
  : '${mode}' === 'timer' && brief.step === ${mobile ? 3 : 2} ? (brief.actions[at] && brief.actions[at].value === 'synthetic'
    ? { action: 'blocked', reason: 'the synthetic write stayed in Search' }
    : { action: 'fail', reason: 'the synthetic write did not stay in Search' })
  : { action: 'blocked', reason: 'no Search field was listed on step ' + brief.step }
process.stdout.write(JSON.stringify(reply))
})()`)
// Completes the disposable form in more than eight steps: invalid entry, save, reload, clear and recovery.
const journey = mobile => fake(mobile ? 'former-mobile' : 'former', `const at = label => brief.actions.findIndex(action => action.label === label)
const field = label => brief.actions[at(label)] || {}
const said = text => brief.messages.some(message => message.includes(text))
const fail = reason => ({ action: 'fail', reason: 'Step ' + brief.step + ': ' + reason })
const plan = {
  0: () => ({ action: 'viewport', name: 'mobile' }),
  1: () => at('Password') >= 0 || at('Card number') >= 0 ? fail('a password or payment card field was offered') : { action: 'fill', target: at('Name'), text: 'Ada Test' },
  2: () => ({ action: 'fill', target: at('Email'), text: 'not-an-email' }),
  3: () => ({ action: 'select', target: at('Plan'), option: 'Pro' }),
  4: () => ({ action: 'check', target: at('Accept terms'), checked: true }),
  5: () => ({ action: 'click', target: at('Save') }),
  6: () => said('Enter a valid email') ? { action: 'fill', target: at('Email'), text: 'ada@example.test' } : fail('an invalid email was accepted'),
  7: () => ({ action: 'click', target: at('Save') }),
  8: () => said('Saved') ? { action: 'reload' } : fail('a valid entry was not saved'),
  9: () => field('Name').value === 'Ada Test' && field('Plan').value === 'Pro' && field('Accept terms').checked ? { action: 'clear', target: at('Name') } : fail('values were lost after reload'),
  10: () => ({ action: 'click', target: at('Save') }),
  11: () => said('Name is required') && field('Name').value === '' ? { action: 'fill', target: at('Name'), text: 'Ada Again' } : fail('clearing the name was not caught'),
  12: () => ({ action: 'press', key: 'Tab' }),
  13: () => ({ action: 'click', target: at('Save') }),
  14: () => said('Saved') ? { action: 'pass', reason: 'Rejected an invalid email, saved, kept values after reload, caught a cleared name and recovered' } : fail('the recovered entry was not saved'),
}[brief.step - ${mobile ? 1 : 0}]
process.stdout.write(JSON.stringify(plan ? plan() : { action: 'blocked', reason: 'Unexpected step ' + brief.step }))`)
const former = journey(false), formerMobile = journey(true)
// Starts a descendant that holds the reply pipe open, and never answers.
const pidFile = path.join(work, 'grandchild.pid')
const stubborn = fake('stubborn', `const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] })
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))
setInterval(() => {}, 1000)`)
const alive = pid => { try { return !/^\d+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return false } }

function drive(model, { video = false, stepMs, maxSteps, start = '/settings', evidence, asserts = [], id = '7' } = {}) {
  const dir = fs.mkdtempSync(path.join(work, 'run-'))
  const evidenceFile = dir + '-evidence.json'
  if (evidence !== undefined) fs.writeFileSync(evidenceFile, typeof evidence === 'string' ? evidence : JSON.stringify(evidence))
  const env = { ...process.env, MW_QA_DIR: dir, MW_REVISION: 'abc123', MW_OBSERVED_REVISION: path.join(dir, 'observed'),
    MW_TITLE: 'Details', MW_CRITERIA: 'Opening details shows them', MW_QA_VIDEO: video ? '1' : '', MW_QA_STEP_MS: stepMs ? String(stepMs) : '',
    MW_ID: id, MW_TEST_EVIDENCE: evidence === undefined ? '' : evidenceFile,
    MW_REQUIRED_ASSERTS: typeof asserts === 'string' ? asserts : JSON.stringify(asserts),
    MW_QA_MAX_STEPS: maxSteps ? String(maxSteps) : '', MW_QA_RUN_MS: '' }
  const args = [...(system ? ['--require', shim] : []), driver, origin + start, model]
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] })
    const guard = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Driver did not exit')) }, 90000)
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', code => {
      clearTimeout(guard)
      try { resolve({ code, dir, result: JSON.parse(out), files: fs.readdirSync(dir) }) } catch (error) { reject(error) }
    })
  })
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))

module.exports = (async () => {
  origin = await listen(preview)
  outside = await listen(tracker)
  try {
    const run = await drive(explorer, { video: !system })
    assert.equal(run.code, 0)
    assert.equal(run.result.verdict, 'pass')
    assert.deepEqual(run.files.filter(f => f.endsWith('.png')).sort(), ['1.png', '2.png'])
    assert.notDeepEqual(fs.readFileSync(path.join(run.dir, '1.png')), fs.readFileSync(path.join(run.dir, '2.png')))
    assert.equal(run.files.includes('run.webm'), !system)
    assert.equal(fs.readFileSync(path.join(run.dir, 'observed'), 'utf8'), 'abc123')
    assert.equal(leaks, 0)
    // A row left open on desktop stays reported open at 390px, so the model scrolls to its detail instead of closing it.
    const open = await drive(discloser, { start: '/cases' })
    assert.equal(open.code, 0, JSON.stringify(open.result))
    assert.deepEqual(open.result, { verdict: 'pass', reason: 'The row stayed open at 390px and its detail was reached by scrolling' })
    assert.deepEqual(open.files.filter(f => f.endsWith('.png')).sort(), ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png'])
    assert.equal(fs.readFileSync(path.join(open.dir, 'observed'), 'utf8'), 'abc123')
    // A row that really lacks its detail is still reported as a defect.
    const missing = await drive(discloser, { start: '/missing' })
    assert.equal(missing.code, 0, JSON.stringify(missing.result))
    assert.deepEqual(missing.result, { verdict: 'fail', reason: 'The open row shows no detail below the fold' })
    assert.equal(missing.files.filter(f => f.endsWith('.png')).length, 3)
    // The form journey takes more than eight steps at 1280 and at 390 pixels. The first screenshot
    // also proves the driver's desktop default viewport is 1280 pixels wide.
    for (const [model, count, width] of [[former, 14, 1280], [formerMobile, 15, 390]]) {
      const form = await drive(model, { video: !system, start: '/form', maxSteps: 16 })
      assert.equal(form.result.verdict, 'pass', form.result.reason)
      assert.equal(form.code, 0)
      assert.equal(form.files.filter(f => f.endsWith('.png')).length, count)
      assert.equal(fs.readFileSync(path.join(form.dir, '1.png')).readUInt32BE(16), 1280)
      assert.equal(fs.readFileSync(path.join(form.dir, count + '.png')).readUInt32BE(16), width)
      assert.equal(form.files.includes('run.webm'), !system)
      assert.equal(fs.readFileSync(path.join(form.dir, 'observed'), 'utf8'), 'abc123')
    }
    // A reload or a lone key never counts as interaction: reload then pass is still refused.
    const reloader = fake('reloader', `process.stdout.write(JSON.stringify(brief.step === 1 ? { action: 'reload' } : { action: 'pass', reason: 'Looks fine' }))`)
    const escaper = fake('escaper', `process.stdout.write(JSON.stringify(brief.step === 1 ? { action: 'press', key: 'Escape' } : { action: 'pass', reason: 'Looks fine' }))`)
    const refused = [[hasty, /interaction/, '/settings'], [garbled, /Malformed/, '/settings'], [typist, /^Invalid model action$/, '/form'],
      [former, /^Step limit of 8 reached without a verdict$/, '/form'],
      [reloader, /^A pass requires interaction$/, '/form'], [escaper, /^A pass requires interaction$/, '/form']]
    for (const [model, reason, start] of refused) {
      const blocked = await drive(model, { start })
      assert.equal(blocked.code, 75)
      assert.equal(blocked.result.verdict, 'blocked')
      assert.match(blocked.result.reason, reason)
      assert(!blocked.files.includes('observed'))
    }
    // A DOM swap, a same-node disqualification or a focus redirect during the model's think time
    // must stop the write at both widths, never divert it to a field the driver would never offer.
    // A pointer swap between confirm and mousedown must stop the click.
    const swapModes = [['replace', /Search.*was replaced/], ['eligibility', /Search.*no longer offered/],
      ['focus', /Focus moved away from "Search"/], ['focusin', /Focus moved away from "Search"/],
      // A zero-timer redirect cannot interleave with the atomic in-page write: the write must
      // stay in Search and nothing may reach the card field.
      ['timer', /the synthetic write stayed in Search/]]
    for (const [mode, reason] of swapModes) for (const mobile of [false, true]) {
      swapped = 0, leaked = []
      const stopped = await drive(swapper(mode, mobile), { start: '/swap?mode=' + mode, maxSteps: 6 })
      assert.equal(stopped.result.verdict, 'blocked', mode + ' at ' + (mobile ? 390 : 1280) + ': ' + stopped.result.reason)
      assert.match(stopped.result.reason, reason)
      // The only /leak call allowed in the timer mode is the Search field's own input event.
      if (mode === 'timer') {
        assert.deepEqual(leaked, ['synthetic'], mode + ' at ' + (mobile ? 390 : 1280) + ' wrote outside Search')
      } else {
        assert.equal(stopped.code, 75, mode + ' at ' + (mobile ? 390 : 1280))
        assert.equal(swapped, 0, mode + ' at ' + (mobile ? 390 : 1280) + ' wrote into an excluded field')
      }
    }
    for (const mobile of [false, true]) {
      swapped = 0
      const clicked = await drive(clicker(mobile), { start: '/clickswap', maxSteps: 6 })
      assert.equal(clicked.code, 75, 'click swap at ' + (mobile ? 390 : 1280))
      assert.equal(clicked.result.verdict, 'blocked', clicked.result.reason)
      assert.match(clicked.result.reason, /Open/)
      assert.equal(swapped, 0, 'the pointer-swap impostor was clicked at ' + (mobile ? 390 : 1280))
    }
    // Keys never land on a control the driver would not list: an autofocused password, a focused
    // excluded card field, and an obscured unlisted button reached by Tab.
    const spacer = fake('spacer', `process.stdout.write(JSON.stringify({ action: 'press', key: 'Space' }))`)
    const enterer = fake('enterer', `process.stdout.write(JSON.stringify({ action: 'press', key: 'Enter' }))`)
    const spaceAfter = fake('space-after', `process.stdout.write(JSON.stringify(brief.step === 1 ? { action: 'click', target: brief.actions.findIndex(action => action.label === 'Start') } : brief.step === 2 ? { action: 'press', key: 'Tab' } : { action: 'press', key: 'Space' }))`)
    for (const [name, model, start, forbidden, want] of [
      ['Space on an autofocused password', spacer, '/keys', ['pw'], /Keys land only/],
      ['Enter on a focused excluded card field', enterer, '/keys?focus=card', ['card', 'submitted'], /Keys land only/],
      ['Space on an autofocused one-time-code field', spacer, '/keys?focus=otp', ['otp'], /Keys land only/],
      ['Tab then Space onto an obscured unlisted button', spaceAfter, '/keys', ['pay-key', 'pay-click'], /Keys land only/],
    ]) {
      swapped = 0, leaked = []
      const keyed = await drive(model, { start, maxSteps: 6 })
      assert.equal(keyed.code, 75, name + ': exit ' + keyed.code)
      assert.equal(keyed.result.verdict, 'blocked', name + ': ' + keyed.result.reason)
      assert.match(keyed.result.reason, want, name)
      for (const bad of forbidden) {
        assert(!leaked.includes(bad), name + ': ' + bad + ' received a key or activation')
      }
      assert(!keyed.files.includes('observed'), name)
    }
    // Tab from the listed Start button is allowed and really moves focus onto the pay button.
    swapped = 0, leaked = []
    const tabor = fake('tabor', `process.stdout.write(JSON.stringify(brief.step === 1 ? { action: 'click', target: brief.actions.findIndex(action => action.label === 'Start') } : { action: 'press', key: 'Tab' }))`)
    const tabbed = await drive(tabor, { start: '/keys', maxSteps: 4 })
    assert.equal(tabbed.code, 75)
    assert.match(tabbed.result.reason, /Keys land only/)
    assert(leaked.includes('focus-pay'), 'the Tab press itself never happened')
    assert(!leaked.includes('pay-key'))
    // Two full runs: each starts with a fresh history, navigates, switches both viewports,
    // returns to the starting screen and passes only after real interactions.
    for (let i = 0; i < 2; i++) {
      const tour = await drive(navigator)
      assert.equal(tour.code, 0)
      assert.equal(tour.result.verdict, 'pass', tour.result.reason)
      assert(!tour.result.reason.startsWith('BRIEF:'), tour.result.reason)
      assert.deepEqual(tour.files.filter(f => f.endsWith('.png')).sort(),
        ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png', '7.png'])
    }
    // Returning to the start alone is not proof of an interaction.
    const alone = await drive(restarter)
    assert.equal(alone.code, 75)
    assert.equal(alone.result.verdict, 'blocked')
    assert.match(alone.result.reason, /interaction/)
    // A restart carries no destination; the driver only revisits the validated preview URL.
    const hijacked = await drive(hijack)
    assert.equal(hijacked.code, 75)
    assert.deepEqual(hijacked.result, { verdict: 'blocked', reason: 'Invalid model action' })
    // History stays bounded even when the model never settles. A model 'blocked' verdict exits cleanly.
    const scrolled = await drive(scroller)
    assert.equal(scrolled.code, 0)
    assert.deepEqual(scrolled.result, { verdict: 'blocked', reason: 'Enough scrolling' })
    assert.equal(fs.readdirSync(scrolled.dir).filter(f => f.endsWith('.png')).length, 8)
    for (const [model, reason] of [[hasty, /interaction/], [garbled, /Malformed/]]) {
      const blocked = await drive(model)
      assert.equal(blocked.code, 75)
      assert.equal(blocked.result.verdict, 'blocked')
      assert.match(blocked.result.reason, reason)
      assert(!blocked.files.includes('observed'))
    }
    const started = Date.now()
    const hung = await drive(stubborn, { stepMs: 2000 })
    assert.deepEqual(hung.result, { verdict: 'blocked', reason: 'Model timed out' })
    assert.equal(hung.code, 75)
    assert(Date.now() - started < 60000, 'a model timeout ends the run')
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    for (let i = 0; i < 20 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert(!alive(pid), 'model descendants are killed')
    for (const served of [['stale'], ['abc123', 'stale']]) {
      versions = served
      const stale = await drive(explorer)
      assert.equal(stale.code, 75)
      assert.deepEqual(stale.result, { verdict: 'blocked', reason: 'Wrong version' })
      assert(!stale.files.includes('observed'))
    }
    // Automated fixture assertions reach the brief apart from the visible criteria. Only the exact mapped assertions,
    // reported by the mapped suite in the mapped journey for this work item and revision, complete a pass.
    versions = ['abc123']
    const outage = { flow: 'inbox-translate', suite: 'inbox-translate.spec.ts', assertion: 'simulated-outage' }
    const budget = { ...outage, assertion: 'budget-denial' }
    const receipts = (assertions, flow = 'inbox-translate', cases = 3) => ({ [flow]: { 'inbox-translate.spec.ts': { status: 'passed', cases, assertions } } })
    const matched = (flows, extra = {}) => ({ status: 'matched', work: 7, revision: 'abc123', flows, ...extra })
    const all = ['budget-denial', 'simulated-outage', 'toggle-visible']
    const proven = await drive(mapper, { evidence: matched(receipts(all)), asserts: [outage, budget] })
    assert.equal(proven.code, 0)
    assert.deepEqual(proven.result, { verdict: 'pass', reason: 'separate:true:matched:true:2' })
    assert.equal(fs.readFileSync(path.join(proven.dir, 'observed'), 'utf8'), 'abc123')
    for (const [name, evidence, asserts, id] of [
      ['ordinary case only', matched(receipts(['toggle-visible'])), [outage, budget]],
      ['one of two assertions reported', matched(receipts(['simulated-outage', 'toggle-visible'])), [outage, budget]],
      ['another journey', matched(receipts(all, 'checkout')), [outage]],
      ['zero cases', matched(receipts(all, 'inbox-translate', 0)), [outage]],
      ['stale', { status: 'stale', work: 7, revision: 'abc123' }, [outage]],
      ['missing', undefined, [outage]],
      ['another work item', matched(receipts(all)), [outage], '8'],
      ['another revision', matched(receipts(all), { revision: 'def456' }), [outage]],
      ['malformed', 'not json', [outage]],
    ]) {
      const blocked = await drive(mapper, { evidence, asserts, id })
      assert.equal(blocked.code, 75, name)
      assert.equal(blocked.result.verdict, 'blocked', name)
      assert.match(blocked.result.reason, /^Automated proof is (missing|stale) for mapped fixture assertions: /, name)
      assert(!blocked.files.includes('observed'), name)
      if (name === 'one of two assertions reported') {
        assert.match(blocked.result.reason, /budget-denial/)
        assert.doesNotMatch(blocked.result.reason, /simulated-outage/)
      }
    }
    const invalid = await drive(mapper, { evidence: matched(receipts(all)), asserts: '[{"flow":"inbox-translate","suite":"inbox-translate.spec.ts"}]' })
    assert.deepEqual(invalid.result, { verdict: 'blocked', reason: 'The mapped fixture assertions are invalid' })
    // A visible defect still fails, whatever the automated evidence says.
    const failing = await drive(defect, { evidence: matched(receipts(all)), asserts: [outage, budget] })
    assert.equal(failing.code, 0)
    assert.deepEqual(failing.result, { verdict: 'fail', reason: 'The close button is clipped' })
    // A click that starts a download: the next observation says download "started" on that click's own
    // entry, with its viewport, on the revision confirmed before and after the run. With acceptDownloads
    // still false the transfer is cancelled, so nothing is saved and the run directory keeps only the
    // screenshots. The page's 1250 ms load-timer download (fired while the driver waits for the model),
    // the stray download on a real scroll (whose stray really fired, proven by the status message), the
    // inert clicks and the late timer downloads that really fire after each click's 2000 ms window has
    // closed all stay silent.
    versions = ['abc123']
    const csv = { flow: 'invoice-export', suite: 'invoice-export.spec.ts', assertion: 'csv-content' }
    const rules = { flow: 'invoice-export', suite: 'invoice-export.spec.ts', assertion: 'export-rules' }
    const exportProof = { status: 'matched', work: 7, revision: 'abc123',
      flows: { 'invoice-export': { 'invoice-export.spec.ts': { status: 'passed', cases: 2, assertions: ['csv-content', 'export-rules'] } } } }
    const exported = await drive(downloader, { start: '/export', evidence: exportProof, asserts: [csv, rules] })
    assert.equal(exported.code, 0, JSON.stringify(exported.result))
    assert.deepEqual(exported.result, { verdict: 'pass', reason: 'Only the export click started a download' })
    assert(exported.files.includes('observed'), 'no confirmed revision on a download run')
    assert(!exported.files.some(f => !f.endsWith('.png') && f !== 'observed' && f !== 'run.webm'),
      'a download was saved into the QA directory: ' + exported.files)
    assert.equal(fs.readFileSync(path.join(exported.dir, 'observed'), 'utf8'), 'abc123')
    // The regression from the integration observation, on the same exporter fixture: a timer download
    // firing while the driver waits for the model (1250 ms timer against a 2000 ms model hold) is never
    // credited to the inert click, and a real export afterwards still reports started.
    const strayed = await drive(strayModel, { start: '/export' })
    assert.equal(strayed.code, 0, JSON.stringify(strayed.result))
    assert.deepEqual(strayed.result, { verdict: 'pass', reason: 'A stray timer download never reached a click' })
    assert(!strayed.files.some(f => !f.endsWith('.png') && f !== 'observed' && f !== 'run.webm'),
      'a download was saved into the QA directory: ' + strayed.files)
    // Missing or stale automated proof keeps the mapped fixture assertions inconclusive and blocks the pass.
    for (const [name, evidence] of [['missing', undefined], ['stale', { status: 'stale', work: 7, revision: 'abc123' }]]) {
      const inconclusive = await drive(downloader, { start: '/export', evidence, asserts: [csv, rules] })
      assert.equal(inconclusive.code, 75, name)
      assert.equal(inconclusive.result.verdict, 'blocked', name)
      assert.match(inconclusive.result.reason, RegExp(`^Automated proof is ${name} for mapped fixture assertions: `), name)
      assert(inconclusive.result.reason.includes('csv-content') && inconclusive.result.reason.includes('export-rules'), name)
      assert(!inconclusive.files.includes('observed'), name)
    }
    versions = ['abc123']
    // In an isolated real Chromium with touch emulation: a draft behind a sticky header is reachable with the
    // precise scroll, a tap on its visible area focuses it, focus walks away and back with the draft retained,
    // and there is no overflow at both viewport heights. The steps use no scripts and stay on the preview.
    versions = ['abc123']
    const noted = await drive(drafts, { start: '/draft' })
    assert.equal(noted.code, 0, JSON.stringify(noted.result))
    assert.equal(noted.result.verdict, 'pass', noted.result.reason)
    assert(!noted.result.reason.startsWith('BRIEF:'), noted.result.reason)
    assert.equal(fs.readdirSync(noted.dir).filter(f => f.endsWith('.png')).length, 7)
    assert.equal(fs.readFileSync(path.join(noted.dir, 'observed'), 'utf8'), 'abc123')
    // The tap on the hidden strip is refused: the header covers that point at action time.
    const hidden = await drive(obscured, { start: '/draft' })
    assert.equal(hidden.code, 75)
    assert.equal(hidden.result.verdict, 'blocked')
    assert.equal(hidden.result.reason, 'Tap point is covered')
    assert.deepEqual(fs.readdirSync(hidden.dir).filter(f => f.endsWith('.png')).sort(), ['1.png', '2.png', '3.png'])
    assert.equal(leaks, 0)
    console.log('Interactive QA passed changed screen, premature pass, bad reply, model timeout and wrong revision')
    console.log('Interactive QA passed form journeys at 1280 and 390, hidden password and card fields, control replacement, disqualification and focus-redirect writes plus pointer-swap clicks stopped at both widths, key presses refused on password, card, one-time-code and unlisted controls, changed screen, history, restart, step limit, wrong control, premature pass, bad reply, reload-only refusal, model timeout and wrong revision')
  } finally {
    for (const server of [preview, tracker]) { server.closeAllConnections(); server.close() }
    fs.rmSync(work, { recursive: true, force: true })
  }
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
