import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {checkedWork,caseRepository} from '../scripts/archive-source.mjs'

// Generate a compact backup with alphabetically ordered keys for the V1 digest.
function capture(items){
 const backup={format:'graphyard-backup-v1',graphyardVersion:'2',schemaVersion:65,sequences:[],
  tables:[{name:'work_items',rows:items.map(({id,...fields})=>({
   document:{criteria:[],goal:fields.goal,id,key:fields.key,revision:1,stage:fields.stage,title:fields.title},id}))}],
  takenAt:'2026-12-13T22:19:36Z'}
 backup.digest='sha256:'+createHash('sha256').update(JSON.stringify(backup)).digest('hex')
 return JSON.parse(execFileSync(process.execPath,['internal/migrate/backup.mjs','--history'],
  {input:JSON.stringify(backup)}))
}

test('history matches the configured source, backup date and every displayed field',async()=>{
 const row={id:'11111111-1111-1111-1111-111111111111',key:'GY-1',title:'App',goal:'Search',stage:'ready'}
 const db={query:async sql=>({rows:sql.includes('work_items')?[row]:[{repository:'org/app'}]})}
 const source=capture([row])
 const receipt={repository:'org/app',digest:source.digest,takenAt:source.takenAt}
 const read=identity=>checkedWork(db,'org/app',source.takenAt,identity,receipt)
 await assert.rejects(checkedWork(db,'org/other',source.takenAt,source,receipt),/No history exported/)
 const other={...row,title:'Other project'}
 const wrong=capture([other])
 await assert.rejects(checkedWork({query:async()=>({rows:[other]})},'org/app',wrong.takenAt,wrong,receipt),/No history exported/)
 assert.deepEqual(await read(source),[{key:'GY-1',title:'App',goal:'Search',stage:'ready'}])
 for(const invalid of [{...source,takenAt:'2026-11-01'},{}])
  await assert.rejects(read(invalid),/No history exported/)
 for(const key of Object.keys(row)){
  const original=row[key]
  row[key]='changed'
  await assert.rejects(read(source),/No history exported/)
  row[key]=original
 }
 const empty=capture([])
 assert.deepEqual(await checkedWork({query:async()=>({rows:[]})},'org/app',empty.takenAt,empty,{...receipt,digest:empty.digest}),[])
})

test('seeded cases require both verified work and the trusted release rename policy',()=>{
 const release={isReleaseRepository:name=>name==='org/old',mainworksRepository:'org/current'}
 assert.throws(()=>caseRepository('org/other',[],release,true),/verified Mainworks/)
 assert.throws(()=>caseRepository('org/old',undefined,release,true),/verified Mainworks/)
 assert.throws(()=>caseRepository('org/old',[],{},true),/verified Mainworks/)
 assert.equal(caseRepository('org/old',[],release,true),'org/current')
 assert.equal(caseRepository('org/other',[],release,false),'org/other')
})
