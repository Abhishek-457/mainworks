// Tests qa-interactive-wrapper.cjs with fixture launchers, drivers and a fake model: node v3/tests/qa-interactive-wrapper.cjs
// The offline browser harness runs it after qa-interactive.cjs. With Playwright's Chromium installed and CHROMIUM unset,
// it also runs the real qa-interactive.cjs end to end with video.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const wrapper = path.join(__dirname, '../scripts/qa-interactive-wrapper.cjs')
const { checkScenarios, selectScenario, loadScenarios, readEvidence } = require(wrapper)
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-qa-wrapper-test-')))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function script(name, body) {
  const file = path.join(work, name)
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 })
  return file
}
const logOf = name => path.join(work, name + '.log.json')
const readLog = name => JSON.parse(fs.readFileSync(logOf(name), 'utf8'))
const alive = pid => {
  try { return !/^\d+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch {}
  if (fs.existsSync('/proc/self/stat')) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
async function gone(pids) {
  assert(pids.every(pid => Number.isInteger(pid) && pid > 1), 'recorded process IDs')
  for (let i = 0; i < 50 && pids.some(alive); i++) await sleep(100)
  assert(!pids.some(alive), 'every preview and driver process is stopped')
}
// The wrapper's scratch directory lives under the run's TMPDIR and must be removed on every exit path.
async function cleaned(dir) {
  const tmp = path.join(dir, 'tmp')
  for (let i = 0; i < 50 && fs.readdirSync(tmp).length; i++) await sleep(100)
  assert.deepEqual(fs.readdirSync(tmp), [], 'the scratch directory is removed')
}

// Each launcher records its environment and process IDs, serves a fixture and keeps a descendant running.
const PAGE = `<!doctype html><title>Fixture</title><main><h1>Settings</h1>
<button onclick="this.hidden=true;details.hidden=false">Open details</button>
<section id=details hidden><p>Details visible</p><button>Close details</button></section></main>`
function launcher(name, announce) {
  return script(name, `const fs = require('node:fs'), http = require('node:http')
const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(logOf(name))}, JSON.stringify({ pids: [process.pid, grandchild.pid], env: process.env }))
const page = ${JSON.stringify(PAGE)}
const server = http.createServer((req, res) => {
  if (req.url === '/api/version') return res.end(JSON.stringify({ revision: process.env.MW_REVISION }))
  res.setHeader('content-type', 'text/html')
  res.end(page)
})
server.listen(0, '127.0.0.1', () => { ${announce} })`)
}
const preview = launcher('preview', "process.stdout.write('http://127.0.0.1:' + server.address().port + '\\n')")
const remote = launcher('remote', "process.stdout.write('http://203.0.113.5:8080\\n')")
const silent = launcher('silent', '')

// Each driver stands in for qa-interactive.cjs. It records what it received and writes chosen evidence.
function driver(name, body) {
  return script(name, `const fs = require('node:fs'), path = require('node:path')
fs.writeFileSync(${JSON.stringify(logOf(name))}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env: process.env }))
const at = name => path.join(process.env.MW_QA_DIR, name)
const shot = n => fs.writeFileSync(at(n + '.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))
const video = () => fs.writeFileSync(at('run.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]))
const observe = revision => fs.writeFileSync(process.env.MW_OBSERVED_REVISION, revision)
const say = (verdict, reason, code = 0) => { console.log(JSON.stringify({ verdict, reason })); process.exitCode = code }
fetch(new URL(process.argv[2]).origin + '/api/version').then(response => response.json()).then(({ revision }) => { ${body} })`)
}
const passing = driver('passing', "shot(1); shot(2); video(); observe(revision); say('pass', 'Details opened after the click')")
const noVideo = driver('no-video', "shot(1); observe(revision); say('pass', 'Looks fine')")
const modelError = driver('model-error', "shot(1); say('blocked', 'Model unavailable', 75)")
const failing = driver('failing', "shot(1); video(); observe(revision); say('fail', 'The close button is clipped')")
const stale = driver('stale', "shot(1); video(); observe('stale'); say('pass', 'Looks fine')")
const crash = driver('crash', 'process.exit(3)')
// Writes more than eight screenshots, the tenth of them invalid.
const many = driver('many', "for (let n = 1; n <= 9; n++) shot(n); fs.writeFileSync(at('10.png'), 'not a png'); video(); observe(revision); say('pass', 'Long journey')")
// Holds the run open and starts a helper in its own process group, as Chromium and model calls do.
const slow = driver('slow', `shot(1)
const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })
fs.writeFileSync(${JSON.stringify(logOf('slow-helper'))}, String(helper.pid))
setInterval(() => {}, 1000)`)
const model = script('model', "process.stdout.write('{}')")
const refuser = script('refuser', 'process.exit(78)') // A launcher that does not provide the requested fixture.

function start(args, env = {}) {
  const dir = fs.mkdtempSync(path.join(work, 'run-'))
  const tree = path.join(dir, 'tree'), qa = path.join(dir, 'qa'), tmp = path.join(dir, 'tmp')
  for (const folder of [tree, qa, tmp]) fs.mkdirSync(folder)
  const environment = { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'never-forward', MW_ID: '7', MW_BASE: 'base123', MW_ENVIRONMENT: 'candidate', TMPDIR: tmp,
    MW_REVISION: 'abc123', MW_TITLE: 'Details', MW_CRITERIA: 'Opening details shows them', MW_SCENARIO_TREE: tree, MW_QA_DIR: qa,
    MW_OBSERVED_REVISION: path.join(dir, 'observed'), MW_QA_RESULT: path.join(dir, 'result.json'), ...env }
  for (const key of Object.keys(environment)) if (environment[key] === undefined) delete environment[key]
  const argv = typeof args === 'function' ? args(tree) : args
  const child = spawn(process.execPath, [wrapper, ...argv], { cwd: dir, env: environment, stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  const done = new Promise((resolve, reject) => {
    const guard = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Wrapper did not exit')) }, 300000)
    child.on('close', code => {
      clearTimeout(guard)
      const file = path.join(dir, 'result.json')
      resolve({ code, dir, out, files: fs.readdirSync(qa).sort(), result: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null })
    })
  })
  return { child, done }
}
const wrap = (args, env) => start(args, env).done
const base = ['--launcher', preview, '--model', model, '--path', '/help']

// Builds a driver entry outside any checkout that loads the real qa-interactive.cjs. With CHROMIUM set, as in the
// offline browser harness, it checks that the driver requests the Chromium sandbox, launches that browser without it
// and records no video, because the harness has neither. Returns null when no browser is available.
function realDriver() {
  const real = path.join(__dirname, '../scripts/qa-interactive.cjs'), system = process.env.CHROMIUM || null
  if (!system) {
    try {
      if (!fs.existsSync(require('playwright').chromium.executablePath())) return null
    } catch {
      return null
    }
  }
  const file = path.join(work, 'real-driver.cjs')
  fs.writeFileSync(file, `const real = ${JSON.stringify(real)}, system = ${JSON.stringify(system)}
const { chromium } = require('node:module').createRequire(real)('playwright')
if (system) {
  const launch = chromium.launch.bind(chromium)
  chromium.launch = async options => {
    if (options?.chromiumSandbox !== true) throw Error('Driver must request the Chromium sandbox')
    const browser = await launch({ ...options, executablePath: system, chromiumSandbox: false })
    const newContext = browser.newContext.bind(browser)
    browser.newContext = ({ recordVideo, ...rest } = {}) => newContext(rest)
    return browser
  }
}
require(real)
`)
  return file
}

// Runs the real wrapper with the real driver, a fixture preview and scripted models: a plain run, then the Test
// Runner evidence cases against a scenario that maps two fixture-only assertions.
async function endToEnd(fixtures) {
  const real = realDriver()
  if (!real) return false
  const system = Boolean(process.env.CHROMIUM)
  const model = (name, verdict) => script(name, `const brief = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
const find = label => brief.actions.findIndex(action => action.label === label)
process.stdout.write(JSON.stringify(find('Close details') >= 0 ? ${verdict}
  : { action: 'click', target: find('Open details') }))`)
  const explorer = model('explorer', "{ action: 'pass', reason: 'Details opened after the click' }")
  const defect = model('defect', "{ action: 'fail', reason: 'The close button is clipped' }")
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright')
  // The driver passed when it wrote the observed revision. Without a video the wrapper then blocks for it.
  const passed = run => {
    assert.equal(run.code, 0)
    assert.equal(fs.readFileSync(path.join(run.dir, 'observed'), 'utf8'), 'abc123', run.result.reason)
    if (system && run.result.verdict === 'blocked') assert.equal(run.result.reason, 'A pass requires a video recording')
    else assert.equal(run.result.verdict, 'pass', run.result.reason)
  }
  let run = await wrap(['--launcher', preview, '--model', explorer, '--path', '/settings', '--driver', real], { PLAYWRIGHT_BROWSERS_PATH: browsers })
  passed(run)
  if (!system) assert.deepEqual(run.files, ['1.png', '2.png', 'run.webm'])
  await gone(readLog('preview').pids)

  const scenarios = path.join(work, 'evidence-scenarios.json'), evidence = path.join(work, 'run-evidence.json')
  const flow = 'inbox-translate', suite = 'inbox-translate.spec.ts'
  fs.writeFileSync(scenarios, JSON.stringify({ version: 1, fixtures: ['synthetic'], default: 'inbox', scenarios: { inbox: {
    fixture: 'synthetic', path: '/settings', asserts: [{ flow, suite, assertion: 'simulated-outage' }, { flow, suite, assertion: 'budget-denial' }] } } }))
  const receipts = (assertions, name = flow) => ({ [name]: { [suite]: { status: 'passed', cases: 3, assertions } } })
  const matched = (flows, extra = {}) => ({ status: 'matched', work: 8, revision: 'abc123', flows, ...extra })
  const all = ['budget-denial', 'simulated-outage', 'toggle-visible']
  const check = async (model, body) => {
    if (body === undefined) fs.rmSync(evidence, { force: true })
    else fs.writeFileSync(evidence, typeof body === 'string' ? body : JSON.stringify(body))
    const result = await wrap(['--launcher', preview, '--model', model, '--driver', real, '--scenarios', scenarios, '--fixtures', fixtures],
      { PLAYWRIGHT_BROWSERS_PATH: browsers, MW_ID: '8', MW_TEST_EVIDENCE: evidence })
    await gone(readLog('preview').pids)
    return result
  }
  passed(await check(explorer, matched(receipts(all))))
  for (const [name, body] of [
    ['only an ordinary assertion', matched(receipts(['toggle-visible']))],
    ['one of two fixture assertions', matched(receipts(['simulated-outage', 'toggle-visible']))],
    ['another journey', matched(receipts(all, 'checkout'))],
    ['stale', { status: 'stale', work: 8, revision: 'abc123' }],
    ['missing', undefined],
    ['another work item', matched(receipts(all), { work: 9 })],
    ['another revision', matched(receipts(all), { revision: 'def456' })],
    ['malformed', 'not json'],
  ]) {
    run = await check(explorer, body)
    assert.equal(run.code, 0, name)
    assert.equal(run.result.verdict, 'blocked', name)
    assert.match(run.result.reason, /^Automated proof is (missing|stale) for mapped fixture assertions: /, name)
    assert(!fs.existsSync(path.join(run.dir, 'observed')), `${name}: the driver did not pass`)
    if (name === 'one of two fixture assertions') assert.doesNotMatch(run.result.reason, /simulated-outage/)
  }
  // A visible defect still fails, whatever the automated evidence says.
  run = await check(defect, matched(receipts(all)))
  assert.deepEqual(run.result, { revision: 'abc123', verdict: 'fail', reason: 'The close button is clipped' })
  return true
}

// Interrupts a running wrapper. The preview, the driver and its detached helper must all stop.
async function interrupt(name) {
  for (const file of ['slow', 'slow-helper']) fs.rmSync(logOf(file), { force: true })
  const pending = start([...base, '--driver', slow])
  const helperLog = logOf('slow-helper')
  for (let i = 0; i < 100 && !(fs.existsSync(helperLog) && fs.readFileSync(helperLog, 'utf8')); i++) await sleep(100)
  const helper = Number(fs.readFileSync(helperLog, 'utf8'))
  pending.child.kill(name)
  const run = await pending.done
  await gone([...readLog('preview').pids, readLog('slow').pid, helper])
  await cleaned(run.dir)
  return run
}

module.exports = (async () => {
  try {
    let run = await wrap([...base, '--driver', passing], { MW_QA_MAX_STEPS: '12', MW_QA_RUN_MS: '120000' })
    assert.equal(run.code, 0)
    assert.deepEqual(run.result, { revision: 'abc123', verdict: 'pass', reason: 'Details opened after the click' })
    const launched = readLog('preview'), driven = readLog('passing')
    assert.deepEqual(Object.keys(launched.env).sort(), ['HOME', 'MW_REVISION', 'MW_SCENARIO_TREE', 'PATH'])
    assert.equal(launched.env.MW_SCENARIO_TREE, path.join(run.dir, 'tree'))
    assert.equal(launched.env.MW_REVISION, 'abc123')
    assert.equal(driven.env.MW_QA_VIDEO, '1')
    assert.equal(driven.env.MW_ID, '7')
    assert.equal(driven.env.MW_REQUIRED_ASSERTS, '[]')
    // The project's step and time limits reach the driver. The preview never sees them.
    assert.equal(driven.env.MW_QA_MAX_STEPS, '12')
    assert.equal(driven.env.MW_QA_RUN_MS, '120000')
    for (const key of ['SECRET_TOKEN', 'MW_SCENARIO_TREE', 'MW_QA_RESULT', 'MW_BASE', 'TMPDIR']) assert(!(key in driven.env), key)
    assert.match(driven.argv[0], /^http:\/\/127\.0\.0\.1:\d+\/help$/)
    assert.equal(driven.argv[1], model)
    await gone([...launched.pids, driven.pid])
    await cleaned(run.dir)

    for (const [name, file, verdict, reason] of [
      ['missing video', noVideo, 'blocked', /video/],
      ['model error', modelError, 'blocked', /^Model unavailable$/],
      ['defect', failing, 'fail', /clipped/],
      ['stale revision', stale, 'blocked', /revision/],
      ['driver crash', crash, 'blocked', /driver failed/],
      ['invalid tenth screenshot', many, 'blocked', /10\.png is invalid/],
    ]) {
      run = await wrap([...base, '--driver', file])
      assert.equal(run.code, 0, name)
      assert.equal(run.result?.revision, 'abc123', name)
      assert.equal(run.result.verdict, verdict, name)
      assert.match(run.result.reason, reason, name)
      await gone(readLog('preview').pids)
      await cleaned(run.dir)
    }

    // An engine that sets no limits leaves them unset, so the driver keeps its eight-step default.
    run = await wrap([...base, '--driver', passing])
    assert.equal(run.result.verdict, 'pass')
    assert(!('MW_QA_MAX_STEPS' in readLog('passing').env) && !('MW_QA_RUN_MS' in readLog('passing').env))
    await gone(readLog('preview').pids)

    const marker = path.join(work, 'candidate-ran')
    const inTree = tree => {
      const file = path.join(tree, 'start-preview')
      fs.writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
      return ['--launcher', file, '--model', model, '--driver', passing]
    }
    for (const [name, args, reason] of [
      ['non-loopback origin', ['--launcher', remote, '--model', model, '--driver', passing], /loopback/],
      ['silent launcher', ['--launcher', silent, '--model', model, '--start-seconds', '1', '--driver', passing], /in time/],
      ['launcher in the checkout', inTree, /outside the candidate checkout/],
      ['relative launcher', ['--launcher', 'start-preview', '--model', model, '--driver', passing], /absolute/],
    ]) {
      fs.rmSync(logOf('passing'), { force: true })
      run = await wrap(args)
      assert.equal(run.code, 0, name)
      assert.equal(run.result.verdict, 'blocked', name)
      assert.match(run.result.reason, reason, name)
      assert(!fs.existsSync(logOf('passing')), `${name}: the driver never ran`)
    }
    assert(!fs.existsSync(marker), 'candidate files are never executed')
    await gone([...readLog('remote').pids, ...readLog('silent').pids])

    // Scenarios come from explicit work and feature metadata, never from words in the title.
    const examples = path.join(__dirname, '../scripts/qa-scenarios')
    const exampleFile = path.join(examples, 'mainworks.json'), sampleFile = path.join(examples, 'fixtures', 'mainworks-mixed', 'fixture.json')
    const { map: mainworks } = loadScenarios(exampleFile, path.join(examples, 'fixtures'), [])
    const pick = env => selectScenario(mainworks, { MW_TITLE: '[UX] Lead guide', ...env }).name
    assert.equal(pick({ MW_ID: '9', MW_UX_PATHS: 'v3/internal/dashboard/product.js' }), 'product-features')
    assert.equal(pick({ MW_ID: '9', MW_UX_PATHS: 'v3/internal/guide/page.html' }), 'guide')
    assert.equal(pick({ MW_ID: '9', MW_UX_PATHS: 'v3/internal/dashboard/agents.js' }), 'lead')
    // A change across several features takes the first listed feature.
    assert.equal(pick({ MW_ID: '9', MW_UX_PATHS: 'v3/internal/dashboard/help.js\nv3/internal/dashboard/product.js' }), 'product-features')
    assert.throws(() => pick({ MW_ID: '9', MW_UX_PATHS: '' }), /Setup missing: no QA scenario/)
    const linked = checkScenarios({ ...JSON.parse(fs.readFileSync(exampleFile, 'utf8')), work: { 9: 'work-journeys' } })
    assert.deepEqual(selectScenario(linked, { MW_ID: '9', MW_UX_PATHS: 'v3/internal/dashboard/product.js' }),
      { name: 'work-journeys', fixture: 'mainworks-mixed', path: '/factory#work', source: 'work 9',
        asserts: [{ flow: 'work-journeys', suite: 'v3/tests/factory.cjs', assertion: 'fleet-delay-loading-state' }] })
    const one = { version: 1, fixtures: ['a'], scenarios: { x: { fixture: 'a', path: '/' } } }
    for (const bad of [{ ...one, version: 2 }, { ...one, scenarios: { x: { fixture: 'a', path: 'https://203.0.113.5/' } } },
      { ...one, features: [{ id: 'f', paths: ['../web'], scenario: 'x' }] }, { ...one, work: { 3: 'y' } }, { ...one, default: 'y' }]) {
      assert.throws(() => checkScenarios(bad), Error, JSON.stringify(bad))
    }
    // asserts name exact journey, suite and assertion IDs. A suite alone, a repeat or an unsafe name is invalid.
    const outage = { flow: 'inbox-translate', suite: 'inbox-translate.spec.ts', assertion: 'simulated-outage' }
    assert.deepEqual(checkScenarios({ ...one, scenarios: { x: { fixture: 'a', path: '/', asserts: [outage] } } }).scenarios.x.asserts, [outage])
    assert.deepEqual(checkScenarios(one).scenarios.x.asserts, [])
    for (const asserts of [[{ flow: outage.flow, suite: outage.suite }], [outage, outage], [{ ...outage, assertion: '$(touch x)' }],
      [{ ...outage, flow: '../x' }], 'inbox-translate.spec.ts', [{ ...outage, assertion: 7 }]]) {
      assert.throws(() => checkScenarios({ ...one, scenarios: { x: { fixture: 'a', path: '/', asserts } } }), Error, JSON.stringify(asserts))
    }
    // The Coordinator's evidence passes only for this work item and revision, bounded and structured.
    const evidenceFile = path.join(work, 'evidence.json')
    const read = (body, env = {}) => {
      fs.writeFileSync(evidenceFile, typeof body === 'string' ? body : JSON.stringify(body))
      return readEvidence({ MW_ID: '7', MW_REVISION: 'abc123', MW_TEST_EVIDENCE: evidenceFile, ...env })
    }
    const proof = { status: 'passed', cases: 2, assertions: ['simulated-outage'] }
    const good = { status: 'matched', work: 7, revision: 'abc123', flows: { 'inbox-translate': { 'inbox-translate.spec.ts': proof } } }
    assert.deepEqual(read(good), good)
    assert.deepEqual(read({ status: 'stale', work: 7, revision: 'abc123', flows: good.flows }), { status: 'stale', work: 7, revision: 'abc123' })
    for (const [name, body, env] of [
      ['another work item', { ...good, work: 8 }],
      ['another revision', { ...good, revision: 'def456' }],
      ['another MW_ID', good, { MW_ID: '9' }],
      ['unsafe MW_ID', good, { MW_ID: '7 ' }],
      ['zero cases', { ...good, flows: { x: { unit: { ...proof, cases: 0 } } } }],
      ['skipped suite', { ...good, flows: { x: { unit: { ...proof, status: 'skipped' } } } }],
      ['unsafe assertion', { ...good, flows: { x: { unit: { ...proof, assertions: ['$(touch x)'] } } } }],
      ['unsafe journey', { ...good, flows: { 'not a flow': { unit: proof } } }],
      ['unknown status', { ...good, status: 'passed' }],
      ['not json', 'not json'],
      ['oversized', JSON.stringify({ ...good, padding: 'x'.repeat(70000) })],
    ]) {
      assert.deepEqual(read(body, env), { status: 'missing' }, name)
    }
    assert.deepEqual(readEvidence({ MW_ID: '7', MW_REVISION: 'abc123' }), { status: 'missing' }, 'no evidence')
    // The example holds only synthetic records: mixed features, journey work links, a guide and a Lead.
    for (const file of [exampleFile, sampleFile]) {
      const text = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(text, /token|secret|passw|api[_-]?key|\bsk-|private key|bearer/i, file)
      for (const address of text.match(/[\w.+-]+@[\w.-]+/g) ?? []) assert.match(address, /\.invalid$/, file)
    }
    const sample = JSON.parse(fs.readFileSync(sampleFile, 'utf8'))
    const journeys = new Set(sample.features.flatMap(feature => feature.journeys))
    assert(sample.features.some(f => f.journeys.length) && sample.features.some(f => !f.journeys.length), 'features are mixed')
    assert(sample.work.length && sample.work.every(item => item.journeys.every(j => journeys.has(j))), 'work links name fixture journeys')
    assert(sample.work.some(item => item.journeys.length), 'some work links a journey')
    assert(sample.guide?.synthetic === true && sample.lead?.synthetic === true, 'the guide and Lead are synthetic')

    const fixtures = path.join(work, 'fixtures'), scenarioFile = path.join(work, 'scenarios.json')
    fs.mkdirSync(path.join(fixtures, 'synthetic'), { recursive: true })
    const scenarioMap = links => fs.writeFileSync(scenarioFile, JSON.stringify({ version: 1, fixtures: ['synthetic', 'absent'],
      scenarios: { settings: { fixture: 'synthetic', path: '/settings' }, lead: { fixture: 'synthetic', path: '/lead' },
        missing: { fixture: 'absent', path: '/' }, stray: { fixture: 'unlisted', path: '/' } },
      work: links, features: [{ id: 'settings', paths: ['web/settings/'], scenario: 'settings' }] }))
    const scenarioArgs = (launcher = preview) => ['--launcher', launcher, '--model', model, '--driver', passing, '--scenarios', scenarioFile, '--fixtures', fixtures]
    scenarioMap({ 7: 'lead' })
    run = await wrap(scenarioArgs(), { MW_ID: '8', MW_UX_PATHS: 'api/invoice.go\nweb/settings/page.js', MW_GUIDANCE_DIR: path.join(work, 'guide') })
    assert.equal(run.result.verdict, 'pass', run.result.reason)
    const seeded = readLog('preview')
    assert.deepEqual(Object.keys(seeded.env).sort(), ['HOME', 'MW_QA_FIXTURE', 'MW_QA_FIXTURE_DIR', 'MW_QA_SCENARIO', 'MW_REVISION', 'MW_SCENARIO_TREE', 'PATH'])
    assert.equal(seeded.env.MW_QA_SCENARIO, 'settings')
    assert.equal(seeded.env.MW_QA_FIXTURE, 'synthetic')
    assert.equal(seeded.env.MW_QA_FIXTURE_DIR, path.join(fixtures, 'synthetic'))
    assert.match(readLog('passing').argv[0], /^http:\/\/127\.0\.0\.1:\d+\/settings$/)
    await gone(seeded.pids)
    run = await wrap(scenarioArgs(), { MW_UX_PATHS: 'web/settings/page.js' })
    assert.equal(run.result.verdict, 'pass', run.result.reason)
    assert.equal(readLog('preview').env.MW_QA_SCENARIO, 'lead')
    assert.match(readLog('passing').argv[0], /\/lead$/)
    await gone(readLog('preview').pids)

    // Missing setup and unknown fixtures are blocked before any preview or browser session starts.
    for (const [name, links, env, args, reason] of [
      ['missing fixture', { 7: 'missing' }, {}, scenarioArgs(), /^Setup missing: fixture absent is not installed/],
      ['unknown fixture', { 7: 'stray' }, {}, scenarioArgs(), /^Unknown fixture unlisted/],
      ['no scenario', {}, { MW_ID: '9', MW_UX_PATHS: 'README.md' }, scenarioArgs(), /^Setup missing: no QA scenario for work 9/],
      ['fixtures only', {}, {}, ['--launcher', preview, '--model', model, '--driver', passing, '--fixtures', fixtures], /together/],
      ['start path with scenarios', { 7: 'lead' }, {}, [...scenarioArgs(), '--path', '/help'], /--path cannot be combined/],
      ['missing fixtures directory', { 7: 'lead' }, {}, [...scenarioArgs().slice(0, -1), path.join(work, 'no-fixtures')], /^Setup missing: the fixtures directory does not exist/],
    ]) {
      scenarioMap(links)
      for (const file of ['preview', 'passing']) fs.rmSync(logOf(file), { force: true })
      run = await wrap(args, env)
      assert.equal(run.code, 0, name)
      assert.equal(run.result.verdict, 'blocked', name)
      assert.match(run.result.reason, reason, name)
      assert(!fs.existsSync(logOf('preview')) && !fs.existsSync(logOf('passing')), `${name}: nothing started`)
    }
    fs.writeFileSync(scenarioFile, 'not json')
    run = await wrap(scenarioArgs())
    assert.match(run.result.reason, /^Setup missing: the scenario file is invalid: it is not JSON/)
    scenarioMap({ 7: 'lead' })
    fs.rmSync(logOf('passing'), { force: true })
    run = await wrap(scenarioArgs(refuser))
    assert.equal(run.result.verdict, 'blocked')
    assert.match(run.result.reason, /^Setup missing: the preview launcher does not provide fixture synthetic$/)
    assert(!fs.existsSync(logOf('passing')), 'no browser session after a launcher refusal')

    run = await wrap([...base, '--driver', passing], { MW_QA_RESULT: undefined })
    assert.equal(run.code, 75)
    assert.equal(run.result, null)

    run = await interrupt('SIGTERM')
    assert.equal(run.code, 75)
    assert.equal(run.result.verdict, 'blocked')
    assert.match(run.result.reason, /interrupted/)

    // SIGKILL cannot be handled, as when the Validator kills the wrapper's process group. The guard still cleans up.
    run = await interrupt('SIGKILL')
    assert.equal(run.code, null)
    assert.equal(run.result, null)

    const real = await endToEnd(fixtures)
    console.log(`Interactive QA wrapper passed success, missing video, model error, defect, stale revision, crash, launcher, scenario, missing setup, SIGTERM, SIGKILL and cleanup checks${real ? ' and a real browser run' : ''}`)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
