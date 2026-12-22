// Start mw serve with MW_FEATURE_MAP=$PWD/tests/product.json. Only the browser receives the simulated ledger.
// Product → Project guide runs in its own browser alongside, at phone and desktop widths.
require('./project-guide.cjs')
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
   const work=[{id:42,candidate:'abc',feature:1,title:'Send receipt',stage:'live',updated_at:age(1),proofs:['receipt']},
    {id:43,title:'Export',proofs:['receipt','unit:download'],stage:'rework',updated_at:age(36)}]
   const events=[
    {id:1,work_id:43,actor:'Test Runner',stage:'rework',action:'failed',at:age(36)},
    {id:2,work_id:42,actor:'Validator',stage:'approved',action:'passed',at:age(4)},
    {id:3,work_id:42,actor:'Validator',stage:'live',action:'passed',at:age(1)}]
   let offline=false
   let release
   const pending=new Promise(resolve=>{release=resolve})
   await p.route('**/api/state*',async r=>{
    await pending
    await r.fulfill(offline?{status:503}:{json:{work,events}})
   })
   await go('/product')
   await p.getByText('Reading linked work…').waitFor()
   await p.focus('#feature-0 a')
   offline=true
   release()
   await p.locator('#warning').waitFor()
   assert(await p.locator('#feature-0 a').evaluate(n=>n===document.activeElement))
   await p.locator('#warning').waitFor()
   await p.getByText('Inbox').waitFor()
   assert.doesNotMatch(await p.locator('#project-map').textContent(),/private/)
   for(const label of ['/search?tab=all','/docs#install','No route configured','#install','/search?view=grid']){
    await p.getByText(label,{exact:true}).waitFor()
   }
   assert.equal(await p.getByText('Route withheld').count(),1)
   await p.getByText('/billing · Query withheld').waitFor()
   await p.getByText('Linked work unavailable').waitFor()
   offline=false
   work[0].stage='review'
   await p.evaluate(()=>readState())
   await p.getByText('0 / 2 linked changes verified').waitFor()
   work[0].stage='live'
   await p.evaluate(()=>readState())
   assert.equal(await p.locator('header nav a').count(),5)
   await p.getByText('1 / 2 linked changes verified').click()
   await p.locator('#changes-0 a').waitFor()
   assert.match(await p.locator('#changes-0 summary').textContent(),/1 unavailable/)
   assert.equal(await p.locator('#feature-0 a[target]').count(),1)
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   // Imported history stays separate from live checks. Native pages, a migrated snapshot and a failed read.
   for(const [snapshot,note] of [[{TakenAt:'',Work:null},'No imported snapshot configured'],[null,'Imported history unavailable']]){
    await p.unroute('**/api/work-archive')
    await p.route('**/api/work-archive',r=>r.fulfill(snapshot?{json:snapshot}:{status:503}))
    await p.reload()
    await p.locator('#feature-0').getByText(note).waitFor()
    await p.getByText('1 / 2 linked changes verified').waitFor()
    assert.equal(await p.locator('#imported-work').count(),0)
    assert(await p.getByText('No linked work').count()>1)
   }
   await p.unroute('**/api/work-archive')
   await p.route('**/api/work-archive',r=>r.fulfill({json:{TakenAt:age(72),Work:[
    {Key:'GY-8',Title:'Old inbox',Goal:'Mail',Stage:'done'},
    {Key:'GY-12',Title:'Draft rules',Goal:'',Stage:'held'},
    {Key:'GY-13',Title:'Spam filter',Goal:'',Stage:'done'}]}}))
   await p.reload()
   const imported=p.locator('#imported-work')
   await imported.getByText('Imported work · 3').waitFor()
   await imported.getByText('Original stages · done 2 · held 1').waitFor()
   assert.equal(await imported.locator('a').getAttribute('href'),'/factory?tab=work&source=archive')
   await p.getByText('1 / 2 linked changes verified').waitFor()
   assert.equal(await p.getByText('No linked work').count(),0)
   await p.locator('#feature-0').getByText('1 / 2 imported records matched · 1 not in snapshot').click()
   const old=p.locator('#imported-0 a')
   assert.equal(await old.getAttribute('href'),'/factory?tab=work&source=archive&work=GY-8#detail')
   await p.locator('#imported-0').getByText('Original stage · done').waitFor()
   await p.locator('#imported-0').getByText('GY-9 · Not in snapshot').waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   work[0].stage='review'
   await p.evaluate(()=>readState())
   await p.getByText(/No V3 live checks since migration/).waitFor()
   assert(await p.locator('#imported-0').isVisible())
   work[0].stage='live'
   await p.evaluate(()=>readState())
   await p.getByText('1 / 2 linked changes verified').waitFor()
   await old.click()
   await p.locator('#detail h2').getByText('Old inbox').waitFor()
   assert.equal(new URL(p.url()).searchParams.get('work'),'GY-8')
   await p.unroute('**/api/work-archive')
   await go('/product')
   await p.getByText('1 / 2 linked changes verified').waitFor()
   offline=true
   await p.click('#product-tabs a[href="/product/architecture"]')
   await p.getByText('Search · Unmapped').waitFor()
   await p.focus('#dependencies a')
   await p.keyboard.press('Enter')
   await p.locator('.component h2').getByText('Mail API').waitFor()
   assert(await p.locator('#selected-component').evaluate(el=>el===document.activeElement))
   await p.reload()
   await p.locator('#parents a').getByText('Web').waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await p.locator('.indirect a').getByText('Desktop').waitFor()
   offline=false
   await p.reload()
   await p.locator('.map-signals').waitFor()
   assert.deepEqual(await p.locator('.map-signals strong').allTextContents(),['1','1','2'])
   await p.locator('.connections + .indirect a').click()
   await p.locator('#selected-component').getByText('Desktop').waitFor()
   // Generated map: actionable empty states, source label and a new main without restart.
   const generated={Status:'missing'}
   await p.route('**/api/architecture',r=>r.fulfill({json:generated}))
   await p.evaluate(()=>{const m=document.getElementById('project-map'),c=JSON.parse(m.textContent);c.ProductArchitecture=[];m.textContent=JSON.stringify(c)})
   await p.evaluate(()=>readState())
   await p.getByText(/has not been generated yet\. Run v3\/scripts\/export-architecture\.mjs/).waitFor()
   Object.assign(generated,{Status:'ok',Revision:'a'.repeat(40),GeneratedAt:age(1),Components:[{Name:'Gateway',DependsOn:['Billing']},{Name:'Billing',DependsOn:[]}]})
   await p.evaluate(()=>readState())
   await p.getByText(/Source \u00b7 Generated from main \u00b7 aaaaaaa/).waitFor()
   await p.locator('#selected-component').getByText('Gateway').waitFor()
   await p.locator('#dependencies a').getByText('Billing').waitFor()
   await p.locator('#parents').getByText(/Nothing at main uses this component\. Select another component/).waitFor()
   await p.getByText(/add this component under architectureWorkIDs/).waitFor()
   generated.Revision='b'.repeat(40)
   await p.evaluate(()=>readState())
   await p.getByText(/Generated from main \u00b7 bbbbbbb/).waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await p.unroute('**/api/architecture')
   const snapshot=age(48)
   await p.route('**/api/case-archive',r=>r.fulfill({json:{TakenAt:snapshot,Window:20,Cases:[
    {Title:'Open mail',ID:'download-mail',Category:'ui',Target:'uat',Runs:1,Result:'fail',SHA:'abc',At:age(50),PassRate:0,
     Source:{Revision:'abc'+'0'.repeat(37),Description:'Opens the newest message.\n\nShows <b>bold</b> as text.',Steps:[
      {Name:'Open the inbox',Kind:'http',Method:'GET',Status:200,Path:'/api/mail?token=leak-token'},
      {Name:'Select the message',Kind:'browser',Run:['node','leak-argv']}]}},
    {Title:'Read mail',ID:'read',Category:'ui',Target:'',Runs:0},
    ...Array.from({length:60},(_,i)=>({Title:'Case '+i,ID:String(i),Category:'ui',Target:'uat',Runs:1,Result:'pass',...(i?{}:{Source:{Unavailable:true}})}))
   ]}}))
   await p.click('#product-tabs a[href="/product/quality"]')
   await p.locator('#archive').waitFor()
   assert(await p.evaluate(()=>document.getElementById('archive').getBoundingClientRect().top>10))
   assert(await p.locator('#current-cases').isHidden())
   await p.click('#quality-views a[href="#current"]')
   await p.getByText('receipt · No recorded pass').waitFor()
   await p.locator('#current-cases h3').getByText('QA observations').waitFor()
   await p.locator('#current-cases').getByText('unit:download · No recorded pass').waitFor()
   assert.equal(await p.locator('#archive').getByText('unit:download').count(),0)
   const view=async name=>{await p.locator('#quality-views').getByText(name).click();await p.locator('#quality-views [aria-current]').getByText(name).waitFor()}
   assert(await p.locator('#report').isHidden())
   await view('Validation history')
   assert(await p.locator('#catalog').isHidden())
   const info=p.getByRole('button',{name:'How attempts count'})
   await info.hover()
   await info.locator('+ span').waitFor()
   await info.focus()
   await p.evaluate(()=>readState())
   assert(await info.evaluate(b=>b===document.activeElement))
   await p.keyboard.press('Escape')
   await view('Test cases')
   await p.getByText('Historical results · '+await p.evaluate(t=>new Date(t).toLocaleString(),snapshot)).waitFor()
   await view('Current checks')
   work[1].proofs.push(...Array.from({length:45},(_,i)=>'extra-'+i))
   await p.evaluate(()=>readState())
   assert(await p.locator('#archive').isHidden())
   await p.locator('#current-cases summary:visible').last().focus()
   work[1].proofs.unshift('first')
   await p.evaluate(()=>readState())
   assert(await p.getByLabel('Search tests and checks').evaluate(n=>n===document.activeElement))
   work[1].proofs.shift()
   await p.getByLabel('Search tests and checks').fill('extra-')
   await p.click('#next')
   await p.getByText('41–45 of 45').waitFor()
   assert(await p.locator('#prev').evaluate(n=>n===document.activeElement))
   await p.keyboard.press('Tab')
   assert(await p.locator('#current-cases summary:visible').first().evaluate(n=>n===document.activeElement))
   await p.keyboard.press('Shift+Tab')
   const removed=work[1].proofs.splice(-5)
   await p.evaluate(()=>readState())
   await p.getByText('1–40 of 40').waitFor()
   assert(await p.getByLabel('Rows per page').evaluate(n=>n===document.activeElement))
   work[1].proofs.push(...removed)
   await p.evaluate(()=>readState())
   await p.getByText('1–40 of 45').waitFor()
   let deliver
   const delayed=new Promise(resolve=>{deliver=resolve})
   await p.route('**/api/case-archive',async r=>{await delayed;await r.fallback()},{times:1})
   await p.reload()
   await p.getByText('1–40 of 48').waitFor()
   await p.click('#next')
   await p.getByText('41–48 of 48').waitFor()
   deliver()
   await p.getByText('41–48 of 48').waitFor()
   await p.click('#prev')
   await go('/product/quality#archive')
   await p.getByText('1–40 of 61').waitFor()
   await p.locator('#archive').waitFor()
   await p.waitForFunction(()=>scrollY>0&&(document.getElementById('archive').getBoundingClientRect().top<10||scrollY+innerHeight>=document.documentElement.scrollHeight-1))
   await p.getByLabel('Search tests and checks').fill('not-found-zzz')
   await p.getByText('No cases match these filters.').waitFor()
   work[1].proofs.splice(2)
   await p.evaluate(()=>readState())
   await view('Current checks')
   await p.getByLabel('Search tests and checks').fill('find a message')
   await p.getByText('Configured suites · Search').click()
   await p.getByText('Search · Find a message').waitFor()
   assert(await p.getByText('Compose · Write a message').isHidden())
   await p.getByText('Configured suites · Search · Whole job · failed').waitFor()
   await p.getByText('Configured suites · Search').click()
   await p.getByLabel('Search tests and checks').fill('download')
   await p.locator('#current-cases summary').filter({hasText:'unit:download'}).waitFor()
   await view('Test cases')
   const table=p.getByRole('table',{name:'Imported test cases'})
   await table.getByRole('columnheader',{name:'Runs'}).waitFor()
   const mail=table.getByRole('row').filter({has: p.getByRole('rowheader',{name:'Open mail'})})
   assert.equal(await mail.getByRole('cell').count(),3)
   const open=table.getByRole('button',{name:'Open mail'})
   await open.focus()
   await p.keyboard.press('Enter')
   await table.getByText(/0% passed among/).waitFor()
   const openDetail=p.locator('#'+await open.getAttribute('aria-controls'))
   await openDetail.getByText('Definition from historical revision abc000000 recorded by this run').waitFor()
   assert.deepEqual(await openDetail.locator('.case-source>p:not(.meta)').allTextContents(),['Opens the newest message.','Shows <b>bold</b> as text.'])
   assert.equal(await openDetail.locator('.case-source b').count(),0)
   assert.deepEqual(await openDetail.locator('.case-steps li').allTextContents(),['Open the inbox · http · GET · Expects HTTP 200','Select the message · browser'])
   assert.doesNotMatch(await p.locator('#archive').textContent(),/leak-token|leak-argv|api\/mail/)
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await p.keyboard.press('Space')
   assert.equal(await open.getAttribute('aria-expanded'),'false')
   await p.getByLabel('Search tests and checks').clear()
   await p.getByText('1–40 of 61').waitFor()
   const zero=table.locator('button[data-case-id="0"]')
   await zero.click()
   const zeroDetail=p.locator('#'+await zero.getAttribute('aria-controls'))
   await zeroDetail.getByText('Definition unavailable').waitFor()
   await zeroDetail.getByText('0 · ui · uat · Optional',{exact:true}).waitFor()
   assert.equal(await zeroDetail.locator('.case-source').count(),0)
   await zero.click()
   await view('Current checks')
   await p.getByLabel('Search tests and checks').fill('unit:download')
   assert(await p.locator('#current-cases summary').filter({hasText:'unit:download'}).isVisible())
   await p.evaluate(()=>readState())
   assert(await p.locator('details[data-key=proof-receipt]').isHidden())
   await p.getByLabel('Search tests and checks').clear()
   await view('Test cases')
   assert.equal(await p.getByLabel('Case type').inputValue(),'E2E')
   await p.getByText('1–40 of 61').waitFor()
   assert(await p.getByText('No cases match these filters.').isHidden())
   assert(await p.locator('#current-cases').isHidden())
   await p.getByText('Open mail').click()
   await p.getByText(/0% passed among/).waitFor()
   const results=p.locator('#archive .results')
   await open.focus()
   await results.evaluate(n=>n.scrollTop=100)
   work[1].proofs.push('extra')
   await p.evaluate(()=>readState())
   assert.equal(await open.getAttribute('aria-expanded'),'true')
   assert(await open.evaluate(n=>n===document.activeElement))
   assert.equal(await results.evaluate(n=>n.scrollTop),100)
   work[1].proofs.pop()
   await p.evaluate(()=>readState())
   await table.getByRole('button').last().focus()
   work[1].proofs.push('extra')
   await p.evaluate(()=>readState())
   assert(await table.getByRole('button').last().evaluate(n=>n===document.activeElement))
   work[1].proofs.pop()
   await p.evaluate(()=>readState())
   await p.locator('#next').focus()
   await p.keyboard.press('Enter')
   await p.getByText('41–61 of 61').waitFor()
   assert.equal(await p.locator('#archive tbody').count(),21)
   await p.keyboard.press('Tab')
   const firstCase=table.getByRole('button').first()
   assert(await firstCase.evaluate(n=>n===document.activeElement))
   await p.keyboard.press('Enter')
   assert.equal(await firstCase.getAttribute('aria-expanded'),'true')
   await p.locator('#prev').press('Enter')
   await p.getByLabel('Rows per page').selectOption('20')
   await p.getByText('1–20 of 61').waitFor()
   await p.locator('#next').focus()
   await p.keyboard.press('Enter')
   await p.keyboard.press('Enter')
   await p.getByText('41–60 of 61').waitFor()
   await p.getByLabel('Case result').selectOption('Passed')
   await p.getByText('1–20 of 60').waitFor()
   await p.getByLabel('Case result').selectOption('All results')
   await p.getByLabel('Rows per page').selectOption('40')
   await p.getByLabel('Case type').selectOption({label:'All cases'})
   await p.getByText('1–40 of 62').waitFor()
   // Group imported cases by explicit caseIDs. Shared cases appear in every
   // journey that names them; the pager keeps paging the unique case list and
   // plan-only journeys stay visible beside imported cases, on every page.
   const group=p.getByLabel('Group by')
   assert(await group.isVisible())
   assert(await p.getByText('Group by',{exact:true}).isVisible())
   const sections=p.locator('#archive .case-group')
   const unmappedSection=sections.filter({hasText:'Unmapped'})
   await group.selectOption({label:'By user flow'})
   await p.getByText('62 unique cases · 63 rows across groups').waitFor()
   await p.getByText('1–40 of 62').waitFor()
   await unmappedSection.getByText('Not named by caseIDs in the project map. Joining never uses titles.').waitFor()
   assert.equal(await unmappedSection.locator('tbody').count(),38)
   const sent=sections.filter({hasText:'Inbox · Send a receipt'})
   await sent.getByText('Declared tests (plan) · 2 checks · current map, no recorded result').waitFor()
   await sent.getByText('e2e · e2e/receipt.spec.ts · A receipt appears after confirming').waitFor()
   await sent.getByText('unit · internal/mail/receipt_test.go · Renders the receipt text').waitFor()
   assert.equal(await sent.getByRole('link',{name:'Open in Product → Features'}).getAttribute('href'),'/product#flow-0-0')
   assert.equal(await sections.filter({hasText:'Open mail'}).count(),2)
   await sent.getByRole('button',{name:'Open mail'}).click()
   await sent.getByText('0% passed among').waitFor()
   await sent.getByRole('button',{name:'Open mail'}).click()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await p.click('#next')
   await p.getByText('41–62 of 62').waitFor()
   // A flow whose named cases sit on page 1 keeps its declared plan visible
   // as a plan-only group with no results table.
   const planOnly=sections.filter({hasText:'No imported cases name this journey on this page.'})
   assert.equal(await planOnly.count(),1)
   await planOnly.getByText('Inbox · Send a receipt').waitFor()
   await planOnly.getByText('e2e · e2e/receipt.spec.ts · A receipt appears after confirming').waitFor()
   assert.equal(await planOnly.locator('table').count(),0)
   assert.equal(await unmappedSection.locator('tbody').count(),22)
   assert(await p.getByText('62 unique cases · 63 rows across groups').isVisible())
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await group.selectOption({label:'By feature'})
   await p.getByText('62 unique cases · 62 rows across groups').waitFor()
   await p.getByText('1–40 of 62').waitFor()
   // Page 1 groups both Inbox cases and shows the declared plan inline.
   const inbox=sections.filter({hasText:'Inbox · 2'})
   await inbox.getByText('Inbox · Send a receipt · e2e · e2e/receipt.spec.ts · A receipt appears after confirming').waitFor()
   assert.equal(await inbox.locator('tbody').count(),2)
   assert.equal(await sections.filter({hasText:'No imported cases name this journey'}).count(),0)
   // Page 2 keeps the plan-only group visible in both modes.
   await p.click('#next')
   await p.getByText('41–62 of 62').waitFor()
   const planFeature=sections.filter({hasText:'No imported cases name this journey on this page.'})
   assert.equal(await planFeature.count(),1)
   await planFeature.getByText('Inbox · Send a receipt').waitFor()
   await planFeature.getByText('unit · internal/mail/receipt_test.go · Renders the receipt text').waitFor()
   assert.equal(await planFeature.locator('table').count(),0)
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await group.selectOption({label:'Flat list'})
   await p.getByRole('table',{name:'Imported test cases'}).waitFor()
   assert.equal(await sections.count(),0)
   assert(await p.getByText('rows across groups').isHidden())
   await p.getByText('1–40 of 62').waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   assert(await p.locator('#current-cases').isHidden())
   await p.getByLabel('Case result').selectOption({label:'Never run'})
   await p.getByText('Read mail').waitFor()
   assert.equal(await p.getByText('Open mail').count(),0)
   await p.getByLabel('Search tests and checks').fill('absent')
   await p.getByText('0 of 0').waitFor()
   await p.getByText('No cases match these filters.').waitFor()
   await p.getByLabel('Case result').selectOption({label:'All results'})
   await p.getByLabel('Search tests and checks').clear()
   await view('Current checks')
   events[2].evidence={environment:'live',revision:'abc',passed:{receipt:'Mail delivered '.repeat(60)}}
   await p.evaluate(()=>readState())
   await p.getByText('receipt · 1 recorded result').click()
   await p.getByText('Mail delivered').waitFor()
   assert(await p.getByText('Mail delivered').evaluate(n=>n.clientHeight===n.scrollHeight))
   await p.locator('details[data-key=proof-receipt]').getByText('#43 · Stage Rework · No current validation').waitFor()
   const receipt=p.locator('#current-cases a[data-event="3"]')
   await p.getByText('Browser suites · 2 · Last completed verdict · failed').click()
   await p.getByText('#43 · Automated job failed').focus()
   events.push({id:8,work_id:42,actor:'Test Runner',action:'passed',stage:'review',at:age(1)})
   await p.evaluate(()=>readState())
   const suiteHeading=p.locator('details[data-key=suites] summary')
   assert(await suiteHeading.evaluate(n=>document.activeElement===n))
   await p.getByText('#42 · Automated job passed').waitFor()
   events.pop()
   await p.evaluate(()=>readState())
   await receipt.scrollIntoViewIfNeeded()
   await receipt.focus()
   events[1].evidence={environment:'candidate',revision:'abc',passed:{receipt:''}}
   await p.evaluate(()=>readState())
   await p.getByText('Observation not shared').waitFor()
   assert(await receipt.evaluate(a=>a===document.activeElement))
   await p.evaluate(()=>readState())
   assert(await receipt.evaluate(a=>a===document.activeElement))
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   assert(await receipt.evaluate(a=>{
    const box=a.closest('details').getBoundingClientRect(),r=a.getBoundingClientRect()
    return r.top>=box.top-1&&r.bottom<=box.bottom+1
   }))
   work[1].proofs.push(...Array.from({length:30},(_,i)=>'scroll-'+i))
   await p.evaluate(()=>readState())
   await p.evaluate(()=>window.scrollTo(0,document.body.scrollHeight))
   assert(await receipt.evaluate(n=>n.getBoundingClientRect().bottom<0))
   const before=await p.evaluate(()=>scrollY)
   events[2].evidence.passed.receipt+='.'
   await p.evaluate(()=>readState())
   assert(await receipt.evaluate(a=>a===document.activeElement))
   assert.equal(await p.evaluate(()=>scrollY),before)
   const openProof=p.locator('#current-cases details[data-key=proof-receipt]')
   await p.locator('#current-cases summary').first().focus()
   await p.evaluate(()=>document.activeElement.blur())
   const offset=await openProof.evaluate(n=>n.scrollTop= Math.min(75,n.scrollHeight-n.clientHeight))
   assert(offset>0)
   await p.evaluate(()=>readState())
   assert.equal(await openProof.evaluate(n=>n.scrollTop),offset)
   events.push({id:90,work_id:42,actor:'Test Runner',action:'passed',stage:'review',at:age(0)})
   await p.evaluate(()=>readState())
   await openProof.getByText('receipt · No recorded pass').waitFor()
   assert.equal(await openProof.getByText('Mail delivered').count(),0)
   events.pop()
   work[0].candidate='def'
   await p.evaluate(()=>readState())
   await p.getByText('#42 · No individual result · live · def').waitFor()
   await p.getByText('#42 · No individual result · candidate · def').waitFor()
   assert.equal(await openProof.getByText('Mail delivered').count(),0)
   await openProof.getByText('receipt · No recorded pass').waitFor()
   work[1].proofs.splice(2)
   work[0].candidate='abc'
   await view('Validation history')
   await p.click('#checks-42 summary')
   await p.getByText('Required observations · receipt').waitFor()
   events[2].interactive_qa={qa_verdict:'pass',qa_reason:'Receipt menu opens',qa_files:['interactive-1.png','interactive-run.webm','interactive-run.webm','run.webm']}
   await p.evaluate(()=>readState())
   const browserQA=p.locator('#checks-42')
   await browserQA.getByText('Browser QA · Passed').waitFor()
   assert.deepEqual(await browserQA.locator('a[href^="/api/qa/"]').evaluateAll(ns=>ns.map(a=>a.getAttribute('href'))),['/api/qa/3/interactive-1.png','/api/qa/3/interactive-run.webm'])
   await browserQA.getByText('Watch recording ↗').waitFor()
   delete events[2].interactive_qa
   await p.evaluate(()=>readState())
   await p.getByRole('button',{name:'3h',exact:true}).click()
   await p.getByText('#43 · Export').waitFor()
   assert.equal(await p.locator('#checks-42 .entry').count(),1)
   events.push({id:4,work_id:43,actor:'Builder',action:'passed',stage:'queued',at:age(1)})
   work[1].stage='queued'
   await p.evaluate(()=>readState())
   assert.equal(await p.getByText('#43 · Export').count(),0)
   work[0].stage='merged'
   work[0].candidate='def'
   events.push({id:7,work_id:43,actor:'Test Runner',action:'retry',stage:'queued',at:age(1)})
   await p.evaluate(()=>readState())
   await view("Current checks")
   await p.getByText("#42 · Awaiting deployment").waitFor()
   await p.getByText('Last completed verdict · failed').waitFor()
   await p.getByText('Latest test event · Interrupted').waitFor()
   events.splice(0,events.length,{id:4,work_id:43,actor:'Test Runner',action:'retry',stage:'queued',at:age(1)})
   work[1].stage='queued'
   await p.evaluate(()=>readState())
   await p.getByText('No automated verdict recorded').waitFor()
   await view('Validation history')
   await p.click('#checks-43 summary')
   await p.locator('#checks-43').getByText('Interrupted').waitFor()
   assert.equal(await p.locator('.stats article b').first().textContent(),'0')
   events[0]={id:5,work_id:43,actor:'Validator',action:'recovered',stage:'validation',at:age(1)}
   work[1].stage='validation'
   await p.evaluate(()=>readState())
   await p.locator('#checks-43').getByText('Interrupted · Reassigned').waitFor()
   await p.getByText('1 interrupted separately').waitFor()
   for(const [stage,kind] of [['rework','Candidate validation'],['released','Live validation']]){
    events[0]={id:6,work_id:43,actor:'Validator',action:'failed',stage,at:age(1)}
    work[1].stage=stage
    await p.evaluate(()=>readState())
    const result=p.locator('#checks-43 .entry')
    await result.getByText(kind,{exact:true}).waitFor()
    await result.getByText('Failed',{exact:true}).waitFor()
   }
   Object.assign(work[1],{owner:'Validator',stage:'validation',expires:age(1)})
   await p.evaluate(()=>readState())
   await p.getByText(/QA checks assignment expired.*Awaiting recovery/).waitFor()
   await view('Test cases')
   for(const id of ['report','period']){
    await go('/product/quality#'+id)
    await p.locator('#'+id).waitFor()
    assert(await p.locator('#catalog').isHidden())
    await view('Test cases')
   }
   await go('/product/quality#checks-43')
   await p.locator('#checks-43[open]').waitFor()
   assert(await p.locator('#catalog').isHidden())
   await view('Test cases')
   for(const [snapshot,message] of [[{Cases:null},'No imported cases.'],[{TakenAt:age(2),Cases:[]},'No cases recorded'],[null,'Imported cases unavailable']]){
    await view('Test cases')
    await p.route('**/api/case-archive',r=>r.fulfill(snapshot?{json:snapshot}:{status:503}))
    await p.reload()
    await p.getByText(message).waitFor()
    // Declared flow tests come from the current map, so they stay visible with
    // no snapshot, with an empty one and when the archive endpoint fails.
    await p.getByText('Declared tests (plan)').waitFor()
    await p.getByText('e2e/receipt.spec.ts').waitFor()
    assert(await p.getByLabel('Group by').isHidden())
    assert(await p.getByText('Group by',{exact:true}).isHidden())
    await view('Current checks')
    await p.locator('#current-cases summary').first().waitFor()
    await p.getByText('1–3 of 3').waitFor()
    await p.getByLabel('Search tests and checks').fill('nothing-matches-this')
    await p.getByText('No matching current checks.').waitFor()
    await p.getByLabel('Search tests and checks').fill('receipt')
    await p.locator('details[data-key=proof-receipt] summary').waitFor()
   }
   await p.click('#product-tabs a[href="/releases"]')
   await p.locator('#report .stats').waitFor()
   offline=true
   await p.getByRole('link',{name:'Mainworks guide'}).click()
   await p.getByText('Why a software factory?').waitFor()
   await p.getByRole('heading',{name:'Claude Code is a robotic arm. Mainworks is the factory.'}).waitFor()
   assert.equal(await p.getByText(/^The engineer sets the goals\./).count(),2)
   assert.equal(await p.locator('.eras footer').count(),3)
   await p.getByText('Shared Ledger',{exact:true}).waitFor()
   const eras=p.locator('.eras article')
   assert.equal(await eras.count(),3)
   for(const i of [0,1])assert.match(await eras.nth(i).locator('dd').last().innerText(),/Project manager\s+Human/)
   assert.match(await eras.last().locator('dd').nth(2).innerText(),/QA agent\s+AI agent/)
   assert.equal(await eras.last().locator('dd .auto').count(),1)
   await p.getByRole('heading',{name:/The factory is a state machine/}).waitFor()
   await p.getByText('Rework after failed QA').waitFor()
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   await p.getByRole('link',{name:'Design decisions'}).click()
   await p.getByText(/Work links unavailable/).waitFor()
   offline=false
   work[0].stage='review'
   await p.evaluate(()=>refreshLinks())
   await p.getByText('20 matches of 20').waitFor()
   await p.click('#f1 summary')
   await p.getByText('#42 · review').waitFor()
   await p.fill('input[type=search]','#42 · live')
   await p.getByText('0 matches of 20').waitFor()
   work[0].stage='live'
   await p.evaluate(()=>refreshLinks())
   await p.getByText('1 match of 20').waitFor()
   await p.getByText('#42 · live').waitFor()
   await p.click('#f1 a[href="/?work=42#detail"]')
   await p.locator('#detail h2').getByText('Send receipt').waitFor()
   await go('/overview')
   await p.click('#report a[href="/releases"]')
   await p.locator('#product-tabs a[aria-current="page"]').getByText('Releases').waitFor()
   await go('/map#f4')
   await p.locator('#f4 details[open]').waitFor()
   await p.click('a[href="/architecture"]')
   await p.locator('#inspect').waitFor()
   assert.equal(await p.locator('.help-link').getAttribute('aria-current'),null)
   assert.deepEqual(errors,[])
   await p.close()
   console.log('Product tabs, dependency links, validation history and guide passed at',width)
  }
  // Regression: a project map without a featureMap array (nil slice marshals
  // as null or the key is absent) must not break the imported case list.
  {
   const p=await browser.newPage({viewport:{width:390,height:860}})
   p.setDefaultTimeout(5000)
   const age=h=>new Date(Date.now()-h*3600000).toISOString()
   await p.route('**/api/state*',r=>r.fulfill({json:{work:[],events:[]}}))
   await p.route('**/api/work-archive',r=>r.fulfill({json:{TakenAt:age(72),Work:[]}}))
   await p.route('**/api/case-archive',r=>r.fulfill({json:{TakenAt:age(2),Window:20,Cases:[
    {Title:'Read mail',ID:'read',Category:'ui',Target:'',Runs:0},
    {Title:'Open mail',ID:'download-mail',Category:'ui',Target:'uat',Runs:1,Result:'fail',SHA:'abc',At:age(50),PassRate:0}
   ]}}))
   await p.route('**/product/quality',async r=>{
    const res=await r.fetch()
    let body=await res.text()
    const m=body.match(/<script type="application\/json" id="project-map">[\s\S]*?<\/script>/)
    if(m){
     const cfg=JSON.parse(m[0].replace(/^<script[^>]*>/,'').replace(/<\/script>$/,''))
     delete cfg.FeatureMap
     body=body.slice(0,m.index)+'<script type="application/json" id="project-map">'+JSON.stringify(cfg)+'</script>'+body.slice(m.index+m[0].length)
    }
    r.fulfill({response:res,body})
   })
   const pageErrors=[]
   p.on('pageerror',e=>pageErrors.push(String(e)))
   await p.goto(new URL('/product/quality',process.env.MW_URL).href)
   // The flat list keeps working: no crash, no wrong “unavailable” message.
   await p.getByRole('table',{name:'Imported test cases'}).waitFor()
   await p.getByText('Open mail').waitFor()
   assert.equal(await p.getByText('Imported cases unavailable').count(),0)
   assert(await p.getByLabel('Group by').isHidden())
   assert(await p.getByText('Group by',{exact:true}).isHidden())
   assert.deepEqual(pageErrors,[])
   await p.close()
   console.log('Flat list survives a project map without featureMap')
  }
  // The visible Group by label must stay intact at phone widths where it
  // shares a row with the Case type select: the select stays inside the label
  // box and its arrow is hit-testable (regression at 385–500px, worst at 390).
  {
   const p=await browser.newPage({viewport:{width:390,height:860}})
   p.setDefaultTimeout(5000)
   const age=h=>new Date(Date.now()-h*3600000).toISOString()
   await p.route('**/api/state*',r=>r.fulfill({json:{work:[],events:[]}}))
   await p.route('**/api/work-archive',r=>r.fulfill({json:{TakenAt:age(72),Work:[]}}))
   await p.route('**/api/case-archive',r=>r.fulfill({json:{TakenAt:age(2),Window:20,Cases:[
    {Title:'Read mail',ID:'read',Category:'ui',Target:'',Runs:0}
   ]}}))
   await p.goto(new URL('/product/quality',process.env.MW_URL).href)
   const label=p.getByText('Group by',{exact:true})
   await label.waitFor()
   const geometry=await p.evaluate(()=>{
    const wrap=document.querySelector('#group-by-wrap')
    const span=[...wrap.querySelectorAll('span')].find(s=>s.textContent==='Group by')
    const select=document.querySelector('#group-by')
    const w=wrap.getBoundingClientRect(),s=select.getBoundingClientRect(),t=span.getBoundingClientRect()
    return {h:t.height,inside:s.left>=w.left&&s.right<=w.right+1,overflow:document.documentElement.scrollWidth-innerWidth}
   })
   assert(geometry.h<40,'Group by label text wrapped to '+geometry.h+'px at 390px')
   assert(geometry.inside,'Group by select escapes its label box at 390px')
   assert.equal(geometry.overflow,0,'document overflows by '+geometry.overflow+'px at 390px')
   // The select can sit below the fold at 390px; hit-testing an offscreen
   // element returns null, so bring it into view first.
   await p.locator('#group-by').scrollIntoViewIfNeeded()
   // The arrow zone must hit-test to the select, not a sibling stacked above.
   const hit=await p.evaluate(()=>{
    const s=document.querySelector('#group-by')
    const r=s.getBoundingClientRect()
    const el=document.elementFromPoint(r.right-6,r.top+r.height/2)
    return el===s||s.contains(el)?'select':(el&&el.id||el&&el.tagName)
   })
   assert.equal(hit,'select','arrow zone hit-test returned '+hit+' at 390px')
   await p.getByLabel('Group by').selectOption({label:'By user flow'})
   await p.getByText('1 unique cases · 1 rows across groups').waitFor()
   await p.evaluate(()=>document.querySelector('[data-theme=light]')||document.documentElement.setAttribute('data-theme','light'))
   // The label text must stay readable in the light theme (WCAG 1.4.3).
   const contrast=await p.evaluate(()=>{
    const span=[...document.querySelectorAll('#group-by-wrap span')].find(s=>s.textContent==='Group by')
    const bg=getComputedStyle(span.closest('label')).backgroundColor
    const cs=getComputedStyle(span).color
    const parse=c=>c.match(/\d+/g).map(Number)
    const [r1,g1,b1]=parse(cs),[r2,g2,b2]=parse(bg)
    const lin=v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4}
    const L=(r,g,b)=>0.2126*lin(r)+0.7152*lin(g)+0.0722*lin(b)
    const l1=L(r1,g1,b1),l2=L(r2,g2,b2)
    return {ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05),bg,cs}
   })
   assert(contrast.ratio>=4.5,'Group by label contrast '+contrast.ratio.toFixed(2)+':1 ('+contrast.cs+' on '+contrast.bg+')')
   await p.close()
   console.log('Group by label geometry, hit-testing and light-theme contrast passed at 390px')
  }
  // Mobile and desktop grouped-mode coverage on a narrow fixture: shared case,
  // unmapped cases and plan visibility at 390 and 768.
  {
   for(const width of [390,768]){
    const p=await browser.newPage({viewport:{width,height:860}})
    p.setDefaultTimeout(5000)
    const age=h=>new Date(Date.now()-h*3600000).toISOString()
    await p.route('**/api/state*',r=>r.fulfill({json:{work:[],events:[]}}))
    await p.route('**/api/work-archive',r=>r.fulfill({json:{TakenAt:age(72),Work:[]}}))
    await p.route('**/api/case-archive',r=>r.fulfill({json:{TakenAt:age(2),Window:20,Cases:[
     {Title:'Read mail',ID:'read',Category:'ui',Target:'',Runs:0},
     {Title:'Download mail',ID:'download-mail',Category:'ui',Target:'',Runs:3,Result:'fail'},
     {Title:'Unrelated',ID:'other',Category:'cli',Target:'',Runs:1,Result:'pass'}
    ]}}))
    await p.goto(new URL('/product/quality',process.env.MW_URL).href)
    const group=p.getByLabel('Group by')
    await group.selectOption({label:'By user flow'})
    // The shared case appears under both journeys; unmapped keeps the rest.
    await p.getByText('3 unique cases · 4 rows across groups').waitFor()
    const sections=p.locator('#archive .case-group')
    assert.equal(await sections.filter({hasText:'Download mail'}).count(),2)
    await sections.filter({hasText:'Unmapped'}).getByText('Unrelated').waitFor()
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await p.close()
    console.log('Grouped modes passed at',width)
   }
  }
  // Mixed archive: a sibling flow declares tests but names no imported case.
  // Its plan stays visible in BOTH grouped modes beside imported cases,
  // exactly once, and joins never infer it from the similar title.
  {
   const width=390
   const p=await browser.newPage({viewport:{width,height:860}})
   p.setDefaultTimeout(5000)
   const age=h=>new Date(Date.now()-h*3600000).toISOString()
   await p.route('**/api/state*',r=>r.fulfill({json:{work:[],events:[]}}))
   await p.route('**/api/work-archive',r=>r.fulfill({json:{TakenAt:age(72),Work:[]}}))
   await p.route('**/api/case-archive',r=>r.fulfill({json:{TakenAt:age(2),Window:20,Cases:[
    {Title:'Read mail',ID:'read',Category:'ui',Target:'',Runs:0},
    {Title:'Download mail',ID:'download-mail',Category:'ui',Target:'',Runs:3,Result:'fail'},
    {Title:'Unrelated',ID:'other',Category:'cli',Target:'',Runs:1,Result:'pass'}
   ]}}))
   await p.route('**/product/quality',async r=>{
    const res=await r.fetch()
    let body=await res.text()
    const m=body.match(/<script type="application\/json" id="project-map">[\s\S]*?<\/script>/)
    if(m){
     const cfg=JSON.parse(m[0].replace(/^<script[^>]*>/,'').replace(/<\/script>$/,''))
     const inbox=cfg.FeatureMap.find(f=>f.Name==='Inbox')
     inbox.CaseIDs=['read']
     inbox.Flows=[
      {Name:'Send a receipt',CaseIDs:['download-mail'],
       Tests:[{Level:'e2e',Path:'e2e/receipt.spec.ts',Scenario:'A receipt appears after confirming'}]},
      {Name:'View invoices',
       Tests:[{Level:'unit',Path:'e2e/list.spec.ts',Scenario:'List invoice totals'}]}
     ]
     body=body.slice(0,m.index)+'<script type="application/json" id="project-map">'+JSON.stringify(cfg)+'</script>'+body.slice(m.index+m[0].length)
    }
    r.fulfill({response:res,body})
   })
   await p.goto(new URL('/product/quality',process.env.MW_URL).href)
   const group=p.getByLabel('Group by')
   const sections=p.locator('#archive .case-group')
   for(const mode of ['By user flow','By feature']){
    await group.selectOption({label:mode})
    await p.getByText('3 unique cases · 3 rows across groups').waitFor()
    // The plan-only journey renders exactly once per grouped view.
    assert.equal(await p.getByText('List invoice totals').count(),1)
    assert.equal(await sections.filter({hasText:'View invoices'}).count(),1)
    await sections.filter({hasText:'Unmapped'}).getByText('Unrelated').waitFor()
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   }
   await p.close()
   console.log('Mixed archive with a plan-only sibling flow passed at',width)
  }
 }finally{await browser.close()}
})()
