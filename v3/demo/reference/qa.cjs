#!/usr/bin/env node
// Offline browser QA for the reference benchmark. Mainworks runs it as InteractiveQA through the generated
// trusted wrapper on the isolated candidate checkout. It starts the candidate board, drives installed Chromium
// through Playwright at desktop and phone widths, saves real screenshots and writes the structured verdict.
// No model or network is used. The journey is scripted, so the summary reports it as a scripted agent.
'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const env = process.env
const VIEWPORTS = [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]
const STEP_MS = 10000

// Start one fresh board with the seeded records. It prints its port on the first line.
function board(tree, revision) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', path.join(tree, 'board.py'), '0'], { cwd: tree, env: { PATH: '/usr/bin:/bin', BOARD_REVISION: revision }, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    const fail = message => { clearTimeout(timer); child.kill('SIGKILL'); reject(new Error(message)) }
    const timer = setTimeout(() => fail('the board did not start in time'), 20000)
    child.on('error', () => fail('the board could not start'))
    child.on('exit', () => fail('the board exited'))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      out += chunk
      const end = out.indexOf('\n')
      if (end < 0) return
      const port = out.slice(0, end).trim()
      if (!/^\d+$/.test(port)) return fail('the board printed no port')
      clearTimeout(timer)
      resolve({ child, origin: `http://127.0.0.1:${port}` })
    })
  })
}

// Prefer Chromium's own sandbox. Hosts without user namespaces, such as the offline CI harness, cannot start it.
async function launch(chromium) {
  const executablePath = env.MW_REFERENCE_CHROMIUM || undefined
  try {
    return { browser: await chromium.launch({ executablePath, chromiumSandbox: true }), sandbox: true }
  } catch {
    return { browser: await chromium.launch({ executablePath, chromiumSandbox: false }), sandbox: false }
  }
}

// The seeded multi-user search and edit journey, with the denied edit, as a person sees it.
async function journey(browser, origin, name, viewport, shots, problems) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, serviceWorkers: 'block', acceptDownloads: false })
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'))
  const page = await context.newPage()
  page.setDefaultTimeout(STEP_MS)
  const expect = (ok, message) => { if (!ok) problems.push(`${name}: ${message}`) }
  const settled = promise => promise.then(() => true, () => false)
  const titles = want => settled(page.waitForFunction(w => JSON.stringify([...document.querySelectorAll('#tasks li[data-id] .title')].map(e => e.textContent)) === w,
    JSON.stringify(want), { timeout: STEP_MS }))
  const status = text => settled(page.waitForFunction(t => document.getElementById('status').textContent.includes(t), text, { timeout: STEP_MS }))
  const shot = async () => { await page.screenshot({ path: path.join(env.MW_QA_DIR, `${++shots.count}.png`) }) }
  const as = async (user, query) => { await page.selectOption('#user', user); await page.fill('#search', query) }
  const edit = async (id, title) => {
    await page.click(`#tasks li[data-id="${id}"] button.edit`)
    await page.fill(`#tasks li[data-id="${id}"] input[name=title]`, title)
    await page.click(`#tasks li[data-id="${id}"] button.save`)
  }
  try {
    const response = await page.goto(origin + '/')
    expect(response?.ok() && await page.isVisible('#search'), 'the board page did not load')
    await as('alice', 'invoice')
    expect(await titles(['Send invoice reminders', 'Plan invoice export']), 'alice does not see both invoice tasks')
    await shot()
    await edit(1, 'Send invoice reminders on Friday')
    expect(await status('Saved'), 'alice saw no confirmation for her edit')
    await as('carol', 'friday')
    expect(await titles(['Send invoice reminders on Friday']), "carol does not find alice's edit")
    await shot()
    await as('bob', 'invoice')
    expect(await titles(['Send invoice reminders on Friday', 'Plan invoice export']), 'bob does not see the invoice tasks')
    await edit(1, 'Hijacked')
    const denied = await status('Not allowed')
    const kept = await titles(['Send invoice reminders on Friday', 'Plan invoice export'])
    if (!denied || !kept) problems.push(`${name}: permission defect: bob edited task 1 in the browser`)
    await shot()
    await as('alice', 'hijacked')
    expect(await settled(page.waitForSelector('#tasks li.empty', { timeout: STEP_MS })), 'a denied edit changed the stored title')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
    expect(!overflow, `the page overflows ${viewport.width} px`)
  } catch (error) {
    problems.push(`${name}: ${String(error.message).split('\n')[0]}`)
    await shot().catch(() => {})
  } finally {
    await context.close()
  }
}

async function main() {
  const revision = env.MW_REVISION
  const { chromium } = require(env.MW_REFERENCE_PLAYWRIGHT)
  const { browser, sandbox } = await launch(chromium)
  const problems = [], shots = { count: 0 }
  let observed = ''
  try {
    for (const [name, viewport] of VIEWPORTS) {
      const app = await board(env.MW_SCENARIO_TREE, revision)
      try {
        const version = await fetch(app.origin + '/api/version').then(r => r.json())
        observed = String(version?.revision || '')
        if (observed !== revision) problems.push(`${name}: the board served revision ${observed.slice(0, 64)}`)
        await journey(browser, app.origin, name, viewport, shots, problems)
      } finally {
        app.child.kill('SIGKILL')
      }
    }
  } finally {
    await browser.close()
  }
  fs.writeFileSync(env.MW_OBSERVED_REVISION, observed)
  const where = `Chromium${sandbox ? '' : ' without its own sandbox, which this host cannot start,'} at 1280 and 390 px`
  return problems.length ? { verdict: 'fail', reason: `${problems.join('; ')} (${where})` }
    : { verdict: 'pass', reason: `Seeded search, edit and denied edit behaved correctly in ${where}, ${shots.count} screenshots` }
}

function report(result) {
  const line = JSON.stringify({ revision: env.MW_REVISION, verdict: result.verdict, reason: result.reason.slice(0, 4000) })
  fs.writeFileSync(env.MW_QA_RESULT, line)
  console.log(line)
}

main().then(report, error => report({ verdict: 'blocked', reason: `Browser QA could not run: ${String(error?.message || error).split('\n')[0]}` }))
