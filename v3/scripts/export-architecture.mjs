// Refresh the generated component map from the bound repository's main.
// Run from a trusted Mainworks checkout: MW_PROJECT=project.json node --import tsx v3/scripts/export-architecture.mjs MAP.json [--force]
import {readFileSync} from 'node:fs'
import {loadExtractor,refreshArchitecture} from './architecture-source.mjs'

const [out,...flags]=process.argv.slice(2)
if(!out||!process.env.MW_PROJECT||flags.some(f=>f!=='--force'))
 throw Error('Usage: MW_PROJECT=PROJECT.json export-architecture.mjs MAP.json [--force]')
const {Repo}=JSON.parse(readFileSync(process.env.MW_PROJECT,'utf8'))
if(!Repo)throw Error('The MW_PROJECT file has no Repo')
const extract=async options=>{
 const extractArchitecture=await loadExtractor(process.cwd())
 if(!extractArchitecture)throw Error('Run from a trusted Mainworks checkout containing src/architecture/extract.ts')
 return extractArchitecture(options)
}
console.log(JSON.stringify(await refreshArchitecture({repo:Repo,out,extract,force:flags.includes('--force')})))
