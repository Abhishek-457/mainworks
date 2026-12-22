// Browser regression for case definitions on Product → Quality, backed by a
// real temporary Git repository. Starts the Go fixture dashboard
// (TestFixtureDashboardServer) and checks desktop and phone expansion,
// keyboard toggling, the historical revision label, Definition unavailable
// and privacy. Needs Go, git and Playwright. Set CHROMIUM to choose the
// browser binary; otherwise Playwright uses its own.
const {spawn}=require('node:child_process')
const {join}=require('node:path')
const assert=require('node:assert/strict')
const {chromium}=require('playwright')
const addr=process.env.CASE_SOURCE_ADDR||'127.0.0.1:18993'
const base='http://'+addr
const secrets=/hunter2|e2e-seed|token=|\/api\/|Bearer|-secret|raw-observation|injected-|changed on HEAD|Not this case/
async function reachable(){
 try{return (await fetch(base+'/api/case-archive')).status===200}catch{return false}
}
;(async()=>{
 const server=spawn('go',['test','./internal/dashboard','-run','^TestFixtureDashboardServer$','-count=1','-v'],
  {cwd:join(__dirname,'..'),env:{...process.env,DASHBOARD_FIXTURE_ADDR:addr},stdio:'inherit',detached:true})
 let browser
 try{
  const deadline=Date.now()+120000
  while(!await reachable()){
   if(server.exitCode!=null)throw Error('fixture server exited: '+server.exitCode)
   if(Date.now()>deadline)throw Error('fixture server did not start')
   await new Promise(r=>setTimeout(r,300))
  }
  const {Cases}=await(await fetch(base+'/api/case-archive')).json()
  const demo=Cases.find(c=>c.ID==='demo-flow')
  assert(demo?.Source?.Revision&&!demo.Source.Unavailable,'demo-flow must gain a definition')
  assert.doesNotMatch(JSON.stringify(Cases),secrets)
  const revision=demo.Source.Revision.slice(0,9)
  browser=await chromium.launch(process.env.CHROMIUM?{executablePath:process.env.CHROMIUM}:{})
  for(const width of [1440,390]){
   const p=await browser.newPage({viewport:{width,height:820}})
   const errors=[]
   p.on('pageerror',e=>errors.push(e.message))
   p.setDefaultTimeout(10000)
   await p.goto(base+'/product/quality')
   await p.locator('#archive').waitFor()
   const search=p.getByLabel('Search tests and checks')
   const button=p.locator('#archive tbody button')
   const expand=async(id,key)=>{
    await search.fill(id)
    await p.waitForFunction(()=>document.querySelectorAll('#archive tbody').length===1)
    if(key){
     await button.focus()
     await p.keyboard.press(key)
    }else await button.click()
    assert.equal(await button.getAttribute('aria-expanded'),'true')
    const detail=p.locator('#'+await button.getAttribute('aria-controls'))
    await detail.waitFor()
    assert.doesNotMatch(await detail.textContent(),secrets)
    return detail
   }
   const detail=await expand('demo-flow','Enter')
   await detail.getByText('Definition from historical revision '+revision).waitFor()
   assert.deepEqual(await detail.locator('.case-source>p:not(.meta)').allTextContents(),
    ['The served board keeps blockers in one blocked group.','A second paragraph explains why.'])
   assert.deepEqual(await detail.locator('.case-steps li').allTextContents(),['seed two blockers · command',
    'the board keeps both blockers in Blocked · http · GET · Expects HTTP 200','the aged blocker clears with the unblock · http · POST · Expects HTTP 200'])
   await p.keyboard.press('Enter')
   assert.equal(await button.getAttribute('aria-expanded'),'false')
   assert(await detail.isHidden())
   await button.click()
   await detail.waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'case detail must fit at '+width)
   const argv=await expand('argv-case')
   assert.deepEqual(await argv.locator('.case-source>p:not(.meta)').allTextContents(),['First paragraph.','Second paragraph.'])
   assert.equal(await argv.locator('.case-steps li').count(),4)
   for(const id of ['missing-definition','wrong-id','huge-case','never-run','bad-revision']){
    const gone=await expand(id,'Space')
    await gone.getByText('Definition unavailable').waitFor()
    await gone.getByText(id+' · uat').waitFor()
    assert.equal(await gone.locator('.case-source').count(),0)
   }
   await p.getByLabel('Case type').selectOption({label:'All cases'})
   const registry=await expand('registry-only')
   assert.equal(await registry.getByText(/Definition|What this case checked/).count(),0)
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   assert.deepEqual(errors,[])
   await p.close()
   console.log('Case definitions passed at',width)
  }
 }finally{
  await browser?.close()
  try{process.kill(-server.pid,'SIGTERM')}catch{}
 }
})().catch(e=>{console.error(e);process.exit(1)})
