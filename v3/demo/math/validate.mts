// Run from the extracted legacy tree, leaving the original verifier intact.
import {readFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {strict as assert} from 'node:assert'
import {chromium} from '@playwright/test'
import {verifyArtifact} from './benchmarks/hard-math/artifact.ts'
import {oracleDigest,oracleSource,digest} from './benchmarks/hard-math/oracle.ts'
const d=dirname(fileURLToPath(import.meta.url))
const base=join(d,'benchmarks/hard-math')
const frozen=JSON.parse(readFileSync(join(base,'profiles/frozen-v1.json'),'utf8'))
for(const [key,path] of [['profile','profiles/v1.json'],['generator','generator.ts'],['contract','seed/CONTRACT.md']]){
 assert.equal(digest(readFileSync(join(base,path))),frozen[key+'Digest'])
}
assert.equal(await oracleDigest(),frozen.oracleDigest)
assert.equal(digest(readFileSync('CONTRACT.md')),frozen.contractDigest)
for(const seed of [1,2,3]){
 const browser=await chromium.launch({executablePath:'/usr/bin/chromium'})
 try {
 const page=await browser.newPage()
 const result=await verifyArtifact({root:process.cwd(),sha:process.env.MW_REVISION!,seed,python:join(d,'venv/bin/python'),oracleSource,oracleDigest:frozen.oracleDigest,scratch:join(process.env.HOME!,'scratch'+seed),hidden:[base,join(d,'repo.git')],warmBrowser:Promise.resolve({browser,page}),signal:AbortSignal.timeout(180000)})
 assert.ok(result.cli && result.api && result.ui && result.cases===8)
 console.log(JSON.stringify({seed,...result}))
 }finally{await browser.close()}
}
