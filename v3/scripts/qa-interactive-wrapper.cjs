#!/usr/bin/env node
// Trusted interactive QA wrapper for Mainworks. It starts the operator's isolated preview, runs the existing
// qa-interactive.cjs driver against it, writes MW_QA_RESULT and always stops the preview.
// See v3/docs/qa.md#use-the-reusable-wrapper for installation and the preview launcher contract.
'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const USAGE = 'Usage: qa-interactive-wrapper.cjs --launcher <absolute path> --model <absolute path> [--path /start | --scenarios <absolute file> --fixtures <absolute directory>] [--start-seconds N] [--driver <absolute path>]'
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin'
const STOP_MS = 5000, MAX_LINE = 512, MAX_OUTPUT = 65536, MAX_LOG = 262144, MAX_REASON = 4000, MAX_SHOTS = 60
// The only settings the driver sees. MW_QA_MAX_STEPS and MW_QA_RUN_MS carry the project's limits from Mainworks.
const FORWARD = ['PLAYWRIGHT_BROWSERS_PATH', 'MW_QA_STEP_MS', 'MW_QA_MAX_STEPS', 'MW_QA_RUN_MS']
// The driver caps its run at 30 minutes. Allow one more minute for startup and the final revision check.
const driverMs = env => Math.max(10000, Math.min(1800000, Number(env.MW_QA_RUN_MS) || 600000)) + 60000
const REQUIRED = ['MW_REVISION', 'MW_SCENARIO_TREE', 'MW_QA_DIR', 'MW_OBSERVED_REVISION', 'MW_QA_RESULT']
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
const GUARD = '--guard' // Internal mode for the cleanup guard. Operators never pass it.
const SETUP = 'Setup missing: ' // Configuration a person must add. It is reported before any browser session.
const SETUP_EXIT = 78 // A launcher exits with this code when it does not provide the requested fixture.
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/ // Scenario, fixture and feature names.
const MAX_SCENARIOS = 65536
// Journey, suite and assertion names as the Test Runner flow check records them, and a work ID.
const FLOW = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/, SUITE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,127}$/
const ASSERTION = /^[a-zA-Z0-9][a-zA-Z0-9_.:@\/+-]{0,127}$/, WORK_ID = /^[1-9]\d{0,14}$/
const MAX_EVIDENCE = 65536, MAX_ITEMS = 64

class Stop extends Error {} // An expected reason to block the run.
const children = new Set() // Process groups to stop on every exit path.
let work, sentinel, logged = 0, interrupted = false

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const send = (pid, name) => { try { process.kill(pid, name); return true } catch { return false } }
const signal = (pid, name) => send(-pid, name)

// List live processes from /proc. Elsewhere the list is empty and only whole groups are stopped.
function processes() {
  let names = []
  try { names = fs.readdirSync('/proc') } catch {}
  const table = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (state !== 'Z') table.push({ pid: Number(name), ppid: Number(ppid), pgid: Number(pgid) })
    } catch {}
  }
  return table
}

// Find the given process groups and every descendant, including ones that started their own group,
// such as Chromium or a model call.
function family(roots) {
  const found = new Set()
  for (let grew = true; grew;) {
    grew = false
    for (const p of processes()) {
      if (p.pid <= 1 || p.pid === process.pid || found.has(p.pid)) continue
      if (roots.includes(p.pid) || roots.includes(p.pgid) || found.has(p.ppid)) {
        found.add(p.pid)
        grew = true
      }
    }
  }
  return found
}

// Freeze the whole family so nothing can escape by forking, then kill it.
function teardown(roots) {
  const doomed = new Set()
  for (let round = 0; round < 10; round++) {
    const fresh = [...family([...roots, ...doomed])].filter(pid => !doomed.has(pid))
    if (!fresh.length) break
    for (const pid of fresh) {
      doomed.add(pid)
      send(pid, 'SIGSTOP')
    }
  }
  for (const pid of roots) signal(pid, 'SIGKILL')
  for (const pid of doomed) send(pid, 'SIGKILL')
}

// The guard runs in its own process group and reads a pipe from the wrapper. If the wrapper dies without
// finishing, even by SIGKILL, the pipe closes and the guard stops every registered group and its descendants.
function guard() {
  const roots = [], dirs = []
  let buffer = '', finished = false, closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (!finished) teardown(roots)
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
    process.exit(0)
  }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (/^pid [1-9]\d*$/.test(line)) roots.push(Number(line.slice(4)))
      else if (/^dir \/.*\/mw-qa-wrapper-[^/]+$/.test(line)) dirs.push(line.slice(4))
      else if (line === 'done') finished = true
    }
  })
  process.stdin.on('end', close)
  process.stdin.on('close', close)
  process.stdin.on('error', close)
}

// Start the guard before any preview or driver process exists.
function startGuard() {
  sentinel = spawn(process.execPath, [__filename, GUARD], { cwd: '/', env: { PATH: SAFE_PATH }, stdio: ['pipe', 'ignore', 'ignore'], detached: true })
  sentinel.on('error', () => {})
  sentinel.stdin.on('error', () => {})
  if (!sentinel.pid) throw new Stop('The cleanup guard could not start')
  sentinel.unref()
}
const tell = line => { if (sentinel?.stdin.writable) sentinel.stdin.write(line + '\n') }

// Parse the operator's fixed configuration. The start path cannot leave the preview origin.
function options(argv) {
  const o = { path: '/', startSeconds: 120, driver: path.join(__dirname, 'qa-interactive.cjs') }
  const keys = { '--launcher': 'launcher', '--model': 'model', '--path': 'path', '--driver': 'driver', '--start-seconds': 'startSeconds',
    '--scenarios': 'scenarios', '--fixtures': 'fixtures' }
  for (let i = 0; i < argv.length; i += 2) {
    if (!Object.hasOwn(keys, argv[i]) || argv[i + 1] === undefined) throw new Stop(USAGE)
    o[keys[argv[i]]] = argv[i + 1]
  }
  o.startSeconds = Number(o.startSeconds)
  if (!o.launcher || !o.model || !(o.startSeconds > 0 && o.startSeconds <= 600)) throw new Stop(USAGE)
  if (Boolean(o.scenarios) !== Boolean(o.fixtures)) throw new Stop('--scenarios and --fixtures must be given together')
  if (o.scenarios && argv.includes('--path')) throw new Stop('--path cannot be combined with --scenarios, which choose the start page')
  const start = startPath(o.path)
  if (start === null) throw new Stop('The start path must stay on the preview')
  o.path = start
  return o
}

// A start path on the preview, or null. Shared by --path and the scenario file.
function startPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null
  let start
  try { start = new URL(value, 'http://127.0.0.1') } catch { return null }
  return start.origin === 'http://127.0.0.1' ? start.pathname + start.search + start.hash : null
}

const inside = (root, file) => {
  const rel = path.relative(root, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

// Accept only operator files outside the candidate checkout. The wrapper never runs candidate files itself.
function trusted(file, label, trees, mode) {
  if (!path.isAbsolute(file)) throw new Stop(`The ${label} must be an absolute path`)
  const outside = `The ${label} must be outside the candidate checkout`
  if (trees.some(tree => inside(tree, path.resolve(file)))) throw new Stop(outside)
  let real
  try {
    real = fs.realpathSync(file)
    fs.accessSync(real, mode)
  } catch {
    throw new Stop(`The ${label} is unavailable`)
  }
  if (trees.some(tree => inside(tree, real))) throw new Stop(outside)
  if (!fs.statSync(real).isFile()) throw new Stop(`The ${label} is unavailable`)
  return real
}

// Accept only an operator directory outside the candidate checkout. Every problem is missing setup.
function trustedDirectory(dir, label, trees) {
  if (!path.isAbsolute(dir)) throw new Stop(`${SETUP}the ${label} must be an absolute path`)
  let real
  try { real = fs.realpathSync(dir) } catch { throw new Stop(`${SETUP}the ${label} does not exist`) }
  if (trees.some(tree => inside(tree, path.resolve(dir)) || inside(tree, real))) throw new Stop(`${SETUP}the ${label} must be outside the candidate checkout`)
  if (!fs.statSync(real).isDirectory()) throw new Stop(`${SETUP}the ${label} is not a directory`)
  return real
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const named = (pattern, value) => typeof value === 'string' && pattern.test(value)
const relative = value => typeof value === 'string' && value !== '' && !value.startsWith('/') &&
  !value.split('/').some(part => part === '..' || part === '.')

// Check the operator's scenario map. Every choice is an explicit name. The work title is never read.
function checkScenarios(map) {
  const fail = message => { throw new Error(message) }
  if (!plain(map) || map.version !== 1) fail('version must be 1')
  if (!Array.isArray(map.fixtures) || !map.fixtures.length || !map.fixtures.every(name => typeof name === 'string' && NAME.test(name))) {
    fail('fixtures must list fixture names')
  }
  if (!plain(map.scenarios) || !Object.keys(map.scenarios).length) fail('scenarios must define at least one scenario')
  const scenarios = {}
  for (const [name, s] of Object.entries(map.scenarios)) {
    const start = plain(s) ? startPath(s.path) : null
    if (!NAME.test(name) || typeof s?.fixture !== 'string' || start === null) fail(`scenario ${name.slice(0, 64)} needs a fixture and a path on the preview`)
    // asserts map fixture-only requirements, such as a simulated outage, to exact assertions: the journey (Test
    // Runner flow), the suite in it and the assertion ID the suite reported. A suite name alone never counts.
    const asserts = s.asserts ?? []
    if (!Array.isArray(asserts) || asserts.length > MAX_ITEMS ||
      !asserts.every(a => plain(a) && named(FLOW, a.flow) && named(SUITE, a.suite) && named(ASSERTION, a.assertion)) ||
      new Set(asserts.map(a => `${a.flow} ${a.suite} ${a.assertion}`)).size !== asserts.length) {
      fail(`scenario ${name.slice(0, 64)} needs asserts with distinct flow, suite and assertion names`)
    }
    scenarios[name] = { name, fixture: s.fixture, path: start, asserts: asserts.map(({ flow, suite, assertion }) => ({ flow, suite, assertion })) }
  }
  const known = name => typeof name === 'string' && Object.hasOwn(scenarios, name)
  if (map.work !== undefined && !plain(map.work)) fail('work must map work IDs to scenarios')
  const work = {}
  for (const [id, name] of Object.entries(map.work ?? {})) {
    if (!/^[1-9]\d{0,18}$/.test(id) || !known(name)) fail(`work ${id.slice(0, 20)} must name a defined scenario`)
    work[id] = name
  }
  if (map.features !== undefined && !Array.isArray(map.features)) fail('features must be a list')
  const features = []
  for (const f of map.features ?? []) {
    if (!plain(f) || typeof f.id !== 'string' || !NAME.test(f.id) || !known(f.scenario) || !Array.isArray(f.paths) || !f.paths.length || !f.paths.every(relative)) {
      fail(`feature ${String(f?.id).slice(0, 64)} needs an id, a defined scenario and relative paths`)
    }
    features.push({ id: f.id, scenario: f.scenario, paths: f.paths.map(p => p.replace(/\/+$/, '')) })
  }
  if (map.default !== undefined && !known(map.default)) fail('default must name a defined scenario')
  return { fixtures: new Set(map.fixtures), scenarios, work, features, default: map.default }
}

// Read the scenario file and the fixtures directory. Both are operator files outside the candidate checkout.
function loadScenarios(file, fixtures, trees) {
  let real
  try { real = trusted(file, 'scenario file', trees, fs.constants.R_OK) } catch (error) { throw new Stop(SETUP + error.message.replace(/^The /, 'the ')) }
  const root = trustedDirectory(fixtures, 'fixtures directory', trees)
  if (fs.statSync(real).size > MAX_SCENARIOS) throw new Stop(`${SETUP}the scenario file is too large`)
  try {
    return { map: checkScenarios(JSON.parse(fs.readFileSync(real, 'utf8'))), root }
  } catch (error) {
    throw new Stop(`${SETUP}the scenario file is invalid: ${error instanceof SyntaxError ? 'it is not JSON' : error.message}`)
  }
}

// Choose from explicit metadata only: a work link, then the first listed feature whose paths changed, then the default.
function selectScenario(map, env) {
  const id = String(env.MW_ID || '')
  if (Object.hasOwn(map.work, id)) return { ...map.scenarios[map.work[id]], source: `work ${id}` }
  const changed = String(env.MW_UX_PATHS || '').split('\n').map(line => line.trim()).filter(Boolean)
  for (const feature of map.features) {
    if (changed.some(file => feature.paths.some(prefix => file === prefix || file.startsWith(prefix + '/')))) {
      return { ...map.scenarios[feature.scenario], source: `feature ${feature.id}` }
    }
  }
  if (map.default) return { ...map.scenarios[map.default], source: 'default' }
  throw new Stop(`${SETUP}no QA scenario for work ${id.slice(0, 20) || 'without an ID'} or its changed paths. Add a work link or feature to the scenario file`)
}

// Only listed fixtures run, and only from a real directory under the fixtures directory.
function fixtureFor(map, scenario, root) {
  if (!map.fixtures.has(scenario.fixture)) {
    throw new Stop(`Unknown fixture ${scenario.fixture.slice(0, 64)} for scenario ${scenario.name}. Only fixtures listed in the scenario file run`)
  }
  const dir = path.join(root, scenario.fixture)
  let installed = false
  try { installed = fs.lstatSync(dir).isDirectory() } catch {}
  if (!installed) throw new Stop(`${SETUP}fixture ${scenario.fixture} is not installed in the fixtures directory`)
  return dir
}

// Start a process in its own group with exactly the given environment. The guard learns its ID at once.
function launch(file, args, cwd, env) {
  const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  children.add(child)
  if (child.pid) tell(`pid ${child.pid}`)
  child.on('error', () => {})
  child.stderr.on('data', chunk => {
    if (logged < MAX_LOG) process.stderr.write(chunk)
    logged += chunk.length
  })
  return child
}

// Stop the whole group politely first, then any descendant that left it, so nothing outlives the run.
async function stop(child) {
  if (child.pid) {
    const started = family([child.pid])
    if (signal(child.pid, 'SIGTERM')) {
      for (let waited = 0; waited < STOP_MS && signal(child.pid, 0); waited += 50) await sleep(50)
      signal(child.pid, 'SIGKILL')
    }
    for (const pid of started) send(pid, 'SIGKILL')
  }
  child.stdout?.destroy()
  child.stderr?.destroy()
  children.delete(child)
}

// Accept only a loopback http(s) origin such as http://127.0.0.1:18080.
function loopback(line) {
  let url
  try { url = new URL(line) } catch { throw new Stop('The preview printed an invalid origin') }
  const host = url.hostname
  const local = host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  if (!['http:', 'https:'].includes(url.protocol) || !local || url.origin !== line.replace(/\/$/, '')) {
    throw new Stop('The preview origin must be a loopback http(s) origin')
  }
  return url.origin
}

// Wait for the origin on the launcher's first line. Later output is drained and ignored.
// A launcher that exits with SETUP_EXIT reports that it does not provide the requested fixture.
function origin(child, ms, fixture) {
  return new Promise((resolve, reject) => {
    let line = '', done = false, timer
    const settle = (reason, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (reason) reject(new Stop(reason))
      else resolve(value)
    }
    timer = setTimeout(() => settle('The preview did not report an origin in time'), ms)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (done) return
      line += chunk
      const end = line.indexOf('\n')
      if (end >= 0) {
        try { settle(null, loopback(line.slice(0, end).trim())) } catch (error) { settle(error.message) }
      } else if (line.length > MAX_LINE) settle('The preview printed an overlong origin')
    })
    child.on('error', () => settle('The preview launcher is unavailable'))
    child.on('exit', code => settle(code !== SETUP_EXIT ? 'The preview launcher exited before reporting an origin'
      : SETUP + (fixture ? `the preview launcher does not provide fixture ${fixture}` : 'the preview launcher reported missing setup')))
  })
}

// Run the existing driver with a fixed environment. Video and numbered screenshots are always on.
// The checked Test Runner evidence goes to a private file in the driver's directory, with the scenario's mapped
// assertions and the validated work ID. See v3/docs/qa.md#test-runner-evidence.
function drive(driver, target, model, env, dir, evidence, asserts) {
  const evidenceFile = path.join(dir, 'test-evidence.json')
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence), { mode: 0o600 })
  const childEnv = { PATH: SAFE_PATH, HOME: dir, MW_QA_DIR: env.MW_QA_DIR, MW_REVISION: env.MW_REVISION,
    MW_OBSERVED_REVISION: env.MW_OBSERVED_REVISION, MW_TITLE: env.MW_TITLE || '', MW_CRITERIA: env.MW_CRITERIA || '', MW_QA_VIDEO: '1',
    MW_TEST_EVIDENCE: evidenceFile, MW_REQUIRED_ASSERTS: JSON.stringify(asserts) }
  if (WORK_ID.test(env.MW_ID || '')) childEnv.MW_ID = env.MW_ID
  for (const name of FORWARD) if (env[name]) childEnv[name] = env[name]
  const child = launch(process.execPath, [driver, target, model], dir, childEnv)
  return new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Stop('The interactive QA driver timed out')), driverMs(env))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { if (out.length < MAX_OUTPUT) out += chunk })
    child.on('error', () => { clearTimeout(timer); reject(new Stop('The interactive QA driver is unavailable')) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }) })
  })
}

// Check the Coordinator's Test Runner evidence for this work item and candidate. Its work ID and revision must equal
// MW_ID and MW_REVISION. Only status, IDs and counts pass, bounded in size. Anything unexpected becomes missing proof.
function readEvidence(env) {
  const missing = { status: 'missing' }
  if (!env.MW_TEST_EVIDENCE || !WORK_ID.test(env.MW_ID || '') || !env.MW_REVISION) return missing
  let parsed
  try {
    const stat = fs.statSync(env.MW_TEST_EVIDENCE)
    if (!stat.isFile() || stat.size > MAX_EVIDENCE) return missing
    parsed = JSON.parse(fs.readFileSync(env.MW_TEST_EVIDENCE, 'utf8'))
  } catch {
    return missing
  }
  const work = Number(env.MW_ID), revision = env.MW_REVISION
  if (!plain(parsed) || !['matched', 'stale', 'missing'].includes(parsed.status) || parsed.work !== work || parsed.revision !== revision) return missing
  if (parsed.status !== 'matched') return { status: parsed.status, work, revision }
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
  return { status: 'matched', work, revision, flows }
}

// The driver prints one verdict line. It exits 75 with a blocked verdict for model errors and other stops.
function verdict({ code, out }) {
  let reply
  try { reply = JSON.parse(out.trim().split('\n').pop()) } catch { throw new Stop('The interactive QA driver failed without a verdict') }
  const reason = typeof reply?.reason === 'string' ? reply.reason.trim() : ''
  if (!['pass', 'fail', 'blocked'].includes(reply?.verdict) || !reason) throw new Stop('The interactive QA driver printed an invalid verdict')
  if (code !== 0 && reply.verdict !== 'blocked') throw new Stop('The interactive QA driver failed')
  return { verdict: reply.verdict, reason }
}

// Check a regular file's leading bytes without following links.
function starts(file, magic) {
  try {
    if (!fs.lstatSync(file).isFile()) return false
    const fd = fs.openSync(file, 'r')
    try {
      const head = Buffer.alloc(magic.length)
      return fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(magic)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

// A pass needs numbered screenshots, the video and the confirmed revision. Mainworks validates the media again.
function missingEvidence(env) {
  const at = name => path.join(env.MW_QA_DIR, name)
  if (!starts(at('1.png'), PNG)) return 'A pass requires numbered screenshots'
  for (let i = 2; i <= MAX_SHOTS && fs.existsSync(at(`${i}.png`)); i++) {
    if (!starts(at(`${i}.png`), PNG)) return `Screenshot ${i}.png is invalid`
  }
  if (!starts(at('run.webm'), WEBM)) return 'A pass requires a video recording'
  let observed = ''
  try { observed = fs.readFileSync(env.MW_OBSERVED_REVISION, 'utf8').trim() } catch {}
  return observed === env.MW_REVISION ? '' : 'The preview did not confirm the assigned revision'
}

// Start the preview, drive it and check the evidence of a pass. The caller always stops both process groups.
async function run(argv, env) {
  const o = options(argv)
  if (REQUIRED.some(name => !env[name])) throw new Stop('Missing QA environment')
  let tree
  try { tree = fs.realpathSync(env.MW_SCENARIO_TREE) } catch { throw new Stop('The candidate checkout is missing') }
  const trees = [path.resolve(env.MW_SCENARIO_TREE), tree]
  const launcher = trusted(o.launcher, 'preview launcher', trees, fs.constants.X_OK)
  const model = trusted(o.model, 'model executable', trees, fs.constants.X_OK)
  const driver = trusted(o.driver, 'driver', trees, fs.constants.R_OK)
  // Choose the scenario before anything starts, so missing setup never costs a preview or a browser session.
  let start = o.path, scenario, fixtureDir
  if (o.scenarios) {
    const { map, root } = loadScenarios(o.scenarios, o.fixtures, trees)
    scenario = selectScenario(map, env)
    fixtureDir = fixtureFor(map, scenario, root)
    start = scenario.path
    console.error(`Interactive QA scenario ${scenario.name} from ${scenario.source}, fixture ${scenario.fixture}, start ${start}`)
  }
  startGuard()
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-qa-wrapper-'))
  tell(`dir ${work}`)
  const home = path.join(work, 'preview'), scratch = path.join(work, 'driver')
  fs.mkdirSync(home, { mode: 0o700 })
  fs.mkdirSync(scratch, { mode: 0o700 })
  // The launcher sees only the checkout, revision and chosen fixture. It must sandbox the candidate and hold no credentials.
  const previewEnv = { PATH: SAFE_PATH, HOME: home, MW_SCENARIO_TREE: env.MW_SCENARIO_TREE, MW_REVISION: env.MW_REVISION }
  if (scenario) Object.assign(previewEnv, { MW_QA_SCENARIO: scenario.name, MW_QA_FIXTURE: scenario.fixture, MW_QA_FIXTURE_DIR: fixtureDir })
  const preview = launch(launcher, [], home, previewEnv)
  const base = await origin(preview, o.startSeconds * 1000, scenario?.fixture)
  const result = verdict(await drive(driver, base + start, model, env, scratch, readEvidence(env), scenario?.asserts ?? []))
  if (result.verdict !== 'pass') return result
  const missing = missingEvidence(env)
  if (missing) return { verdict: 'blocked', reason: missing }
  if (preview.exitCode !== null || preview.signalCode !== null) return { verdict: 'blocked', reason: 'The preview stopped during the run' }
  return result
}

// Bind the verdict to the assigned revision as the Validator expects. The reason stays within 4 KiB.
function report(result) {
  const { MW_QA_RESULT: file, MW_REVISION: revision } = process.env
  let reason = result.reason
  while (Buffer.byteLength(reason) > MAX_REASON) reason = reason.slice(0, -1)
  const line = JSON.stringify({ revision, verdict: result.verdict, reason })
  console.log(line)
  try {
    if (!file || !revision) throw new Error('MW_QA_RESULT or MW_REVISION is not set')
    fs.writeFileSync(file, line, { mode: 0o600 })
  } catch (error) {
    console.error(`Could not write the QA result: ${error.message}`)
    process.exitCode = 75
  }
}

const groups = () => [...children].map(child => child.pid).filter(Boolean)

async function main() {
  let result
  try {
    result = await run(process.argv.slice(2), process.env)
  } catch (error) {
    if (!(error instanceof Stop)) console.error(error)
    result = { verdict: 'blocked', reason: error instanceof Stop ? error.message : 'The interactive QA wrapper failed' }
  } finally {
    await Promise.all([...children].map(stop))
    if (work) fs.rmSync(work, { recursive: true, force: true })
    tell('done')
    sentinel?.stdin.end()
  }
  if (!interrupted) report(result)
}

if (require.main !== module) module.exports = { checkScenarios, selectScenario, loadScenarios, fixtureFor, readEvidence }
else if (process.argv[2] === GUARD && process.argv.length === 3) guard()
else {
  // An interrupted run kills the preview, the driver and everything they started, and still records a blocked verdict.
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(name, () => {
      if (interrupted) return
      interrupted = true
      teardown(groups())
      if (work) fs.rmSync(work, { recursive: true, force: true })
      report({ verdict: 'blocked', reason: `Interactive QA was interrupted by ${name}` })
      process.exit(75)
    })
  }
  process.on('exit', () => teardown(groups()))
  main()
}
