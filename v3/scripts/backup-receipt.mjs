// Run in the legacy server environment. Capture project and digest together.
import {execFileSync} from 'node:child_process'
const repository=process.env.GITHUB_REPOSITORY
const [cli,file]=process.argv.slice(2)
if(!repository || !process.env.DATABASE_URL || !cli || !file)
 throw Error('Run on the configured server with the legacy CLI path and a new backup path')
const report=JSON.parse(execFileSync(process.execPath,[cli,'db','backup',file],{stdio:['ignore','pipe','inherit']}))
if(!report.digest || !report.takenAt)throw Error('Missing backup receipt')
console.log(JSON.stringify({...report,repository}))
