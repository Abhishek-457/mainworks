// Browser-only ledger fixture. MW_URL points at the read-only pilot.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [375,1440]){
   const p=await b.newPage({viewport:{width,height:800}})
   p.setDefaultTimeout(5000)
   const errors=[]
   p.on('pageerror',e=>errors.push(e.message))
   const at=new Date().toISOString()
   const work=[{id:17,title:'Open invoices',stage:'live',candidate:'abcdef123456',updated_at:at,goal:'Billing',proofs:['invoice','private']},
    {id:18,title:'Refund invoices',goal:'Billing',updated_at:at,stage:'live'},
    {id:19,title:'Calculate tax',goal:'Taxes',stage:'review',updated_at:at}]
   const events=Array.from({length:73},(_,id)=>({id,work_id:17,actor:'Builder',action:'assigned',stage:'building',at}))
   for(const [environment,stage] of [['candidate','approved'],['live','live']]){
    events.push({id:events.length,work_id:17,at,actor:'Validator',stage,action:'passed',evidence:{revision:'abcdef123456',environment,passed:{invoice:'HTTP 403 · No bytes',private:''}}})
   }
   const png=await p.screenshot()
   const server=require('node:http').createServer((req,res)=>{
    if(req.url!=='/evidence/live.png')return res.writeHead(404).end()
    res.writeHead(200,{'Content-Type':'image/png'}).end(png)
   })
   await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
   server.unref()
   const imageURL='http://127.0.0.1:'+server.address().port+'/evidence/live.png'
   events[74].screenshot=imageURL
   await p.route('**/api/state*',r=>r.fulfill({json:{work,events}}))
   await p.goto(new URL('/?work=17#detail',process.env.MW_URL).href)
   await p.getByText('Live · Passed',{exact:true}).waitFor()
   assert.equal(await p.locator('.verdict').count(),2)
   assert.match(await p.locator('.verdict').first().innerText(),/HTTP 403/)
   assert.match(await p.locator('.verdict').last().innerText(),/Observation private/)
   assert.equal(await p.locator('.verdict a').getAttribute('href'),imageURL)
   assert.match(await p.locator('.verdict').first().innerText(),/No screenshot shared/)
   const [image]=await Promise.all([p.waitForEvent('popup'),p.locator('.verdict a').click()])
   await image.waitForFunction(()=>document.querySelector('img')?.naturalWidth>0)
   assert.equal(image.url(),imageURL)
   await image.close()
   server.close()
   await p.getByText('Activity · 75').click()
   const log=p.getByRole('list',{name:'Work activity'})
   assert.equal(await log.locator('a').getAttribute('href'),imageURL)
   assert(await log.evaluate(n=>n.clientHeight<=innerHeight*.43&&n.scrollHeight>n.clientHeight))
   await log.locator('a').focus()
   await p.evaluate(()=>refresh())
   assert(await log.locator('a').evaluate(a=>a===document.activeElement))
   await log.focus()
   await log.evaluate(n=>n.scrollTop=240)
   await p.evaluate(()=>refresh())
   assert(await log.evaluate(n=>n.scrollTop===240&&document.activeElement===n))
   work[0].candidate='different'
   await p.evaluate(()=>refresh())
   assert.equal(await p.locator('.verdict').count(),0)
   assert.match(await p.locator('#detail').innerText(),/Earlier revision only/)
   events[74].revision=events[74].evidence.revision
   delete events[74].evidence
   await p.evaluate(()=>refresh())
   assert.equal(await p.locator('.verdict').count(),0)
   assert.equal(await log.locator('a').getAttribute('href'),imageURL)
   events.push({id:76,work_id:17,at,actor:'Validator',stage:'rework',action:'failed',revision:'failed-source',summary:'Another customer received the invoice.'})
   work[0].candidate=''
   await p.evaluate(()=>refresh())
   assert.match(await p.locator('.verdict').first().innerText(),/Revision failed-sou/)
   assert.match(await log.locator('li').first().innerText(),/Revision failed-sou/)
   assert.match(await log.locator('li').first().innerText(),/Another customer received the invoice/)
   assert.match(await p.locator('.return-reason').innerText(),/Another customer received the invoice/)
   Object.assign(events.at(-1),{qa_verdict:'fail',qa_reason:'Download button clipped at phone width.',qa_files:['1.png','run.webm']})
   await p.evaluate(()=>refresh())
   for(const box of [p.locator('.verdict').first(),log.locator('li').first(),p.locator('.return-reason')]){
    assert.match(await box.innerText(),/QA agent · Failed.*Download button clipped/s)
    assert.equal(await box.getByText('Screenshot 1 ↗').getAttribute('href'),'/api/qa/76/1.png')
    assert.equal(await box.getByText('Watch recording ↗').getAttribute('href'),'/api/qa/76/run.webm')
   }
   events.push({id:77,work_id:17,at,actor:'Code Reviewer',stage:'rework',action:'failed',revision:'invoice-v2',summary:'Another customer received a copy.',screenshot:imageURL})
   await p.evaluate(()=>refresh())
   const reason=p.locator('.return-reason')
   assert.match(await reason.innerText(),/Another customer received.*Revision invoice-v2/s)
   assert.equal(await reason.locator('a').getAttribute('href'),imageURL)
   assert.match(await log.locator('li').first().innerText(),/Revision invoice-v2/)
   events.push({id:78,work_id:17,at,actor:'Builder',stage:'rework',action:'retry'})
   await p.evaluate(()=>refresh())
   assert.match(await p.locator('.return-reason').innerText(),/Builder could not finish/)
   assert.match(await log.locator('li').first().innerText(),/Returned for rework/)
   assert.match(await p.locator('.return-reason').innerText(),/Previous failure.*Another customer received/s)
   assert.equal(await reason.locator('a').getAttribute('href'),imageURL)
   events.push({id:79,work_id:17,at,actor:'Validator',stage:'released',action:'failed',revision:'live-source'},
    {id:80,work_id:17,at,actor:'Validator',stage:'released',action:'assigned'})
   work[0].stage='released'
   await p.evaluate(()=>refresh())
   assert.match(await p.locator('.verdict').last().innerText(),/Live · Failed.*Revision live-sourc/s)
   await p.getByText(/Live · Check started/).waitFor()
   work[0].stage='live'
   await p.click('#detail a[href="/lead?goal=17"]')
   const group=p.locator('#goal-17')
   await group.locator('a').first().waitFor()
   assert.equal(await group.locator('a').count(),2)
   await p.evaluate(()=>readState())
   assert(await group.locator('a').first().isVisible())
   await p.click('#goal-19 summary')
   await p.getByText('#19 · Calculate tax').first().waitFor()
   await group.locator('a').last().click()
   await p.locator('#detail h2').getByText('Refund invoices').waitFor()
   assert.equal(await p.locator('.verdict').count(),0)
   assert.deepEqual(errors,[])
   await p.close()
   console.log('Receipts, scroll position and goal drill-down passed at',width)
  }
 }finally{await b.close()}
})()
