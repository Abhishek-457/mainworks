import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {refreshArchitecture,safeComponents} from '../scripts/architecture-source.mjs'

const git=(dir,...args)=>execFileSync('git',['-C',dir,'-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgsign=false',...args])

// A bare project repository fed from a scratch worktree, like a V3 project Repo.
function project(){
 const root=mkdtempSync(join(tmpdir(),'mw-architecture-test-'))
 const bare=join(root,'repo.git'),work=join(root,'work')
 execFileSync('git',['init','-q','--bare','-b','main',bare])
 execFileSync('git',['init','-q','-b','main',work])
 const commit=(files={})=>{
  for(const [name,body] of Object.entries(files)){
   mkdirSync(dirname(join(work,name)),{recursive:true})
   writeFileSync(join(work,name),body)
  }
  git(work,'add','-A')
  git(work,'commit','-qm','change','--allow-empty')
  git(work,'push','-q',bare,'HEAD:refs/heads/main')
  return git(work,'rev-parse','HEAD').toString().trim()
 }
 return {root,bare,work,commit,out:join(root,'architecture.json')}
}

// The extractor contract of src/architecture/extract.ts: options {repo,revision},
// a document of {id,name} components and edges referencing ids, never names.
const document=(revision,names,edges)=>({
 schema:'mainworks.architecture/1',revision,previous_revision:null,
 components:names.map(([id,name])=>({id,name,kind:'module',paths:[],responsibility:{text:'from code'},keyFiles:[]})),
 edges:edges.map(([from,to])=>({from,to,kind:'import',confidence:'observed',evidence:[]})),
 retired:[],unknown:[],warnings:[],stats:{blobs:1,blobs_read:1,blobs_cached:0}
})

test('safeComponents keeps id-linked dependency names of a realistic document',()=>{
 const doc=document('r'.repeat(40),
  [['9f2ab1','server/campaigns'],['77cd03','server/db'],['ext1','@duckdb/node-api'],['5af2e','(root modules)'],['r1','server (root modules)'],['pkg1','socket.io'],['nope','/etc/passwd']],
  [['9f2ab1','77cd03'],['9f2ab1','ext1'],['77cd03','nope'],['9f2ab1','9f2ab1'],['nope','5af2e']])
 assert.deepEqual(safeComponents(doc),[
  {name:'(root modules)',dependsOn:[]},
  {name:'@duckdb/node-api',dependsOn:[]},
  {name:'server (root modules)',dependsOn:[]},
  {name:'server/campaigns',dependsOn:['@duckdb/node-api','server/db']},
  {name:'server/db',dependsOn:[]},
  {name:'socket.io',dependsOn:[]}])
 // A partial extraction (read bound hit) is refused, not written as an empty map.
 assert.throws(()=>safeComponents({partial:true,revision:'r'.repeat(40),stats:{}}),/partial/)
 assert.throws(()=>safeComponents({}),/no component list/)
})

test('migration reads committed main through the extractor contract and writes only safe names',async()=>{
 const p=project()
 const revision=p.commit({'package.json':'{"name":"app"}','src/api.ts':'export const key="secret-token"'})
 writeFileSync(join(p.work,'uncommitted.ts'),'draft')
 const options=[]
 const result=await refreshArchitecture({repo:p.bare,out:p.out,extract:async o=>{
  options.push(o)
  return document(o.revision,[['9f2ab1','server/campaigns'],['77cd03','server/db'],['secret','src/api.ts']],
   [['9f2ab1','77cd03']])
 }})
 assert.deepEqual(result,{status:'updated',revision,components:2})
 assert.deepEqual(options,[{repo:p.bare,revision}])
 const text=readFileSync(p.out,'utf8'),map=JSON.parse(text)
 assert.deepEqual(Object.keys(map).sort(),['components','generatedAt','projectRepo','revision'])
 assert.equal(map.revision,revision)
 assert.deepEqual(map.components,[{name:'server/campaigns',dependsOn:['server/db']},{name:'server/db',dependsOn:[]}])
 assert.doesNotMatch(text,/secret|src\/api|draft|evidence|paths|responsibility/)
})

// The export-cases.mjs migration path: MW_ARCHITECTURE_MAP set and the trusted
// V2 extractor present writes the map; stdout stays clean; without the
// extractor the map is left untouched.
test('export-cases.mjs generates the map only when the extractor is present',()=>{
 const p=project()
 const revision=p.commit({'package.json':'{"name":"app"}'})
 writeFileSync(join(p.root,'project.json'),JSON.stringify({Repo:p.bare}))
 const checkout=join(p.root,'checkout')
 mkdirSync(join(checkout,'src','architecture'),{recursive:true})
 writeFileSync(join(checkout,'src','architecture','extract.ts'),
  'export async function extractArchitecture(options){\n'+
  ' return {revision:options.revision,previous_revision:null,\n'+
  '  components:[{id:"a",name:"Web",kind:"module",paths:[],responsibility:{text:"from code"},keyFiles:[]},\n'+
  '   {id:"b",name:"API",kind:"module",paths:[],responsibility:{text:"from code"},keyFiles:[]}],\n'+
  '  edges:[{from:"a",to:"b",kind:"import",confidence:"observed",evidence:[]}],\n'+
  '  retired:[],unknown:[],warnings:[],stats:{blobs:1,blobs_read:1,blobs_cached:0}}}\n')
 const script=fileURLToPath(new URL('../scripts/export-cases.mjs',import.meta.url))
 const env={...process.env,MW_PROJECT:join(p.root,'project.json'),MW_ARCHITECTURE_MAP:p.out}
 // No DATABASE_URL: the export itself fails, but the map was refreshed first.
 const run=cwd=>spawnSync(process.execPath,[script,'owner/repo','2026-12-13T22:00:00Z'],{cwd,encoding:'utf8',env})
 const withExtractor=run(checkout)
 assert.equal(withExtractor.stdout,'')
 assert.match(withExtractor.stderr,/"status":"updated"/)
 const map=JSON.parse(readFileSync(p.out,'utf8'))
 assert.equal(map.revision,revision)
 assert.deepEqual(map.components,[{name:'API',dependsOn:[]},{name:'Web',dependsOn:['API']}])
 assert.doesNotMatch(readFileSync(p.out,'utf8'),/from code|evidence|paths/)
 // Without src/architecture/extract.ts the map is left untouched.
 const plain=mkdtempSync(join(tmpdir(),'mw-plain-checkout-'))
 writeFileSync(join(plain,'package.json'),'{"name":"plain"}')
 const other=join(p.root,'other.json')
 env.MW_ARCHITECTURE_MAP=other
 const withoutExtractor=run(plain)
 assert.equal(withoutExtractor.stdout,'')
 assert.doesNotMatch(withoutExtractor.stderr,/"status"/)
 assert.match(withoutExtractor.stderr,/Component map left unchanged/)
 assert.throws(()=>readFileSync(other,'utf8'),{code:'ENOENT'})
})

test('a timer refresh skips an unchanged main and picks up a new commit',async()=>{
 const p=project()
 let calls=0
 const extract=async({revision})=>{calls++;return document(revision,[['a','Web'],['b','API']],[])}
 const first=p.commit({'a.ts':'1'})
 assert.equal((await refreshArchitecture({repo:p.bare,out:p.out,extract})).status,'updated')
 writeFileSync(join(p.work,'a.ts'),'uncommitted')
 assert.deepEqual(await refreshArchitecture({repo:p.bare,out:p.out,extract}),{status:'unchanged',revision:first})
 assert.equal(calls,1)
 const second=p.commit({'a.ts':'2'})
 assert.deepEqual(await refreshArchitecture({repo:p.bare,out:p.out,extract}),{status:'updated',revision:second,components:2})
 const map=JSON.parse(readFileSync(p.out,'utf8'))
 assert.equal(map.revision,second)
 assert.equal((await refreshArchitecture({repo:p.bare,out:p.out,extract,force:true})).status,'updated')
 assert.equal(calls,3)
})

test('a map bound to another project is never replaced',async()=>{
 const a=project(),b=project()
 const revision=a.commit({'a.ts':'1'})
 b.commit({'b.ts':'1'})
 const extract=async()=>document('x',[['a','Web']],[])
 await refreshArchitecture({repo:a.bare,out:a.out,extract})
 await assert.rejects(refreshArchitecture({repo:b.bare,out:a.out,extract}),/another project/)
 assert.equal(JSON.parse(readFileSync(a.out,'utf8')).revision,revision)
})

test('a missing main or unusable extractor output keeps the previous map',async()=>{
 const p=project()
 await assert.rejects(refreshArchitecture({repo:p.bare,out:p.out,extract:async()=>({})}),/no main branch/)
 assert(!exists(p.out))
 const revision=p.commit({'a.ts':'1'})
 await refreshArchitecture({repo:p.bare,out:p.out,extract:async({revision:r})=>document(r,[['a','Web']],[])})
 p.commit({'a.ts':'2'})
 await assert.rejects(refreshArchitecture({repo:p.bare,out:p.out,extract:async()=>({})}),/no component list/)
 assert.equal(JSON.parse(readFileSync(p.out,'utf8')).revision,revision)
 assert.deepEqual(safeComponents(document('',[['a','Web'],['b','a/b'],['c','x'.repeat(80)],['d','../etc'],['e','src/api.ts']],[])),[{name:'Web',dependsOn:[]},{name:'a/b',dependsOn:[]}])
})

function exists(path){try{readFileSync(path);return true}catch{return false}}
