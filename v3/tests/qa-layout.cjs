// To run on its own with Playwright and Chromium: CHROMIUM=/usr/bin/chromium NODE_PATH=/work/node_modules node v3/tests/qa-layout.cjs.
// The offline browser harness runs this after v3/tests/qa-interactive.cjs with CHROMIUM set.
// Loads offline Chromium fixtures at 390 and 1280 and checks the layout observations that
// qa-interactive.cjs adds to every model brief: a long unbroken label inside a nested table and
// an overflow-hidden box are reported as clipped, an intentional scroller is an observation
// (scrollable, never a defect), and correctly wrapped content reports nothing. The document-width
// check that journey tests used before sees none of the clipping.
// Cleanup regression: with CHROMIUM missing, launch fails and the test must still exit 1 promptly,
// never hanging on its open server listener. That is re-run in a child with CHROMIUM=/missing.
// Install regression: the driver loads its layout probe from its own directory, so a fresh copy of
// both files must work, and the docs' copy step must name both files.
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { chromium } = require('playwright')
const { observeLayout } = require('../scripts/qa-layout.cjs')

// A campaign name longer than a mobile column, as in the reported candidate defect.
const label = 'Q4 Retention Campaign With A Very Long Unbreakable Name'.repeat(4)
const pages = {
  nested: `<!doctype html><title>Clipped column</title><style>body{margin:0}.wrap{overflow:hidden}</style>
    <div class=wrap><table style="table-layout:fixed;width:100%"><tr><td style="padding:8px">Status</td>
    <td style="padding:8px;white-space:nowrap">${label}</td></tr></table></div>`,
  hidden: `<!doctype html><title>Hidden overflow</title><style>body{margin:0}.clip{overflow:hidden}</style>
    <div class=clip><p style="white-space:nowrap;margin:8px 0">${label}</p></div>`,
  scroll: `<!doctype html><title>Intentional scroller</title><style>body{margin:0}.row{overflow-x:auto}</style>
    <div class=row role=region aria-roledescription="carousel"><table style="width:1600px"><tr><td>One</td><td>Two</td></tr></table></div>`,
  wrapped: `<!doctype html><title>Wrapped label</title><style>body{margin:0}</style>
    <p style="margin:8px">${label}</p>`,
}

async function main() {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(pages[new URL(req.url, 'http://x').searchParams.get('page')]) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let browser
  try {
    // Same launch options as the other offline browser fixtures (product, factory, metrics):
    // the harness-provided system Chromium. Launch failure must clean up, see the child check.
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
    for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
      const page = await context.newPage()
      const documentOnly = async () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      const probe = name => page.evaluate(observeLayout, name)

      await page.goto(`http://127.0.0.1:${server.address().port}/?page=nested`)
      // The old document-width journey check passes while the campaign name is cut off inside the table.
      assert.equal(await documentOnly(), 0, `document check misses nested clipping at ${width}`)
      let layout = await probe('check')
      assert.deepEqual(layout.viewport, { name: 'check', width, height: 844 })
      assert.equal(layout.documentOverflowPx, 0)
      assert.ok(layout.issues.length >= 1, `nested clipping seen at ${width}`)
      assert.equal(layout.issues[0].mode, 'clipped', `nested clipping mode at ${width}`)
      assert.ok(layout.issues[0].overflowPx > 100, `nested clipping size at ${width}`)
      assert.ok(layout.issues[0].box.width <= width + 8, `rough geometry fits the viewport at ${width}`)

      await page.goto(`http://127.0.0.1:${server.address().port}/?page=hidden`)
      assert.equal(await documentOnly(), 0, `document check misses hidden overflow at ${width}`)
      layout = await probe('check')
      assert.equal(layout.issues[0].mode, 'clipped', `hidden overflow mode at ${width}`)

      await page.goto(`http://127.0.0.1:${server.address().port}/?page=scroll`)
      layout = await probe('check')
      assert.deepEqual(layout.issues.map(i => i.mode), ['scrollable'], `intentional scroller observed, not judged, at ${width}`)

      await page.goto(`http://127.0.0.1:${server.address().port}/?page=wrapped`)
      assert.equal(await documentOnly(), 0)
      layout = await probe('check')
      assert.deepEqual(layout.issues, [], `wrapped content reports nothing at ${width}`)

      // Privacy: observations carry kinds, modes and rough geometry only.
      const seen = JSON.stringify(await (async () => {
        const out = []
        for (const name of ['nested', 'hidden', 'scroll', 'wrapped']) {
          await page.goto(`http://127.0.0.1:${server.address().port}/?page=${name}`)
          out.push(await probe('check'))
        }
        return out
      })())
      for (const leak of [label.slice(0, 12), '<td', 'html', 'http', '.wrap', '.clip', 'Status']) assert.ok(!seen.includes(leak), `observation leaks ${leak}`)
      for (const issue of JSON.parse(seen).flatMap(l => l.issues)) {
        assert.match(issue.kind, /^(table|image|media|control|text|box)$/, 'safe element kind')
        assert.match(issue.mode, /^(clipped|scrollable|overflows)$/, 'overflow mode')
        assert.ok(Object.keys(issue).every(key => ['kind', 'mode', 'overflowPx', 'box'].includes(key)), 'bounded fields')
        assert.ok(issue.overflowPx < 100000 && issue.overflowPx % 8 === 0, 'rough geometry')
      }
      await context.close()
    }
  } finally {
    // Even when launch fails, the listener must not strand the process: drop keep-alive
    // connections and close the server before reporting.
    try { await browser?.close() } finally { server.closeAllConnections(); server.close() }
  }
}

// Deployment: the docs copy the driver and its companion probe into /opt/mainworks/qa together,
// and the driver loads the probe from its own directory. Copy both files into a fresh directory
// exactly as an installation would and check the copied driver still finds its probe there.
function checkInstall() {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-qa-install-'))
  try {
    for (const name of ['qa-interactive.cjs', 'qa-layout.cjs'])
      fs.copyFileSync(path.join(__dirname, '../scripts', name), path.join(fresh, name))
    // Resolve exactly as the copied driver's require('./qa-layout.cjs') would.
    const probePath = require.resolve('./qa-layout.cjs', { paths: [fresh] })
    assert.equal(path.dirname(probePath), fresh, 'copied probe sits beside the copied driver')
    const copied = require(probePath)
    assert.equal(typeof copied.observeLayout, 'function', 'copied probe exports observeLayout')
    // The docs' install and upgrade steps must name all three files, new and upgraded installations alike.
    const docs = fs.readFileSync(path.join(__dirname, '../docs/qa.md'), 'utf8')
    assert.match(docs, /Copy `qa-interactive\.cjs`, `qa-layout\.cjs` and `qa-interactive-wrapper\.cjs`/, 'install step names all three scripts')
    assert.match(docs, /Install the new `qa-interactive\.cjs`, `qa-layout\.cjs` and `qa-interactive-wrapper\.cjs`/, 'upgrade step names all three scripts')
  } finally { fs.rmSync(fresh, { recursive: true, force: true }) }
}

module.exports = (async () => {
  await main()
  checkInstall()
  // Regression: a failed Chromium launch must exit 1 promptly, not hang on the open listener.
  // The child re-runs this file and skips spawning its own child, so the guard cannot recurse.
  if (!process.env.MW_QA_LAYOUT_CHILD) {
    const child = spawn(process.execPath, [__filename], {
      env: { ...process.env, MW_QA_LAYOUT_CHILD: '1', CHROMIUM: '/missing' }, stdio: 'ignore' })
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('qa-layout did not exit after launch failure')) }, 30000)
      child.on('exit', (exitCode, signal) => { clearTimeout(timer); resolve(signal ? -1 : exitCode) })
      child.on('error', error => { clearTimeout(timer); reject(error) })
    })
    assert.equal(code, 1, 'launch failure exits 1')
  }
  console.log('Layout observations pass at 390 and 1280: clipping seen, scrollers observed, wrapped content clean')
  console.log('Copied driver and probe load from a fresh install directory')
  console.log('Launch failure exits cleanly: no stranded server or process')
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
