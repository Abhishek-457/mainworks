// Start mw serve with MW_FEATURE_MAP=$PWD/tests/product.json, then run with MW_URL and CHROMIUM.
// Only the browser receives the simulated ledger. Events use the /api/state receipt shape.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [320,1440]){
   const p=await browser.newPage({viewport:{width,height:860}})
   const errors=[]
   p.on('pageerror',e=>errors.push(e.message))
   p.setDefaultTimeout(5000)
   const go=path=>p.goto(new URL(path,process.env.MW_URL).href)
   const age=h=>new Date(Date.now()-h*3600000).toISOString()
   const rev='a'.repeat(40),next='b'.repeat(40)
   const work=[{id:42,candidate:rev,title:'Send receipt',stage:'live',updated_at:age(1),proofs:['receipt','receipt-email']}]
   // A whole-job test pass and a readiness proof must never satisfy a flow.
   const initial=[
    {id:1,work_id:42,actor:'Test Runner',stage:'verifying',action:'passed',at:age(6)},
    {id:2,work_id:42,actor:'Validator',stage:'validation',action:'passed',at:age(5),
     evidence:{environment:'candidate',revision:rev,passed:{receipt:'Receipt <b>shown</b>','receipt-email':''}}},
    {id:3,work_id:42,actor:'Validator',stage:'released',action:'passed',at:age(1),
     evidence:{environment:'live',revision:rev,passed:{receipt:'Live receipt','dashboard-http':'Served'}}}]
   let events=structuredClone(initial),offline=true
   await p.route('**/api/state*',r=>r.fulfill(offline?{status:503}:{json:{work,events}}))
   const refresh=()=>p.evaluate(()=>readState())
   const states=(box,text)=>box.locator('summary').getByText(text).waitFor()
   const flow=p.locator('#flow-0-0')
   await go('/product')
   await p.locator('#warning').waitFor()
   await states(flow,'Candidate Evidence not loaded · Live Evidence not loaded')
   offline=false
   await refresh()
   await states(flow,'Candidate Passed · Live Result missing')
   await states(p.locator('#flow-0-1'),'No matching result for candidate or live')
   await states(p.locator('#flow-1-0'),'Candidate No work linked · Live No work linked')
   await p.locator('#feature-2').getByText('No user flows defined').waitFor()
   await p.locator('#feature-2').getByText(/To add a flow, list it under flows/).waitFor()
   // Operational checks follow the user features, collapsed, and never ask for user flows.
   const ops=p.locator('#operational-checks')
   assert(await p.evaluate(()=>{const g=document.querySelector('.capabilities'),o=document.getElementById('operational-checks');return !g.contains(o)&&!!(g.compareDocumentPosition(o)&Node.DOCUMENT_POSITION_FOLLOWING)}))
   assert.equal(await ops.evaluate(n=>n.open),false)
   assert.equal(await ops.locator('> summary').textContent(),'Operational checks · 1')
   assert(await p.locator('#feature-7').isHidden())
   await ops.locator('> summary').focus()
   await p.keyboard.press('Enter')
   await ops.locator('#feature-7 h2').getByText('Health').waitFor()
   await ops.locator('#feature-7').getByText('/api/version',{exact:true}).waitFor()
   assert.equal(await ops.getByText('No user flows defined').count(),0)
   assert.doesNotMatch(await ops.innerText(),/Passed|Verified|linked changes/)
   await p.keyboard.press('Tab')
   const opsLink=ops.locator('#feature-7 a[target]')
   assert(await opsLink.evaluate(n=>n===document.activeElement))
   assert.equal(await opsLink.getAttribute('href'),await p.evaluate(()=>location.origin+'/status'))
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   // The section must keep the padded panel look despite #report details rules.
   const pad=width<580?'14px':'23px'
   assert.equal(await ops.evaluate(n=>getComputedStyle(n).paddingLeft),pad)
   assert.equal(await ops.evaluate(n=>getComputedStyle(n).paddingRight),pad)
   assert.equal(await ops.evaluate(n=>getComputedStyle(n).borderTopWidth),'0px')
   await refresh()
   assert(await ops.evaluate(n=>n.open))
   assert(await p.locator('#feature-2').isVisible())
   await flow.locator('summary').click()
   assert.deepEqual(await flow.locator('ol li').allTextContents(),['Select a message','Choose Send receipt','Confirm the dialog'])
   await flow.getByText('Expected · A <b>receipt</b> confirmation appears').waitFor()
   await flow.getByText('receipt · Receipt <b>shown</b>').waitFor()
   await flow.getByText('receipt-email · Observation not shared').waitFor()
   assert.equal(await p.locator('#feature-0 b').count(),0)
   await flow.getByText('Candidate · Passed · #42 · Revision aaaaaaaaa',{exact:true}).waitFor()
   await flow.getByText('Live · Result missing · #42 · Revision aaaaaaaaa · Needs receipt-email',{exact:true}).waitFor()
   assert.equal(await flow.getByText('Served').count(),0)
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   // A new candidate revision makes earlier receipts stale. The open flow stays open.
   work[0].candidate=next
   await refresh()
   await states(flow,'Candidate Stale · Live Stale')
   assert(await flow.evaluate(n=>n.open))
   await flow.getByText('Candidate · Stale · #42 · Revision aaaaaaaaa · Current bbbbbbbbb',{exact:true}).waitFor()
   assert.equal(await flow.getByText('Receipt <b>shown</b>').count(),0)
   // A later test run resets validation. The live stage alone proves nothing.
   work[0].candidate=rev
   events.push({id:4,work_id:42,actor:'Test Runner',stage:'review',action:'passed',at:age(0)})
   await refresh()
   await states(flow,'Candidate Untested · Live Untested')
   events.push({id:5,work_id:42,actor:'Validator',stage:'validation',action:'failed',at:age(0),evidence:{environment:'candidate',revision:rev,passed:{}}})
   await refresh()
   await states(flow,'Candidate Latest check failed · Live Untested')
   events=structuredClone(initial)
   await go('/product/quality')
   const coverage=p.locator('#flow-coverage')
   await coverage.getByText('3 flows defined · 5 features without flows').waitFor()
   await coverage.getByText(/operational checks? listed separately/).waitFor()
   await coverage.getByText('Candidate · Passed 1 / 3 · Result missing 1 · No work linked 1',{exact:true}).waitFor()
   await coverage.getByText('Live · Passed 0 / 3 · Result missing 2 · No work linked 1',{exact:true}).waitFor()
   await coverage.getByText('Flows by feature').click()
   await coverage.getByText('Inbox · Send a receipt').waitFor()
   await coverage.getByText('Live · Result missing · #42 · Revision aaaaaaaaa · Needs receipt-email',{exact:true}).waitFor()
   assert.equal(await coverage.getByText('Receipt <b>shown</b>').count(),0)
   await refresh()
   assert(await p.locator('#flow-coverage-list').evaluate(n=>n.open))
   for(const view of ['Validation history','Current checks','Test cases']){
    await p.locator('#quality-views').getByText(view).click()
    assert(await coverage.isVisible())
   }
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   assert.deepEqual(errors,[])
   await p.close()
   console.log('Feature flows and coverage passed at',width)
  }
 }finally{await browser.close()}
})()
