// Generate Product → Architecture from the bound repository's committed main.
// The V2 extractor reads only committed Git blobs. No product code is executed.
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

// Plain component names only: workspace packages (server/campaigns), scoped
// packages (@org/ui, socket.io), root modules ((root modules)). Paths,
// traversal, credentials and free text are rejected.
const SEGMENT=/^[A-Za-z0-9@(+][A-Za-z0-9@()+ ._-]{0,62}$/
// Dots keep package names (socket.io, lodash.merge). A dotted last segment in a
// slash-separated name is a file path (src/api.ts), never a component name.
const safeName=n=>typeof n==='string'&&n.split('/').every(SEGMENT.test.bind(SEGMENT))&&!n.includes('..')
 &&!(n.includes('/')&&n.slice(n.lastIndexOf('/')+1).includes('.'))

function git(repo,args,input){
 return execFileSync('git',['--git-dir='+repo,...args],{input,maxBuffer:1<<30,stdio:['pipe','pipe','pipe'],
  env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1'}})
}

export function mainRevision(repo){
 let revision=''
 try{revision=git(repo,['rev-parse','--verify','--quiet','refs/heads/main^{commit}']).toString().trim()}catch{}
 if(!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(revision))throw Error('The bound repository has no main branch')
 return revision
}

// Keep component names and their direct dependency names from the extractor's
// document. Components are {id,name}; edges reference ids, never names.
// Descriptions, evidence, file paths and every other field are dropped. A
// partial extraction (read bound hit) is refused so a half-read main never
// replaces the map.
export function safeComponents(result){
 if(result?.partial)throw Error('The extractor hit its read bound and returned a partial document. Retry or raise its maxReads.')
 const list=result?.components
 if(!Array.isArray(list))throw Error('The extractor returned no component list')
 const name=new Map()
 for(const c of list)if(c&&typeof c.id==='string'&&!name.has(c.id)&&safeName(c.name))name.set(c.id,c.name)
 const direct=new Map([...name.keys()].map(id=>[id,new Set()]))
 for(const e of Array.isArray(result?.edges)?result.edges:[]){
  if(e&&direct.has(e.from)&&name.has(e.to)&&e.to!==e.from)direct.get(e.from).add(e.to)
 }
 return [...direct].sort(([a],[b])=>name.get(a)<name.get(b)?-1:1)
  .map(([id,deps])=>({name:name.get(id),dependsOn:[...deps].map(d=>name.get(d)).sort()}))
}

// The V2 extractor from the trusted Mainworks checkout, or null when absent.
export async function loadExtractor(root){
 const file=join(root,'src','architecture','extract.ts')
 if(!existsSync(file))return null
 const {extractArchitecture}=await import(pathToFileURL(file).href)
 if(typeof extractArchitecture!=='function')throw Error('src/architecture/extract.ts has no extractArchitecture')
 return extractArchitecture
}

export async function refreshArchitecture({repo,out,extract,force=false,now=new Date()}){
 const projectRepo=realpathSync.native(repo)
 out=resolve(out)
 let previous
 try{previous=JSON.parse(readFileSync(out,'utf8'))}
 catch(e){if(e.code!=='ENOENT')throw Error('The existing component map is unreadable. Move it aside to regenerate.')}
 if(previous&&previous.projectRepo!==projectRepo)throw Error('The component map belongs to another project. No map written.')
 const revision=mainRevision(projectRepo)
 if(!force&&previous?.revision===revision)return {status:'unchanged',revision}
 // The extractor reads committed blobs of this revision straight from the repository.
 const components=safeComponents(await extract({repo:projectRepo,revision}))
 const tmp=join(dirname(out),'.'+out.replace(/.*[/\\]/,'')+'.'+process.pid+'.tmp')
 writeFileSync(tmp,JSON.stringify({projectRepo,revision,generatedAt:now.toISOString(),components},null,1)+'\n',{mode:0o640})
 renameSync(tmp,out)
 return {status:'updated',revision,components:components.length}
}

// Migration hook for scripts/export-cases.mjs: when MW_ARCHITECTURE_MAP is set,
// refresh the generated map with the trusted V2 extractor of the checkout the
// script runs in. Returns null, and writes nothing, when that checkout has no
// extractor, so a plain case export keeps the existing map.
export async function migrateArchitecture({repo,out,force=false}){
 const extract=await loadExtractor(process.cwd())
 if(!extract)return null
 return refreshArchitecture({repo,out,extract,force})
}
