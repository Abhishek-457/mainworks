// Run with Playwright installed and MW_URL pointed at a read-only pilot.
// Serves fixed synthetic history to Performance and checks window boundaries,
// unfinished work, rates, timing, help tooltips, both themes and a narrow screen.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
const H=3600000
function state(){
 const now=Date.now(),at=h=>new Date(now-h*H).toISOString()
 const item=(id,stage,h)=>({id,title:'Item '+id,stage,priority:1,goal:'Metrics',criteria:'Synthetic',needs:[],updated_at:at(h)})
 const e=(work_id,h,action,stage)=>({work_id,at:at(h),action,stage,actor:'Coordinator'})
 const events=[
  e(5,30,'assigned','building'),e(5,29,'passed','merged'),e(5,28,'passed','live'),
  e(3,20,'assigned','building'),e(3,13,'passed','merged'),e(3,1,'passed','live'),
  e(1,14,'assigned','building'),e(1,11.5,'submitted','queued'),e(1,11.25,'started','verifying'),e(1,11,'passed','merged'),e(1,10,'passed','live'),
  e(2,5,'assigned','building'),e(2,4.75,'submitted','queued'),e(2,4.25,'started','verifying'),e(2,4,'passed','merged'),e(2,3.5,'retry','released'),e(2,2,'passed','live'),
  e(4,2.5,'assigned','building'),e(4,2,'failed','verifying')
 ].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
 return {work:[item(1,'live',10),item(2,'live',2),item(3,'live',1),item(4,'building',2),item(5,'live',28),item(6,'queued',.5)],events,paused:false}
}
const common={'score-unfinished':'2 · Any window','score-cost':'Not tracked','score-defects':'Not tracked'}
const expected={
 '12h':{'metric-merges':'0.17/h | 2 merges · 12h','metric-live':'0.25/h | 3 live items · 12h','metric-main':'2h 0m | Median · P90 3h 0m · 2 items','metric-claim-live':'4h 0m | Median · P90 19h 0m · 3 items','score-first-pass':'67% · 2 / 3 live items','score-retries':'1 · 12h','score-queue':'22m 30s · P90 30m 0s · 2 waits','score-cohort':'2 items · 1 live · 1 unfinished'},
 '24h':{'metric-merges':'0.13/h | 3 merges · 24h','metric-live':'0.13/h | 3 live items · 24h','metric-main':'3h 0m | Median · P90 7h 0m · 3 items','metric-claim-live':'4h 0m | Median · P90 19h 0m · 3 items','score-first-pass':'67% · 2 / 3 live items','score-retries':'1 · 24h','score-queue':'22m 30s · P90 30m 0s · 2 waits','score-cohort':'4 items · 3 live · 1 unfinished'},
 '3h':{'metric-merges':'0.00/h | 0 merges · 3h','metric-live':'0.67/h | 2 live items · 3h','metric-main':'— | Median · P90 — · 0 items','metric-claim-live':'11h 0m | Median · P90 19h 0m · 2 items','score-first-pass':'50% · 1 / 2 live items','score-retries':'0 · 3h','score-queue':'— · P90 — · 0 waits','score-cohort':'1 item · 0 live · 1 unfinished'}
}
const read=()=>Object.fromEntries([
 ...[...document.querySelectorAll('#report .metrics>article')].map(n=>[n.id,n.querySelector('b').textContent+' | '+n.querySelector('.meta').textContent]),
 ...[...document.querySelectorAll('#report .scores>div')].map(n=>[n.id,n.querySelector('dd').textContent])
])
// Goals fixture in minutes before now: a duplicate merge, a benchmark item,
// one item per retry cause (including a QA-blocked validation retry), an
// operator-resolved hold that later passed live, and previous-window items.
function improvementState(){
 const now=Date.now(),at=m=>new Date(now-m*60000).toISOString()
 const item=(id,stage,goal='Delivery')=>({id,title:'Item '+id,stage,priority:1,goal,criteria:'Synthetic',needs:[],updated_at:at(1)})
 const e=(work_id,m,action,stage,extra)=>({work_id,at:at(m),action,stage,actor:'Coordinator',...extra})
 const events=[
  e(1,300,'assigned','building'),e(1,30,'passed','merged'),e(1,10,'passed','merged'),e(1,5,'passed','live'),
  e(2,400,'assigned','building'),e(2,350,'failed','rework'),e(2,90,'passed','merged'),e(2,80,'retry','validation',{qa_verdict:'blocked'}),e(2,70,'passed','live'),
  e(3,100,'assigned','building'),e(3,95,'retry','rework'),e(3,60,'base-moved','queued'),e(3,40,'passed','merged'),e(3,20,'passed','live'),
  e(4,50,'assigned','building'),e(4,45,'recovered','building'),e(4,30,'attention','validation'),
  e(5,50,'assigned','building'),e(5,15,'passed','merged'),e(5,10,'passed','live'),
  e(6,900,'assigned','building'),e(6,800,'passed','merged'),e(6,780,'passed','live'),
  e(7,600,'assigned','building'),e(7,590,'failed','rework',{actor:'Validator',private_qa:true}),
  e(8,55,'assigned','building'),e(8,50,'attention','validation'),e(8,48,'attention-resolved','validation',{actor:'Operator'}),e(8,30,'passed','merged'),e(8,20,'passed','live'),
  e(9,95,'assigned','building'),e(9,25,'retry','released',{private_qa:true})
 ].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
 return {work:[item(1,'live'),item(2,'live'),item(3,'live'),item(4,'validation'),item(5,'live','Benchmark'),item(6,'live'),item(7,'rework'),item(8,'live'),item(9,'validation')],events,paused:false}
}
const goalsConfig={targets:{mergedPerHour:10,livePerHour:1,firstPassRate:.9,retriesPerItem:.2,claimToLiveMinutes:15,attentionRate:.05},benchmarkGoals:['Benchmark']}
const rolling={
 'goal-merged':'3 items | 4 merges · rolling 60 min | Previous 60 min · 1 item | Target ≥ 10 · Missed',
 'goal-live':'3 items | 3 live checks · rolling 60 min | Previous 60 min · 1 item | Target ≥ 1 · Met'
}
const goalExpected={
 '12h':{...rolling,
  'goal-claim-live':'3h 7m | P90 5h 30m · 4 items | Previous 12h · 2h 0m · 1 item | Target ≤ 15m 0s median · Missed',
  'goal-first-pass':'25% | 1 / 4 live items | Previous 12h · 100% · 1 / 1 | Target ≥ 90% · Missed',
  'goal-retries':'0.29/item | 2 retries · 9 disruptions · 7 items · 3 not live | Previous 12h · 0.00/item · 0 disruptions · 1 item | Target ≤ 0.2 · Missed',
  'goal-attention':'14% | 1 / 7 cohort items held | Previous 12h · 0% · 0 / 1 | Target ≤ 5% · Missed'},
 '3h':{...rolling,
  'goal-claim-live':'3h 7m | P90 5h 30m · 4 items | Previous 3h · No samples | Target ≤ 15m 0s median · Missed',
  'goal-first-pass':'25% | 1 / 4 live items | Previous 3h · No samples | Target ≥ 90% · Missed',
  'goal-retries':'0.50/item | 2 retries · 6 disruptions · 4 items · 2 not live | Previous 3h · 0.00/item · 0 disruptions · 1 item | Target ≤ 0.2 · Missed',
  'goal-attention':'25% | 1 / 4 cohort items held | Previous 3h · 0% · 0 / 1 | Target ≤ 5% · Missed'}
}
const emptyGoals={
 'goal-merged':'0 items | 0 merges · rolling 60 min | Previous 60 min · 0 items | No target set',
 'goal-live':'0 items | 0 live checks · rolling 60 min | Previous 60 min · 0 items | No target set',
 'goal-claim-live':'— | No samples | Previous 12h · No samples | No target set',
 'goal-first-pass':'— | No live items | Previous 12h · No samples | No target set',
 'goal-retries':'— | No items first assigned | Previous 12h · No samples | No target set',
 'goal-attention':'— | No items first assigned | Previous 12h · No samples | No target set'
}
const readGoals=()=>Object.fromEntries([...document.querySelectorAll('#improvement .goal-metric')].map(n=>[n.id,[n.querySelector('.goal-value').textContent,n.querySelector('.goal-meta').textContent].join(' | ')]))
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [1280,360]){
   const context=await browser.newContext({viewport:{width,height:800},hasTouch:width<500})
   const page=await context.newPage(),errors=[]
   page.on('pageerror',e=>errors.push(e.message))
   page.setDefaultTimeout(5000)
   await page.route('**/api/state',r=>r.fulfill({json:state()}))
   await page.route('**/api/performance-config',r=>r.fulfill({json:{targets:{}}}))
   await page.goto(new URL('/performance',process.env.MW_URL).href)
   await page.locator('#metric-merges').waitFor()
   for(const [key,want] of Object.entries(expected)){
    await page.getByRole('button',{name:key,exact:true}).click()
    const got=await page.evaluate(read)
    for(const [id,value] of Object.entries({...common,...want}))assert.equal(got[id],value,key+' '+id+' at '+width)
   }
   assert.equal(await page.locator('#report table').count(),0,'no duplicate latency table')
   assert.equal(await page.locator('#report .chart').count(),1,'delivery trend kept')
   assert.equal(await page.locator('#report a[href="/?work=4#detail"]').count(),1,'failed work linked')
   assert.equal(await page.locator('#report a[href="/factory"]').count(),1,'diagnostics link')
   assert.equal(await page.locator('#report a[href="/factory?tab=work"]').count(),1,'failed attempts link to Work')
   assert.equal(await page.locator('#report .metrics>article,#report .scores>div').count(),11)
   assert.equal(await page.locator('#report .metrics>article mw-help,#report .scores>div mw-help').count(),11,'one help per metric')
   assert.equal(await page.locator('#improvement .goal-metric').count(),6,'goals panel beside existing metrics')
   assert.match(await page.locator('#goals-note').textContent(),/No goals configured/)
   const button=page.getByRole('button',{name:'About claim → live'}),tip=page.locator('#metric-claim-live [role=tooltip]')
   await (width<500?button.tap():button.click())
   await tip.waitFor()
   assert.match(await tip.textContent(),/first assignment.*P90/s)
   const box=await tip.boundingBox()
   assert(box.x>=0&&box.x+box.width<=width,'tooltip inside viewport at '+width)
   await page.keyboard.press('Escape')
   await tip.waitFor({state:'hidden'})
   const focused=page.locator('#score-unfinished [role=tooltip]')
   await page.getByRole('button',{name:'About unfinished now'}).focus()
   await focused.waitFor()
   assert.match(await focused.textContent(),/window/)
   await page.keyboard.press('Escape')
   const [first,second]=await Promise.all(['#metric-merges','#metric-live'].map(s=>page.locator(s).boundingBox()))
   assert.equal(first.y<second.y,width<500,'cards stack only on narrow screens')
   for(const theme of ['dark','light']){
    if(theme==='light')await page.getByRole('button',{name:'Light theme'}).click()
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.theme),theme)
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),theme+' overflow at '+width)
   }
   assert.deepEqual(errors,[])
   await context.close()
   console.log('Performance metrics passed at',width)
  }
  // Goals and comparisons: windows, duplicates, benchmark separation, retry
  // causes, operator holds, drill-down, retained disclosure and the empty state.
  for(const width of [1280,360]){
   const context=await browser.newContext({viewport:{width,height:800},hasTouch:width<500})
   const page=await context.newPage(),errors=[]
   page.on('pageerror',e=>errors.push(e.message))
   page.setDefaultTimeout(5000)
   await page.route('**/api/state',r=>r.fulfill({json:improvementState()}))
   await page.route('**/api/performance-config',r=>r.fulfill({json:goalsConfig}))
   await page.goto(new URL('/performance',process.env.MW_URL).href)
   await page.locator('#goal-retries').waitFor()
   for(const [key,want] of Object.entries(goalExpected)){
    await page.getByRole('button',{name:key,exact:true}).click()
    assert.deepEqual(await page.evaluate(readGoals),want,key+' goals at '+width)
   }
   assert.equal(await page.locator('#metric-live .meta').textContent(),'4 live items · 3h','benchmark excluded from existing cards')
   assert.equal(await page.locator('#benchmark-work span').textContent(),'Benchmark work · 1 item · 1 live in 3h · Excluded from every figure on this page.')
   assert.equal(await page.locator('#benchmark-work a[href="/factory?work=5#detail"]').count(),1)
   assert.equal(await page.locator('#improvement .goal-metric a[href="/factory?work=5#detail"]').count(),0,'benchmark never contributes')
   const hrefs=selector=>page.locator(selector).evaluateAll(links=>links.map(a=>a.getAttribute('href')))
   const work=ids=>ids.map(id=>'/factory?work='+id+'#detail')
   await page.getByRole('button',{name:'12h',exact:true}).click()
   assert.deepEqual(await hrefs('#goal-merged .goal-current a'),work([1,3,8]),'duplicate merges count once')
   assert.deepEqual(await hrefs('#goal-merged .goal-previous a'),work([2]))
   await page.locator('#goal-retries summary').click()
   assert.deepEqual(await page.locator('#goal-retries [data-kind]').allTextContents(),['Infrastructure retries · 2','QA blocks · 3','Product rework · 1','Retests after a base change · 1','Unknown · 2'],'a withheld-QA retry at released is Unknown like at validation')
   assert.deepEqual(await hrefs('#goal-retries .goal-current a'),work([1,2,3,4,7,8,9]),'cohort includes unfinished work')
   await page.getByRole('button',{name:'24h',exact:true}).click()
   assert(await page.locator('#goal-retries').evaluate(n=>n.open),'disclosure survives a refresh')
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'goals overflow at '+width)
   await page.unroute('**/api/state')
   await page.unroute('**/api/performance-config')
   await page.route('**/api/state',r=>r.fulfill({json:{work:[],events:[],paused:false}}))
   await page.route('**/api/performance-config',r=>r.fulfill({json:{targets:{}}}))
   await page.reload()
   await page.locator('#goal-retries').waitFor()
   await page.getByRole('button',{name:'12h',exact:true}).click()
   assert.deepEqual(await page.evaluate(readGoals),emptyGoals,'empty state at '+width)
   assert.match(await page.locator('#goals-note').textContent(),/No goals configured/)
   assert.equal(await page.locator('#benchmark-work').count(),0)
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'empty goals overflow at '+width)
   assert.deepEqual(errors,[])
   await context.close()
   console.log('Performance goals passed at',width)
  }
 }finally{await browser.close()}
// The browser harness runs this file, so it also exercises the interactive QA driver, the layout
// observations it adds to every brief, and then the wrapper.
})().then(()=>require('./qa-interactive.cjs')).then(()=>require('./qa-layout.cjs')).then(()=>require('./qa-interactive-wrapper.cjs'))
