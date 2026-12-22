// V2 hashes JavaScript numbers and UTF-16 sorted keys. Use its exact encoding,
// including unprojected history. Hold one input row and the projection.
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'

const canonical = value => Array.isArray(value)
  ? '[' + value.map(canonical).join(',') + ']'
  : value !== null && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
    : JSON.stringify(value)

class Invalid extends Error {}
function require(ok, reason) {
  if (!ok) throw new Invalid(reason)
}

const withPins = !process.argv.includes('--original-inventory') && !process.argv.includes('--goal-inventory')
const originalGoals = {}
const original = process.argv.includes('--original-inventory')
const history = process.argv.includes('--history')
const rows = Object.create(null), work = [], checks = []
const stages = ['backlog','ready','build','review','test','acceptance','merge','done']
const text = value => typeof value === 'string' && value.trim().length > 0
const integer = n => Number.isSafeInteger(n) && n >= 0
const sha = s => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s)

function start(name) {
  require(text(name) && /^[a-z_][a-z0-9_]*$/.test(name) && !(name in rows), 'invalid or duplicate table')
  rows[name] = 0
}
function project(name, row) {
  require(row && typeof row === 'object' && !Array.isArray(row), 'invalid table row')
  rows[name]++
  if (name === 'work_items') {
    const { id, key, title, stage, revision, criteria, candidate, lease, epoch } = row.document
    require(uuid(id) && row.id === id && text(key) && /^GY-[0-9]+$/.test(key) && text(title) &&
      stages.includes(stage) && integer(revision) && Array.isArray(criteria) &&
      (lease == null || (integer(epoch) && epoch > 0 && epoch === lease.epoch)) &&
      (candidate == null || sha(candidate.sha)), 'invalid work item')
    if (history) {
      work.push({id,key,title,goal:row.document.goal ?? null,stage})
      return
    }
    const { dependencies = [], policy, holdReason, heldAt, holdUntil, blocker, ready } = row.document
    require(Array.isArray(dependencies) && dependencies.every(text), 'invalid dependencies')
    require([holdReason, heldAt, holdUntil?.kind, holdUntil?.key, holdUntil?.sha, holdUntil?.at, blocker, policy?.reviewProvider]
      .every(value => value == null || typeof value === 'string') &&
      [ready, policy?.review, policy?.deploySmoke].every(value => value == null || typeof value === 'boolean') &&
      (policy?.checks == null || (Array.isArray(policy.checks) && policy.checks.every(text))), 'invalid work metadata')
    const hold = holdReason || heldAt || holdUntil ? {
      reason: holdReason, at: heldAt, until: holdUntil && {
        kind: holdUntil.kind, key: holdUntil.key, sha: holdUntil.sha, at: holdUntil.at
      }
    } : row.document.hold === true ? {active:true} : null
    if (original && typeof row.document.goal === 'string') originalGoals[id] = row.document.goal
    const pins = row.document.scenarioRequirements ?? []
    const validPins = Array.isArray(pins) && pins.every(pin => pin && text(pin.proof) &&
      Number.isSafeInteger(pin.revision) && pin.revision > 0 && text(pin.hash) &&
      text(pin.environment))
    work.push({id, key, title, goal: !original && typeof row.document.goal === 'string' ? row.document.goal : undefined, stage, revision, head: candidate?.sha, assigned: lease != null,
      ready, hold, blocker, dependencies,
      ...(withPins && {
        scenario_pins: validPins ? pins.map(({proof, revision, hash, environment}) =>
          ({proof, revision, hash, environment})) : [],
        ...(!validPins && {invalid_scenario_pins: true}),
      }),
      policy: policy && {checks: policy.checks, review: policy.review, reviewProvider: policy.reviewProvider, deploySmoke: policy.deploySmoke},
      criteria: criteria.map(({id,text: value, proofs,bootstrap}) => {
        require(text(id) && text(value) && Array.isArray(proofs) && proofs.every(text), 'invalid criterion')
        const setup = bootstrap && {reason:bootstrap.reason,declaredAt:bootstrap.declaredAt,
          declaredBy:bootstrap.declaredBy,contractPaths:bootstrap.contractPaths,policyRevision:bootstrap.policyRevision}
        return {id, text: value, proofs,bootstrap:setup}
      })})
  }
  if (name === 'worker_checks') {
    const { id, work_id, job, outcome, ended_at } = row
    const head = job.input.head
    require(text(id) && uuid(work_id) && (head == null || sha(head)) &&
      (ended_at === null ? outcome === null : text(ended_at) && ['pass','fail','error'].includes(outcome)), 'invalid worker check')
    checks.push({id, work_id, head, outcome: outcome ?? 'pending'})
  }
}

async function read() {
  const lines = createInterface({input: process.stdin, crlfDelay: Infinity})[Symbol.asyncIterator]()
  const first = (await lines.next()).value
  const streamed = first?.endsWith('"tables":[')
  const {tables, digest, ...header} = JSON.parse(streamed ? first + ']}' : first)
  const {takenAt, ...prefix} = header
  require((!streamed || digest === undefined) && Object.keys(prefix).length === 4 && prefix.format === 'graphyard-backup-v1' &&
    text(prefix.graphyardVersion) && text(takenAt) && Number.isFinite(Date.parse(takenAt)) &&
    integer(prefix.schemaVersion) && prefix.schemaVersion > 0 && prefix.schemaVersion <= 68 &&
    Array.isArray(prefix.sequences) && prefix.sequences.every(s => text(s.name) && integer(s.value) && typeof s.called === 'boolean') &&
    Array.isArray(tables), 'unsupported backup header or generation')

  const hash = createHash('sha256')
  let expected = digest
  if (streamed) {
    hash.update(canonical(prefix).slice(0,-1) + ',"tables":[')
    let count = 0, name
    for await (const line of lines) {
      if (name != null) {
        if (line === ']}') { hash.update(line); name = null; continue }
        const comma = rows[name] ? ',' : ''
        require(line.startsWith(',') === !!comma, 'invalid row separator')
        const row = JSON.parse(line.slice(comma.length))
        hash.update(comma + canonical(row))
        project(name, row)
      } else if (line.startsWith('],"digest":')) {
        require(!expected && /^\],"digest":"sha256:[0-9a-f]{64}"}$/.test(line), 'invalid digest footer')
        expected = JSON.parse('{' + line.slice(2)).digest
      } else {
        const match = /^(,?)\{"name":"([a-z0-9_]+)","rows":\[$/.exec(line)
        require(!expected && match && match[1] === (count++ ? ',' : ''), 'invalid table separator')
        name = match[2]
        start(name)
        hash.update(line)
      }
    }
    require(!name && expected, 'incomplete backup')
    hash.update('],"takenAt":' + JSON.stringify(takenAt) + '}')
  } else {
    require((await lines.next()).done, 'unexpected trailing content')
    hash.update(canonical({...header, tables}))
    for (const table of tables) {
      start(table.name)
      require(Array.isArray(table.rows), 'invalid table rows')
      for (const row of table.rows) project(table.name, row)
    }
  }
  require(expected === 'sha256:' + hash.digest('hex'), 'backup digest mismatch')
  if (history) {
    require(rows.work_items === work.length, 'missing work table')
    process.stdout.write(JSON.stringify({takenAt,digest:expected,work}))
    return
  }
  process.stdout.write(JSON.stringify({projection: original ? undefined : withPins ? 3 : 2, digest: expected, schema: prefix.schemaVersion, rows, work, checks}))
  if (original) process.stdout.write('\n' + JSON.stringify(originalGoals))
}

read().catch(err => {
  // Parsing errors can include row contents. Never echo them.
  console.error(err instanceof Invalid ? err.message : 'invalid backup data')
  process.exitCode = 1
})
