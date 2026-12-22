// MW_URL points to a running V3 pilot. Fixtures replace only this page's API calls.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
;(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM})
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const work = ['ready','building','queued','queued','verifying','review','validation','approved','merged','released','rework','live','live','archived','held']
      .map(stage => ({stage, updated_at:'2026-12-14T10:00:00Z'}))
    let release
    const delay = new Promise(resolve => { release=resolve })
    await page.route('**/api/fleet', async route => {
      await delay
      await route.fulfill({json:[{Host:'test',Offline:true}]})
    })
    await page.route('**/api/state?overview', route => route.fulfill({json:{work,paused:true}}))
    await page.goto(new URL('/factory', process.env.MW_URL).href,{waitUntil:'domcontentloaded'})
    await page.locator('.station').first().waitFor()
    assert.deepEqual(await page.locator('.station text').allTextContents(),['1','1','3','1','1','1','1','1'])
    assert.equal(await page.locator('#live').textContent(),'2')
    assert.match(await page.locator('#rework').textContent(),/Rework 1/)
    assert.match(await page.locator('#job').textContent(),/Assignments paused.*12 unfinished.*1 held.*Oldest waiting test updated/)
    assert.equal(await page.locator('#flow .station').nth(2).locator('svg').getAttribute('aria-label'),'Testing, 3 of 12 unfinished · 0 running · 3 waiting')
    assert.match(await page.locator('#queue-why').textContent(),/2 paused until assignments resume/)
    // Each nonempty dial splits its count: active assignments run, expired or unowned items wait.
    const future=new Date(Date.now()+600000).toISOString(),expiredLease=new Date(Date.now()-600000).toISOString()
    await page.route('**/api/state?overview',route=>route.fulfill({json:{work:[
     {stage:'ready'},{stage:'queued'},
     {stage:'building',owner:'Builder',expires:future},
     {stage:'building',owner:'Builder'},
     {stage:'verifying',owner:'Test Runner',expires:future},
     {stage:'review',owner:'Code Reviewer',expires:expiredLease},
     {stage:'review',owner:'Code Reviewer'},
     {stage:'validation'},
     {stage:'approved',owner:'Merge writer',expires:future},
     {stage:'merged',owner:'Deployer',expires:future},
     {stage:'released',owner:'Validator',expires:future}]}}))
    await page.evaluate(()=>refresh())
    assert.deepEqual(await page.locator('.station .split').allTextContents(),
     ['1 waiting','1 running · 1 waiting','1 running · 1 waiting','2 waiting','1 waiting','1 running','1 running','1 running'])
    assert.equal(await page.locator('#flow .station').nth(0).locator('svg').getAttribute('aria-label'),'Ready, 1 of 11 unfinished · 1 waiting')
    assert.equal(await page.locator('#flow .station').nth(1).locator('svg').getAttribute('aria-label'),'Building, 2 of 11 unfinished · 1 running · 1 waiting')
    assert.equal(await page.locator('#flow .station').nth(2).locator('svg').getAttribute('aria-label'),'Testing, 2 of 11 unfinished · 1 running · 1 waiting')
    assert.equal(await page.locator('#flow .station').nth(3).locator('svg').getAttribute('aria-label'),'Review, 2 of 11 unfinished · 0 running · 2 waiting')
    assert.equal(await page.locator('#flow .station').nth(5).locator('svg').getAttribute('aria-label'),'Approved, 1 of 11 unfinished · 1 running · 0 waiting')
    assert.equal(await page.locator('#flow .station').nth(6).locator('svg').getAttribute('aria-label'),'Merged, 1 of 11 unfinished · 1 running · 0 waiting')
    assert.equal(await page.locator('#flow .station').nth(7).locator('svg').getAttribute('aria-label'),'Released, 1 of 11 unfinished · 1 running · 0 waiting')
    // Blocked and parked items are held, never runnable waits. The summary counts
    // holds across every unfinished stage, rework included.
    await page.route('**/api/state?overview',route=>route.fulfill({json:{work:[
     {id:1,stage:'queued',updated_at:'2026-12-14T10:00:00Z'},
     {id:2,stage:'queued',attention:'Preview unavailable',updated_at:'2026-12-01T10:00:00Z'},
     {id:3,stage:'queued',failures:3,updated_at:'2026-12-02T10:00:00Z'},
     {id:4,stage:'validation',attention:'Interactive QA was blocked'},
     {id:5,stage:'validation',retries:3},
     {id:6,stage:'validation',owner:'Validator',expires:future},
     {id:7,stage:'rework',failures:3}],
     queue:[{work_id:1,reason:'next'},{work_id:2,reason:'attention'},{work_id:3,reason:'parked'}]}}))
    await page.evaluate(()=>refresh())
    assert.deepEqual(await page.locator('.station .split').allTextContents(),['1 waiting · 1 blocked · 1 parked','1 running · 1 blocked · 1 parked'])
    assert.equal(await page.locator('#flow .station').nth(2).locator('svg').getAttribute('aria-label'),'Testing, 3 of 7 unfinished · 0 running · 1 waiting · 1 blocked · 1 parked')
    assert.equal(await page.locator('#flow .station').nth(4).locator('svg').getAttribute('aria-label'),'Validation, 3 of 7 unfinished · 1 running · 0 waiting · 1 blocked · 1 parked')
    const summary=await page.locator('#job').textContent()
    const runnable=await page.evaluate(()=>new Date('2026-12-14T10:00:00Z').toLocaleString())
    assert.match(summary,/7 unfinished · 2 blocked for human attention · 3 auto-parked/)
    assert(summary.endsWith('Oldest waiting test updated '+runnable),'the oldest update describes runnable queued work only')
    assert.doesNotMatch(summary,/Invalid Date|[3-7] waiting/)
    assert.equal(await page.locator('#rework').textContent(),'↶ Rework 1 · Builder · 1 parked')
    const holds=await page.locator('#queue-why').textContent()
    assert.match(holds,/Open a blocked item.*retry parked items.*Before testing: 1 ready to start/)
    assert.doesNotMatch(holds,/waiting/)
    // A parked rework item alone still counts in the summary and on its button.
    await page.route('**/api/state?overview',route=>route.fulfill({json:{work:[{id:7,stage:'rework',retries:3}],queue:[]}}))
    await page.evaluate(()=>refresh())
    assert.match(await page.locator('#job').textContent(),/^1 unfinished · 1 auto-parked$/)
    assert.match(await page.locator('#queue-why').textContent(),/retry parked items/)
    assert.equal(await page.locator('#rework').textContent(),'↶ Rework 1 · Builder · 1 parked')
    // In a paused project an attention hold still reads as blocked, never as paused.
    await page.route('**/api/state?overview',route=>route.fulfill({json:{paused:true,work:[{id:9,stage:'queued',attention:'Preview unavailable'}],queue:[{work_id:9,reason:'paused'}]}}))
    await page.evaluate(()=>refresh())
    assert.match(await page.locator('#queue-why').textContent(),/Open a blocked item/)
    assert.doesNotMatch(await page.locator('#queue-why').textContent(),/paused until/)
    assert.deepEqual(await page.locator('.station .split').allTextContents(),['1 blocked'])
    // The split stays inside the viewport at a phone width.
    await page.setViewportSize({width:390,height:850})
    await page.evaluate(()=>refresh())
    await page.locator('.station .split').first().waitFor()
    assert(await page.locator('#flow').evaluate(el=>el.scrollWidth<=el.clientWidth&&document.documentElement.scrollWidth<=390),'no horizontal overflow at 390px')
    await page.setViewportSize({width:1440,height:850})
    await page.click('#pause')
    await page.route('**/api/state?overview', route => route.fulfill({json:{work:[]}}))
    await page.click('#pause')
    await page.getByText('No unfinished work',{exact:true}).waitFor()
    assert.equal(await page.locator('#live').textContent(),'0')
    assert(await page.locator('#queue-why').isHidden())
    const live=await page.locator('[data-stage=live]').getAttribute('aria-label')
    const rework=await page.locator('#rework').textContent()
    assert(await page.locator('#telemetry').isHidden())
    const stages=await page.locator('.station').evaluateAll(ns=>ns.map(n=>[n.querySelector('.key').textContent,n.querySelector('.role').textContent]))
    await page.click('#machines-tab')
    // page.click does not wait for navigation, so first synchronize on the
    // selected tab before checking visibility; this is independent of the
    // delayed /api/fleet response.
    await page.locator('#machines-tab[aria-current=page]').waitFor()
    assert(await page.locator('#delivery').isHidden())
    release()
    await page.locator('#machines article').waitFor()
    // The selected view is right from the first paint: dispatch.js and the
    // fleet sample are held back independently with promises, so the tab can
    // be checked while the document is loading and before data arrives.
    const fleetJson=[{Host:'test',Offline:true}]
    for(const width of [1440,390]){
     await page.setViewportSize({width,height:850})
     await page.click('#delivery-tab')
     await page.locator('.station').first().waitFor()
     let runScript,runFleet
     const scriptGate=new Promise(resolve=>runScript=resolve),fleetGate=new Promise(resolve=>runFleet=resolve)
     const slowScript=async route=>{await scriptGate;await route.fallback()}
     const slowFleet=async route=>{await fleetGate;await route.fulfill({json:fleetJson})}
     await page.route('**/dispatch.js',slowScript)
     await page.route('**/api/fleet',slowFleet)
     await page.click('#machines-tab',{noWaitAfter:true})
     await page.locator('html[data-view=machines]').waitFor()
     assert(await page.locator('#delivery').isHidden(),'delivery hidden while scripts load at '+width)
     assert(await page.locator('#telemetry').isVisible(),'machines shown while scripts load at '+width)
     runScript()
     // The tab itself is marked current before the fleet sample answers.
     await page.locator('#machines-tab[aria-current=page]').waitFor()
     assert(await page.locator('#delivery').isHidden(),'delivery hidden while fleet waits at '+width)
     assert(await page.locator('#telemetry').isVisible())
     runFleet()
     await page.locator('#machines article').waitFor()
     // Back and forward keep the selection across normal loads.
     await page.goBack()
     await page.locator('.station').first().waitFor()
     assert(await page.locator('#delivery').isVisible())
     await page.goForward()
     await page.locator('#machines-tab[aria-current=page]').waitFor()
     assert(await page.locator('#delivery').isHidden())
     await page.unroute('**/dispatch.js',slowScript)
     await page.unroute('**/api/fleet',slowFleet)
    }
    // A direct deep link behaves the same with both loads held at once.
    await page.goto(new URL('/factory',process.env.MW_URL).href)
    await page.locator('.station').first().waitFor()
    {
     let runScript,runFleet
     const scriptGate=new Promise(resolve=>runScript=resolve),fleetGate=new Promise(resolve=>runFleet=resolve)
     const slowScript=async route=>{await scriptGate;await route.fallback()}
     const slowFleet=async route=>{await fleetGate;await route.fulfill({json:fleetJson})}
     await page.route('**/dispatch.js',slowScript)
     await page.route('**/api/fleet',slowFleet)
     await page.goto(new URL('/factory?tab=machines',process.env.MW_URL).href,{waitUntil:'commit'})
     await page.locator('html[data-view=machines]').waitFor()
     assert(await page.locator('#delivery').isHidden(),'deep link never shows Delivery while loading')
     assert(await page.locator('#telemetry').isVisible())
     runScript()
     await page.locator('#machines-tab[aria-current=page]').waitFor()
     assert(await page.locator('#delivery').isHidden(),'deep link never shows Delivery while fleet waits')
     runFleet()
     await page.locator('#machines article').waitFor()
     await page.unroute('**/dispatch.js',slowScript)
     await page.unroute('**/api/fleet',slowFleet)
    }
    for(const width of [1440,1081,820,390,320]){
     await page.setViewportSize({width,height:860})
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }
    await page.click('#delivery-tab')
    await page.locator('.station').first().waitFor()
    for (const width of [1440,1081,820,390,320]) {
      await page.setViewportSize({width,height:860})
      const directions=await page.locator('.station').evaluateAll(nodes=>nodes.slice(0,-1).map(el=>{
        const arrow=getComputedStyle(el,'::after')
        if(arrow.display==='none'||arrow.content==='none')return 'missing'
        const m=new DOMMatrix(arrow.transform==='none'?'':arrow.transform)
        return m.b===1?'down':m.a===-1?'left':'right'
      }))
      assert.deepEqual(directions,width>1080?Array(7).fill('right'):['right','right','down','left','left','down','right'])
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
        !document.querySelector('#delivery').hidden && document.querySelector('#telemetry').hidden))
    }
    await page.route('**/api/state?overview', route => route.fulfill({json:{work:[{stage:'live'},{stage:'archived'}]}}))
    await page.evaluate(()=>refresh())
    assert.equal(await page.locator('#flow .idle').count(),8)
    assert.equal(await page.locator('#live').textContent(),'1')
    await page.route('**/api/state?overview', route => route.fulfill({json:{work:[{id:5,stage:'verifying'},{id:6,stage:'queued'},{id:7,stage:'queued',needs:[4]},{id:8,stage:'queued'},{id:9,stage:'queued'}],queue:[{work_id:6,reason:'lane',test_lanes:2,lanes_busy:1,blocker:5,blocker_stage:'verifying'},{work_id:7,reason:'dependency',needs:[4]},{work_id:8,reason:'order'},{work_id:9,reason:'slot'}]}}))
    await page.evaluate(()=>refresh())
    const why=page.locator('#queue-why')
    await why.locator('a').waitFor()
    assert.match(await why.textContent(),/1 of 2 test lanes in use.*#5 · Testing.*1 waiting for prerequisites.*1 waiting their turn.*1 waiting for a free test slot/)
    assert.equal(new URL(await why.locator('a').getAttribute('href'),process.env.MW_URL).searchParams.get('work'),'5')
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await page.route('**/api/state?overview', route => route.fulfill({json:{work:[{id:6,stage:'queued'}]}}))
    await page.evaluate(()=>refresh())
    assert.match(await why.textContent(),/1 with no recorded reason/)
    await page.route('**/api/state?overview', route => route.fulfill({status:503}))
    await page.evaluate(()=>refresh())
    assert.equal(await page.locator('.station').count(),0)
    assert.equal(await page.locator('#live').textContent(),'—')
    assert.match(await page.locator('#job').textContent(),/unavailable/)
    assert(await page.locator('#queue-why').isHidden())
    await page.goto(new URL('/architecture',process.env.MW_URL).href)
    const rows=page.locator('.flow button.step')
    assert.deepEqual(await rows.evaluateAll(ns=>ns.slice(4,12).map(n=>[n.firstChild.textContent,n.querySelector('em').textContent])),stages)
    assert.deepEqual(await page.locator('.flow .timing').allTextContents(),['Before merge','After deployment'])
    await rows.nth(9).click()
    assert.equal(await page.locator('.flow [aria-pressed=true]').count(),1)
    assert.equal(await rows.nth(9).getAttribute('aria-pressed'),'true')
    const outcomes=await rows.evaluateAll(ns=>ns.slice(12).map(n=>[n.firstChild.textContent,n.querySelector('em').textContent]))
    assert.deepEqual(outcomes,[['Live','Live check passed'],['Rework','Builder']])
    assert.equal(live,'Live 0 · '+outcomes[0][1])
    assert.equal(rework,'↶ Rework 0 · '+outcomes[1][1])
    for(const button of await rows.all()){
     await button.click()
     await page.locator('#inspect p').waitFor()
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }
    const Work=Array.from({length:45},(_,i)=>({Key:'GY-'+(i+1),Title:'Find <item> '+i,Goal:i<4?'Search':'',Stage:i<2?'ready':'done'}))
    let data={Work,TakenAt:'2026-12-13T22:19:36Z'},calls=0
    await page.route('**/api/work-archive',r=>r.fulfill(data?{json:data}:{status:503}))
    await page.route('**/api/state*',r=>r.fulfill({json:{work:[{id:1,title:'Current search GY-1',goal:'Search',stage:'live',updated_at:new Date().toISOString()}],events:[{id:3,work_id:1,stage:'live',action:'passed',at:new Date().toISOString()}]}}))
    page.on('request',r=>{if(r.url().endsWith('/api/work-archive'))calls++})
    for(const width of [320,1440]){
     await page.setViewportSize({width,height:850})
     await page.goto(new URL('/factory?tab=history',process.env.MW_URL).href)
     await page.getByText('1–40 of 45').waitFor()
     assert.equal(await page.locator('.subtabs a').count(),5)
     await page.getByLabel('Rows per page').selectOption('20')
     await page.focus('#next')
     await page.keyboard.press('Enter')
     await page.getByText('21–40 of 45').waitFor()
     await page.keyboard.press('Enter')
     await page.getByText('41–45 of 45').waitFor()
     await page.getByLabel('Rows per page').selectOption('40')
     await page.getByText('1–40 of 45').waitFor()
     await page.focus('#next')
     await page.keyboard.press('Enter')
     await page.getByText('41–45 of 45').waitFor()
     await page.keyboard.press('Tab')
     assert(await page.locator('#tickets button').first().evaluate(n=>n===document.activeElement))
     await page.keyboard.press('Shift+Tab')
     await page.keyboard.press('Enter')
     await page.getByText('1–40 of 45').waitFor()
     await page.keyboard.press('Enter')
     await page.evaluate(()=>{window.saved=archive.splice(-5);inspectWork()})
     await page.getByText('1–40 of 40').waitFor()
     await page.evaluate(()=>{archive.push(...window.saved);inspectWork()})
     await page.getByText('1–40 of 45').waitFor()
     await page.click('#next')
     const workTable=page.getByRole('table',{name:'Work items'})
     assert.equal(await workTable.getByRole('columnheader').count(),4)
     const item=workTable.getByRole('row').filter({hasText:'GY-42'})
     assert.equal(await item.getByRole('cell').count(),4)
     await item.getByRole('button').press('Enter')
     await page.goBack()
     await page.getByText('41–45 of 45').waitFor()
     await page.locator('.ticket[data-id="GY-42"]').waitFor()
     await page.click('#clear')
     await page.getByText('1–40 of 46').waitFor()
     assert.equal(await page.locator('.ticket').first().getAttribute('data-id'),'1')
     const today=await page.evaluate(()=>new Date().toLocaleDateString())
     assert((await page.locator('.ticket').first().innerText()).includes(today))
     await page.fill('#query','GY-1')
     assert.deepEqual(await page.locator('.ticket').evaluateAll(nodes=>nodes.slice(0,2).map(node=>node.dataset.id)),['1','GY-1'])
     await page.fill('#query','')
     await page.selectOption('#goal-filter',{label:'Search'})
     assert.equal(await page.locator('.ticket').count(),5)
     await page.selectOption('#source-filter','old:ready')
     assert.equal(await page.locator('.ticket').count(),2)
     await page.fill('#query','gy-1')
     assert.equal(await page.locator('.ticket').count(),1)
     await page.click('.ticket')
     await page.reload()
     await page.getByRole('heading',{name:'Find <item> 0'}).waitFor()
     await page.waitForFunction(()=>document.getElementById('live').textContent==='1')
     assert.equal(await page.locator('#live').textContent(),'1')
     const before=calls
     await page.evaluate(()=>refresh())
     assert.equal(calls,before)
     assert(await page.locator('#delivery').isVisible())
     assert(await page.locator('#telemetry').isHidden())
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
     await page.click('#delivery-tab')
     await page.click('[data-stage="live"]')
     await page.locator('.ticket[data-id="1"]').waitFor()
     assert.equal(await page.locator('.ticket').count(),1)
     await page.click('#clear')
     await page.getByText('1–40 of 46').waitFor()
     await page.click('#play')
     assert.equal(await page.locator('.ticket').count(),1)
     assert(await page.locator('#find-work').isHidden())
    }
    for(const width of [320,1440]){
     await page.setViewportSize({width,height:850})
     for(const [snapshot,message] of [[{Work:null},'No archived work available.'],[null,'Older work unavailable']]){
      data=snapshot
      await page.goto(new URL('/factory?tab=history',process.env.MW_URL).href)
      await page.getByText(message).waitFor()
      await page.getByText('No matching work.').waitFor()
      assert.equal(await page.inputValue('#source-filter'),'archive')
      assert.equal(await page.locator('.ticket').count(),0)
      await page.click('#clear')
      await page.locator('.ticket[data-id="1"]').waitFor()
     }
    }
    data={Work,TakenAt:'2026-12-13T22:19:36Z'}
    const adopted={id:15,title:'Adopted work',stage:'held',legacy:{key:'GY-15',stage:'ready',revision:2},updated_at:new Date().toISOString()}
    await page.route('**/api/state',r=>r.fulfill({json:{work:[adopted],events:[]}}),{times:1})
    await page.goto(new URL('/factory?tab=history&work=15&stage=live&event=3',process.env.MW_URL).href)
    await page.getByText('1–40 of 45').waitFor()
    assert.equal(await page.locator('#delivery-tab').getAttribute('href'),new URL('/factory?work=15&stage=live&event=3#detail',process.env.MW_URL).href)
    await page.selectOption('#source-filter','current')
    await page.locator('.ticket[data-id="15"]').getByText('Held').waitFor()
    await page.fill('#query','GY-15')
    await page.locator('.ticket[data-id="15"]').getByText(/GY-15/).waitFor()
    assert.doesNotMatch(await page.locator('#tickets').innerText(),/object Object/)
    await page.selectOption('#source-filter','archive')
    await page.locator('.ticket[data-id="GY-15"]').getByText('Archived').waitFor()
    await page.click('#machines-tab')
    await page.click('#delivery-tab')
    assert.equal(new URL(page.url()).search,'?work=15&stage=live&event=3')
    await page.click('#work-tab')
    await page.fill('#query','GY-15')
    await page.reload()
    await page.click('#delivery-tab')
    assert.equal(new URL(page.url()).search,'?work=15&stage=live&event=3')
    await page.goto(new URL('/factory?stage=all&event=999999',process.env.MW_URL).href)
    await page.getByText(/Replay event unavailable/).waitFor()
    await page.fill('#query','GY-45')
    await page.locator('.ticket[data-id="GY-45"]').getByText(/Snapshot /).waitFor()
    const retired={...adopted,id:16,stage:'archived',legacy:{key:'GY-45',stage:'done'}}
    data.Work=[...Work.slice(1),Work[0]]
    adopted.legacy.key='GY-1'
    adopted.goal='Billing'
    const importedRoute=r=>r.fulfill({json:{work:[adopted,retired],events:[{id:9,work_id:16,action:'adopted',stage:'archived',at:retired.updated_at}]}})
    await page.route('**/api/state',importedRoute)
    await page.goto(new URL('/factory?tab=work',process.env.MW_URL).href)
    await page.getByText('1–40 of 47').waitFor()
    await page.fill('#query','gy-1')
    assert.deepEqual(await page.locator('.ticket').evaluateAll(ns=>ns.slice(0,2).map(n=>n.dataset.id)),['15','GY-1'])
    await page.fill('#query','')
    await page.selectOption('#goal-filter',{label:'Billing'})
    assert.equal(await page.locator('.ticket').getAttribute('data-id'),'15')
    await page.selectOption('#goal-filter','')
    await page.selectOption('#source-filter','current')
    assert.equal(await page.locator('.ticket').count(),1)
    await page.selectOption('#source-filter','held')
    await page.locator('.ticket[data-id="15"]').click()
    await page.getByText('#15 · Held').waitFor()
    await page.waitForFunction(()=>!pending.has('/api/state'))
    adopted.stage='ready'
    await page.evaluate(()=>refresh())
    await page.getByText('#15 · Ready').waitFor()
    assert.equal(await page.locator('.ticket').count(),0)
    await page.selectOption('#source-filter','old:done')
    await page.fill('#query','GY-45')
    assert.equal(await page.locator('.ticket').count(),2)
    await page.locator('.ticket[data-id="16"]').click()
    await page.getByText('#16 · GY-45 · Archived').waitFor()
    await page.locator('#detail h2').getByText('Adopted work').waitFor()
    assert.equal(new URL(page.url()).searchParams.get('work'),'16')
    await page.locator('.ticket[data-id="GY-45"]').click()
    await page.locator('#detail h2').getByText('Find <item> 44').waitFor()
    await page.goto(new URL('/factory?stage=all',process.env.MW_URL).href)
    await page.getByText('0 recorded events').waitFor()
    assert(await page.locator('#play').isDisabled())
    await page.unroute('**/api/state',importedRoute)
    const mixed=r=>r.fulfill({json:{work:[adopted,retired],events:[{id:10,work_id:15,action:'ready',stage:'ready',at:adopted.updated_at}]}})
    await page.route('**/api/state',mixed)
    for(const key of ['16','GY-45']){
     await page.goto(new URL('/factory?stage=all&source=archive&q=GY-45&goal=none',process.env.MW_URL).href)
     await page.locator('.ticket[data-id="'+key+'"]').click()
     await page.click('#play')
     assert.equal(new URL(page.url()).searchParams.has('work'),false)
     await page.locator('.ticket[data-id="15"]').waitFor()
     await page.click('#follow')
     await page.locator('.ticket[data-id="'+key+'"]').waitFor()
     assert.equal(await page.inputValue('#query'),'GY-45')
     assert.equal(await page.inputValue('#goal-filter'),'none')
     assert.equal(await page.inputValue('#source-filter'),'archive')
    }
    await page.unroute('**/api/state',mixed)
    data.Work=Work
    for(const delayed of ['state','work-archive']){
     let finish
     const delay=new Promise(resolve=>finish=resolve)
     const slow=async route=>{await delay;await route.fallback()}
     await page.route('**/api/'+delayed,slow)
     await page.goto(new URL('/factory?tab=work&work=GY-40',process.env.MW_URL).href)
     await page.locator(delayed==='state'?'.ticket[data-id="GY-40"]':'.ticket[data-id="1"]').waitFor()
     finish()
     await page.getByText('41–46 of 46').waitFor()
     await page.locator('.ticket[data-id="GY-40"][aria-current=true]').waitFor()
     await page.unroute('**/api/'+delayed,slow)
    }
    let finishArchive
    const waiting=new Promise(resolve=>finishArchive=resolve)
    await page.route('**/api/work-archive',async r=>{await waiting;await r.fulfill({json:data})})
    await page.goto(new URL('/factory?tab=work&goal=goal%3ASearch',process.env.MW_URL).href)
    await page.locator('.ticket[data-id="1"]').waitFor()
    await page.fill('#query','Find')
    assert.equal(new URL(page.url()).searchParams.get('goal'),'goal:Search')
    await page.click('#pause')
    assert(await page.evaluate(()=>!pending.has('/api/work-archive')))
    finishArchive()
    await page.getByText('Frozen',{exact:true}).waitFor()
    assert.equal(await page.locator('.ticket').count(),0)
    await page.click('#pause')
    await page.getByText('Work · 4',{exact:true}).waitFor()
    await page.route('**/api/state',r=>r.fulfill({status:503}))
    await page.goto(new URL('/factory?tab=history',process.env.MW_URL).href)
    await page.getByText(/Current work unavailable/).waitFor()
    await page.getByText('1–40 of 45').waitFor()
    await page.fill('#query','GY-45')
    await page.locator('.ticket').getByText(/Snapshot /).click()
    await page.getByText('GY-45 · Archived').waitFor()
    const qaWork={id:21,title:'Browser QA work',stage:'approved',candidate:'abc',updated_at:new Date().toISOString()}
    const qaEvent={id:77,work_id:21,actor:'Validator',action:'passed',stage:'validation',revision:'abc',at:new Date().toISOString(),
      qa_verdict:'pass',qa_reason:'Layout looks right',qa_files:['1.png','run.webm'],
      interactive_qa:{qa_verdict:'pass',qa_reason:'Menu opens',qa_files:['interactive-1.png','interactive-2.png','interactive-run.webm','interactive-run.webm','interactive-9.png','../run.webm',null,'interactive-12.png','interactive-61.png','interactive-09.png']}}
    const qaState=r=>r.fulfill({json:{work:[qaWork],events:[qaEvent]}})
    await page.route('**/api/state',qaState)
    await page.goto(new URL('/factory?work=21#detail',process.env.MW_URL).href)
    const verdictBox=page.locator('#detail .verdict').first()
    await verdictBox.getByText('Browser QA · Passed').waitFor()
    await verdictBox.getByText('QA agent · Passed').waitFor()
    assert.deepEqual(await verdictBox.locator('a').evaluateAll(ns=>ns.map(a=>a.getAttribute('href'))),
      ['/api/qa/77/1.png','/api/qa/77/run.webm','/api/qa/77/interactive-1.png','/api/qa/77/interactive-2.png','/api/qa/77/interactive-run.webm','/api/qa/77/interactive-9.png','/api/qa/77/interactive-12.png'])
    // Journeys beyond eight steps link every archived screenshot up to the 60-step ceiling.
    await verdictBox.getByText('Screenshot 12 \u2197').waitFor()
    assert.equal(await verdictBox.getByText('Watch recording ↗').count(),2)
    assert.equal(await page.locator('#detail li a[href="/api/qa/77/interactive-run.webm"]').count(),1)
    await page.unroute('**/api/state',qaState)
    // Activity shows the harness and model recorded for each Builder and Code Reviewer assignment.
    const agentWork={id:31,title:'Recorded agents',stage:'validation',updated_at:new Date().toISOString()}
    const agentEvents=[
     {id:80,work_id:31,actor:'Builder',action:'assigned',stage:'building',at:'2026-12-14T10:00:00Z',agent:{harness:'claude-code',model:'opus'}},
     {id:81,work_id:31,actor:'Builder',action:'retry',stage:'rework',at:'2026-12-14T10:05:00Z'},
     {id:82,work_id:31,actor:'Builder',action:'recovered',stage:'building',at:'2026-12-14T10:06:00Z'},
     {id:83,work_id:31,actor:'Code Reviewer',action:'assigned',stage:'review',at:'2026-12-14T10:10:00Z',agent:{harness:'codex',model:'gpt-5'}}]
    const agentState=r=>r.fulfill({json:{work:[agentWork],events:agentEvents}})
    await page.route('**/api/state',agentState)
    await page.goto(new URL('/factory?work=31#detail',process.env.MW_URL).href)
    await page.locator('#detail summary',{hasText:'Activity'}).click()
    assert.deepEqual(await page.locator('#detail li .agent-setup').allTextContents(),['Harness codex · Model gpt-5','Harness unknown · Model unknown','Harness claude-code · Model opus'])
    for(const width of [320,1440]){
     await page.setViewportSize({width,height:850})
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'activity overflow at '+width)
    }
    await page.unroute('**/api/state',agentState)
    // Activity explains each step in plain words. A served revision check is not a browser walkthrough.
    const pin='4f2c9a1e07b3d5c6e8f9a0b1c2d3e4f5a6b7c8d9'
    const minute=m=>new Date(Date.parse('2026-12-14T10:00:00Z')+m*60000).toISOString()
    const storyWork={id:41,title:'Plain activity',stage:'live',head:pin,candidate:pin,updated_at:minute(28)}
    const storyEvents=[
     {id:90,work_id:41,actor:'Builder',action:'assigned',stage:'building',at:minute(0)},
     {id:91,work_id:41,actor:'Builder',action:'passed',stage:'queued',at:minute(12)},
     {id:92,work_id:41,actor:'Test Runner',action:'assigned',stage:'verifying',at:minute(13)},
     {id:93,work_id:41,actor:'Test Runner',action:'passed',stage:'review',revision:pin,tests:42,at:minute(15.5)},
     {id:94,work_id:41,actor:'Code Reviewer',action:'assigned',stage:'review',at:minute(16)},
     {id:95,work_id:41,actor:'Code Reviewer',action:'passed',stage:'validation',revision:pin,at:minute(20)},
     {id:96,work_id:41,actor:'Validator',action:'assigned',stage:'validation',at:minute(21)},
     {id:97,work_id:41,actor:'Validator',action:'passed',stage:'approved',environment:'candidate',revision:pin,at:minute(22)},
     {id:98,work_id:41,actor:'Merge writer',action:'assigned',stage:'approved',at:minute(23)},
     {id:99,work_id:41,actor:'Merge writer',action:'passed',stage:'merged',revision:pin,at:minute(24)},
     {id:100,work_id:41,actor:'Deployer',action:'passed',stage:'released',revision:pin,at:minute(26)},
     {id:101,work_id:41,actor:'Validator',action:'assigned',stage:'released',at:minute(27)},
     {id:102,work_id:41,actor:'Validator',action:'passed',stage:'live',environment:'live',revision:pin,observed_revision:pin,at:minute(28)}]
    const storyState=r=>r.fulfill({json:{work:[storyWork],events:storyEvents}})
    await page.route('**/api/state',storyState)
    const storyVerdicts=page.locator('#detail .verdict')
    for(const width of [320,1440]){
     await page.setViewportSize({width,height:850})
     await page.goto(new URL('/factory?work=41#detail',process.env.MW_URL).href)
     await storyVerdicts.nth(1).waitFor()
     const candidate=await storyVerdicts.nth(0).innerText(),served=await storyVerdicts.nth(1).innerText()
     assert.match(candidate,/Candidate · Passed.*No screenshot shared for this run\..*No browser walkthrough is recorded/s)
     assert.match(served,/Live · Passed.*Served revision check passed.*4f2c9a1e07.*not a browser walkthrough/s)
     for(const text of [candidate,served])assert.doesNotMatch(text,/captured|used a browser|Browser QA/i)
     assert.equal(await page.locator('#detail :is(img,video)').count(),0)
     await page.locator('#detail summary',{hasText:'Activity'}).click()
     assert.deepEqual(await page.locator('#detail li > b').allTextContents(),['The live check passed','The live check started','Deployed','Merged into main','Merge writer started the merge','Candidate validation passed','Candidate validation started','Code review approved','Code Reviewer started code review','Tests passed · 42 tests','Test Runner started testing','Builder submitted a change','Builder started building'])
     const metas=await page.locator('#detail li > .activity-meta').allTextContents()
     assert.match(metas[0],/took 1m 0s · Revision 4f2c9a1e07 · Now Live$/)
     assert.match(metas[2],/· Next: live check$/)
     assert.doesNotMatch(metas[2],/took/)
     assert.match(metas[9],/took 2m 30s · Revision 4f2c9a1e07 · Next: Code Reviewer$/)
     assert.match(metas[11],/took 12m 0s · Next: Test Runner$/)
     assert.doesNotMatch(metas[12],/took|Next/)
     assert(!(await page.locator('#detail ol').innerText()).includes(pin),'activity shows a short revision')
     const facts=page.locator('#detail details',{hasText:'Revision and assignment details'})
     await facts.locator('summary').click()
     assert((await facts.locator('dd').allTextContents()).includes(pin),'the full revision stays under details')
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'story overflow at '+width)
    }
    Object.assign(storyEvents[7],{qa_verdict:'pass',qa_files:['1.png','run.webm']})
    await page.evaluate(()=>refresh())
    await storyVerdicts.first().locator('img.shot').waitFor({state:'attached'})
    assert.equal(await storyVerdicts.first().locator('video').getAttribute('preload'),'none')
    assert.doesNotMatch(await storyVerdicts.first().innerText(),/No screenshot shared/)
    assert.equal(await page.locator('#detail ol :is(img,video)').count(),0)
    assert.equal(await page.locator('#detail ol a[href="/api/qa/97/1.png"]').count(),1)
    for(const bad of ['42 tests; cat /srv/secret',-3,1e9,2.5,null]){
     storyEvents[3].tests=bad
     await page.evaluate(()=>refresh())
     // The headline lives in the collapsible Activity section, so assert the
     // rendered content rather than requiring the section to stay expanded.
     await page.locator('#detail li > b').filter({hasText:/^Tests passed$/}).waitFor({state:'attached'})
     assert.doesNotMatch(await page.locator('#detail ol').innerText(),/secret|1000000000|2\.5|-3/)
    }
    await page.unroute('**/api/state',storyState)
    // A QA verdict withheld by the private projection is described as private,
    // never as a run without a browser walkthrough.
    Object.assign(storyEvents[7],{private_qa:true,qa_verdict:'pass',qa_files:[]})
    const stripped=r=>r.fulfill({json:{work:[storyWork],events:storyEvents.map(e=>{const{n,...rest}=e;return n==='qa_verdict'||n==='qa_files'?rest:e})}})
    await page.route('**/api/state',stripped)
    await page.evaluate(()=>refresh())
    await storyVerdicts.first().getByText('No screenshot shared for this run.').waitFor()
    assert.match(await storyVerdicts.first().innerText(),/QA results were recorded for this run but are private\./)
    assert.doesNotMatch(await storyVerdicts.first().innerText(),/No browser walkthrough is recorded/)
    delete storyEvents[7].private_qa
    delete storyEvents[7].qa_verdict
    delete storyEvents[7].qa_files
    await page.unroute('**/api/state',stripped)
    await page.route('**/api/state',r=>r.fulfill({json:{work:[{id:5,title:'Blocker',stage:'verifying'},{id:6,title:'Waiting',stage:'queued'}],queue:[{work_id:6,reason:'lane',blocker:5,blocker_stage:'verifying'}],events:[]}}))
    await page.goto(new URL('/factory?work=6',process.env.MW_URL).href)
    await page.locator('#detail .prompt').getByText(/Waiting for #5 · Testing/).waitFor()
    assert.match(await page.locator('#detail .prompt').textContent(),/latest main/)
    await page.locator('#detail a',{hasText:'Open blocking work #5'}).click()
    await page.locator('#detail h2').getByText('Blocker').waitFor()
    assert.match(await why.textContent(),/#5 · Testing/)
    await page.click('#pause')
    await page.getByText('Frozen',{exact:true}).waitFor()
    await page.route('**/api/state',r=>r.fulfill({json:{work:[],queue:[],events:[]}}))
    await page.evaluate(()=>refresh())
    assert(await why.isVisible(),'a frozen display keeps the last queue reason')
    assert.match(await why.textContent(),/#5 · Testing/)
    await page.click('#pause')
    await why.waitFor({state:'hidden'})
    const replayRoute=r=>r.fulfill({json:{work:[{id:5,title:'Blocker',stage:'verifying'},{id:6,title:'Waiting',stage:'queued'}],queue:[{work_id:6,reason:'lane',blocker:5,blocker_stage:'verifying'}],events:[{id:1,work_id:5,stage:'verifying',action:'assigned',at:'2026-12-14T10:00:00Z'},{id:2,work_id:6,stage:'queued',action:'passed',at:'2026-12-14T10:05:00Z'}]}})
    await page.route('**/api/state',replayRoute)
    await page.goto(new URL('/factory?stage=all',process.env.MW_URL).href)
    await why.locator('a').waitFor()
    await page.goto(new URL('/factory?stage=all&event=2',process.env.MW_URL).href)
    await page.locator('#mode').getByText('Replay',{exact:true}).waitFor()
    assert.equal(await page.locator('#flow .station').nth(2).locator('text').textContent(),'2')
    assert(await why.isHidden(),'replay hides the present queue reason')
    // The replay split comes from the recorded events at the cursor, not today's state.
    assert.deepEqual(await page.locator('.station .split').allTextContents(),['1 running · 1 waiting'])
    assert.equal(await page.locator('#flow .station').nth(2).locator('svg').getAttribute('aria-label'),'Testing, 2 of 2 unfinished · 1 running · 1 waiting')
    await page.click('[data-stage=testing]')
    await page.locator('#listTitle').getByText('Testing · 2').waitFor()
    for(const [stage,ids] of [['queued',['6']],['verifying',['5']],['testing',['5','6']]]){
     await page.selectOption('#test-filter',stage)
     assert.equal(new URL(page.url()).searchParams.get('stage'),stage)
     assert.deepEqual(await page.locator('.ticket').evaluateAll(ns=>ns.map(n=>n.dataset.id).sort()),ids)
    }
    // A Coordinator grouped event after a Test Runner assignment (real trace:
    // #90 assigned verifying, #92 assigned verifying, #90 grouped verifying)
    // must not turn running into waiting. The event URL parameter is the event id.
    await page.route('**/api/state',r=>r.fulfill({json:{work:[{id:90,title:'Batch leader',stage:'verifying'},{id:92,title:'Batch member',stage:'verifying'}],queue:[],events:[
     {id:91,work_id:90,actor:'Test Runner',action:'assigned',stage:'verifying',at:'2026-12-14T10:00:00Z'},
     {id:92,work_id:92,actor:'Test Runner',action:'assigned',stage:'verifying',at:'2026-12-14T10:01:00Z'},
     {id:93,work_id:90,actor:'Coordinator',action:'grouped',stage:'verifying',at:'2026-12-14T10:02:00Z'},
     {id:94,work_id:92,actor:'Test Runner',action:'prepared',stage:'verifying',at:'2026-12-14T10:03:00Z'}]}}))
    for(const [event,split] of [['91','1 running'],['92','2 running'],['93','2 running']]){
     await page.goto(new URL('/factory?stage=all&event='+event,process.env.MW_URL).href)
     await page.locator('#mode').getByText('Replay',{exact:true}).waitFor()
     await page.locator('.station .split').first().waitFor()
     assert.deepEqual(await page.locator('.station .split').allTextContents(),[split],'grouped keeps recorded assignments running at event '+event)
    }
    assert.equal(await page.locator('#flow .station').nth(2).locator('svg').getAttribute('aria-label'),'Testing, 2 of 2 unfinished · 2 running · 0 waiting')
    await page.goto(new URL('/factory?event=94',process.env.MW_URL).href)
    await page.locator('#mode').getByText('Replay',{exact:true}).waitFor()
    assert.deepEqual(await page.locator('.station .split').allTextContents(),['2 running'])
    await page.click('#follow')
    await page.locator('.ticket[data-id="92"]').click()
    await page.click('#play')
    assert.equal(new URL(page.url()).searchParams.get('event'),'92')
    await page.waitForURL(u=>u.searchParams.get('event')==='93')
    await page.click('#follow')
    assert.equal(new URL(page.url()).searchParams.has('event'),false)
    // Replay marks a recorded attention hold as blocked until a later event resolves it, at phone and desktop widths.
    await page.route('**/api/state',r=>r.fulfill({json:{work:[{id:70,title:'Held check',stage:'validation'}],queue:[],events:[
     {id:71,work_id:70,actor:'Validator',action:'assigned',stage:'validation',at:'2026-12-14T10:00:00Z'},
     {id:72,work_id:70,actor:'Validator',action:'attention',stage:'validation',at:'2026-12-14T10:05:00Z'},
     {id:73,work_id:70,actor:'Operator',action:'attention-resolved',stage:'validation',at:'2026-12-14T10:10:00Z'}]}}))
    for(const width of [390,1440]){
     await page.setViewportSize({width,height:850})
     for(const [event,split] of [['71','1 running'],['72','1 blocked'],['73','1 waiting']]){
      await page.goto(new URL('/factory?stage=all&event='+event,process.env.MW_URL).href)
      await page.locator('#mode').getByText('Replay',{exact:true}).waitFor()
      await page.locator('.station .split').first().waitFor()
      assert.deepEqual(await page.locator('.station .split').allTextContents(),[split],'replay hold at event '+event)
      assert.equal(/blocked for human attention/.test(await page.locator('#job').textContent()),event==='72')
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'replay overflow at '+width)
     }
    }
    await page.goto(new URL('/factory?work=70&stage=all&event=72',process.env.MW_URL).href)
    await page.locator('#detail .badge').getByText('#70 · Validation · Blocked').waitFor()
    assert.match(await page.locator('#detail .prompt').textContent(),/Blocked for human attention/)
    await page.route('**/api/state',r=>r.fulfill({json:{paused:true,work:[{id:6,title:'Paused item',stage:'queued'}],queue:[],events:[]}}))
    await page.goto(new URL('/factory?work=6',process.env.MW_URL).href)
    await page.locator('#detail .prompt').getByText(/paused for this project/).waitFor()
    assert.match(await why.textContent(),/1 paused until assignments resume/)
    assert.doesNotMatch(await page.locator('#detail .prompt').textContent(),/not reported/)
    // A conflict with main gets its own counter. A real failed check does
    // not turn the second conflict into a third. The third parks the item.
    for(const [actor,conflicts] of [['Coordinator',2],['Test Runner',3]]){
     const item={id:8,stage:'rework',title:'Conflicting change',conflicts,failures:1}
     await page.route('**/api/state',r=>r.fulfill({json:{work:[item],events:[{id:90,work_id:8,actor,action:'conflict',stage:'rework',at:minute(10)}]}}))
     await page.goto(new URL('/factory?work=8',process.env.MW_URL).href)
     await page.locator('#detail h2').getByText(item.title).waitFor()
     assert.equal(await page.locator('#rework').textContent(),'↶ Rework 1 · Builder'+(conflicts===3?' · 1 parked':''))
     assert.equal(await page.locator('#job').textContent(),'1 unfinished'+(conflicts===3?' · 1 auto-parked':''))
     assert.match(await page.locator('#detail .return-reason').textContent(),/resolve a conflict with main.*does not count as a failed test/)
     assert.match(await page.locator('#detail ol').textContent(),/Merge conflict · returned to the Builder/)
     assert.match(await page.locator('#detail dl').textContent(),new RegExp('Failures1.*Conflicts'+conflicts))
     if(conflicts===3)assert.match(await page.locator('#detail .prompt').textContent(),/Auto-parked · 3 merge conflicts/)
    }
    // A present validation hold reads as blocked in the inspector, never as a runnable wait.
    await page.route('**/api/state',r=>r.fulfill({json:{work:[{id:8,title:'Held validation',stage:'validation',attention:'Interactive QA was unavailable'}],queue:[],events:[]}}))
    await page.goto(new URL('/factory?work=8',process.env.MW_URL).href)
    await page.locator('#detail .badge').getByText('#8 · Validation · Blocked').waitFor()
    assert.match(await page.locator('#detail .prompt').textContent(),/Blocked for human attention/)
    assert.doesNotMatch(await page.locator('#detail .prompt').textContent(),/Waiting for pre-merge/)
    assert.match(await why.textContent(),/Open a blocked item/)
    await page.locator('.ticket[data-id="8"]').getByText('Validation · Blocked').waitFor()
    // Agents tab: the header link opens it. Rows show exhausted, busy and stale health in words.
    const at=minutes=>new Date(Date.now()+minutes*60000).toISOString()
    const roster={checked_at:at(0),registry:true,health_readable:true,agents:[
     {alias:'blue',roles:['Builder'],status:'Exhausted',reason:'Credit used up. Waiting for a fresh observation.',slots:1,occupied:0,active:[],valid_until:at(60),setup:[{role:'Builder',harness:'',model:''}]},
     {alias:'green',roles:['Builder','Code Reviewer'],status:'Busy',reason:'Every slot in use by this project',slots:1,occupied:1,active:[7],valid_until:at(60),setup:[{role:'Builder',harness:'claude-code',model:'opus'},{role:'Code Reviewer',harness:'codex',model:'gpt-5'}]},
     {alias:'gold',roles:['Code Reviewer'],status:'Unknown',reason:'Health record expired',occupied:0,active:[],valid_until:at(-10)},
     {alias:'Agent 4',roles:['Builder'],status:'Unknown',reason:'No health record',occupied:0,active:[]}]}
    let agentCalls=0
    await page.route('**/api/agents',r=>{agentCalls++;return r.fulfill({json:roster})})
    for(const width of [1440,390,320]){
     await page.setViewportSize({width,height:850})
     await page.goto(new URL('/factory',process.env.MW_URL).href)
     await page.locator('header').getByRole('link',{name:'Agents',exact:true}).click()
     await page.waitForURL(u=>u.searchParams.get('tab')==='agents')
     const rows=page.locator('.agent-row')
     await rows.nth(3).waitFor()
     assert.equal(await page.locator('#agents-tab').getAttribute('aria-current'),'page')
     assert.equal(await page.locator('header .agents-link').getAttribute('aria-current'),'page')
     assert.deepEqual(await page.locator('.subtabs a').allTextContents(),['Delivery','Work','Machines','Agents','Settings'])
     assert(await page.locator('#delivery').isHidden()&&await page.locator('#telemetry').isHidden())
     assert.equal(await rows.nth(0).getAttribute('data-status'),'exhausted')
     assert.equal(await rows.nth(0).locator('.agent-status b').textContent(),'Exhausted')
     assert.match(await rows.nth(0).textContent(),/blue.*Builder.*Exhausted.*Credit used up.*0 of 1 slots occupied.*No active work.*Health valid for/)
     assert.equal(await rows.nth(1).getByRole('link',{name:'#7'}).getAttribute('href'),'/factory?work=7#detail')
     assert.match(await rows.nth(1).textContent(),/Busy.*1 of 1 slots occupied/)
     assert.deepEqual(await rows.nth(1).locator('.agent-setup').allTextContents(),['Builder · Harness claude-code · Model opus','Code Reviewer · Harness codex · Model gpt-5'])
     assert.deepEqual(await rows.nth(0).locator('.agent-setup').allTextContents(),['Builder · Harness unknown · Model unknown'])
     assert.match(await rows.nth(2).textContent(),/gold.*Unknown.*Health record expired.*capacity unknown.*Health expired \d+ min ago/)
     assert.match(await rows.nth(3).textContent(),/Agent 4.*Unknown.*No health observation/)
     assert.equal(await page.locator('#agent-summary').textContent(),'4 configured · 1 Exhausted · 1 Busy · 2 Unknown')
     await page.locator('#agent-pools summary').click()
     assert.equal(await page.locator('#pool-builders').textContent(),'3 aliases configured')
     assert.equal(await page.locator('#pool-reviewers').textContent(),'2 aliases configured')
     assert.equal(await page.locator('#pool-registry').textContent(),'Configured')
     assert.equal(await page.locator('#agents').locator('input,select,textarea,form').count(),0)
     const tops=await rows.nth(0).evaluate(r=>new Set([...r.children].map(c=>Math.round(c.getBoundingClientRect().top))).size)
     if(width===1440)assert.equal(tops,1,'one line per agent on desktop')
     else assert(tops>1,'stacked on phone at '+width)
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'agents overflow at '+width)
    }
    await page.click('#pause')
    await page.getByText('Frozen',{exact:true}).waitFor()
    const frozen=agentCalls
    await page.evaluate(()=>refresh())
    assert.equal(agentCalls,frozen,'a frozen display must not read agents')
    await page.click('#pause')
    for(let i=0;i<50&&agentCalls===frozen;i++)await page.waitForTimeout(100)
    assert(agentCalls>frozen,'resuming reads agents again')
    await page.waitForFunction(()=>!pending.has('/api/agents'))
    await page.unroute('**/api/agents')
    await page.route('**/api/agents',r=>r.fulfill({status:503}))
    await page.evaluate(()=>refresh())
    await page.getByText(/Agent status unavailable\. Showing the reading from/).waitFor()
    assert.equal(await page.locator('.agent-row').count(),4)
    // Settings: Pools and setup links to it. Each alias counts once and unknown capacity is never guessed.
    await page.unroute('**/api/agents')
    await page.route('**/api/agents',r=>r.fulfill({json:roster}))
    const limits={release_strategy:'adaptive',max_batch_size:4,assignment_seconds:900,lease_seconds:930,machines:false,single_merge_writer:true,independent_review:true,lead_planner:true,lead_follow_up:true,test_slots:2,test_lanes:3,interactive_qa:true,interactive_steps:20,interactive_minutes:15}
    await page.route('**/api/settings',r=>r.fulfill({json:limits}))
    for(const width of [1440,390]){
     await page.setViewportSize({width,height:850})
     await page.goto(new URL('/factory?tab=agents',process.env.MW_URL).href)
     await page.locator('#agent-pools summary').click()
     await page.click('#agents-settings-link')
     await page.waitForURL(u=>u.searchParams.get('tab')==='settings')
     const items=page.locator('#limit-sessions li')
     await items.nth(3).waitFor()
     assert.equal(await page.locator('#settings-tab').getAttribute('aria-current'),'page')
     assert.equal(await page.locator('#agents-tab').getAttribute('aria-current'),null)
     assert(await page.locator('#agents').isHidden()&&await page.locator('#delivery').isHidden()&&await page.locator('#telemetry').isHidden())
     assert.equal(await page.locator('#limit-accounts').textContent(),'4 unique aliases · 1 in both pools, counted once')
     assert.equal(await page.locator('#limit-builders').textContent(),'3 aliases')
     assert.equal(await page.locator('#limit-reviewers').textContent(),'2 aliases')
     assert.equal(await page.locator('#limit-total').textContent(),'1 of 2 configured sessions in use · 2 aliases with unknown capacity not counted')
     assert.match(await items.nth(0).textContent(),/blue.*Builder.*0 of 1 sessions in use.*Exhausted/)
     assert.match(await items.nth(1).textContent(),/green.*Builder · Code Reviewer.*1 of 1 sessions in use/)
     assert.match(await items.nth(2).textContent(),/gold.*capacity unknown.*Stale/)
     assert.match(await items.nth(3).textContent(),/Agent 4.*capacity unknown.*Missing/)
     await page.locator('#limit-strategy').getByText(/^Adaptive/).waitFor()
     assert.equal(await page.locator('#limit-batch').textContent(),'Up to 4 items per combined candidate')
     for(const [size,text] of [[1,'every item tests alone for now'],[2,'up to 2 items per combined candidate']]){
      await page.unroute('**/api/settings')
      await page.route('**/api/settings',r=>r.fulfill({json:{...limits,effective_batch_size:size,batch_reason:'Repeated shared candidates split; sharing fewer items'}}))
      await page.waitForFunction(()=>!pending.has('/api/settings'))
      await page.evaluate(()=>refresh())
      await page.locator('#limit-batch').getByText('Adapting · '+text).waitFor()
      assert.equal(await page.locator('#limit-batch').textContent(),'Adapting · '+text+' · configured up to 4 · Repeated shared candidates split; sharing fewer items')
     }
     await page.unroute('**/api/settings')
     await page.route('**/api/settings',r=>r.fulfill({json:limits}))
     await page.waitForFunction(()=>!pending.has('/api/settings'))
     await page.evaluate(()=>refresh())
     await page.locator('#limit-batch').getByText(/^Up to 4 items/).waitFor()
     assert.equal(await page.locator('#limit-lanes').textContent(),'Up to 3 changes can run tests at once')
     assert.equal(await page.locator('#limit-timeout').textContent(),'15 min per command · lease expires after 15 min 30 s')
     assert.match(await page.locator('#limit-writer').textContent(),/One at a time/)
     assert.match(await page.locator('#limit-reviewer').textContent(),/Independent/)
     assert.match(await page.locator('#limit-planner').textContent(),/^Configured.*same planner.*mw lead-setup/)
     assert.match(await page.locator('#limit-followup').textContent(),/^Configured.*retry or escalate/)
     assert.match(await page.locator('#limit-browser-qa').textContent(),/^Up to 20 steps and 15 min per run.*InteractiveSteps/)
     // The limit planner is a preview only: no form, no submit, nothing saved. It starts at the
     // actual values, reflects edits in the exact project-file snippet, rejects invalid input and
     // resets to the actual values.
     assert.equal(await page.locator('#settings').locator('form').count(),0)
     const steps=page.locator('#qa-steps'),minutes=page.locator('#qa-minutes'),snippet=page.locator('#qa-snippet'),note=page.locator('#qa-note')
     assert.equal(await steps.inputValue(),'20')
     assert.equal(await minutes.inputValue(),'15')
     assert.match(await snippet.textContent(),/"InteractiveSteps": 20/)
     assert.match(await snippet.textContent(),/"InteractiveMinutes": 15/)
     await steps.fill('30')
     assert.match(await snippet.textContent(),/"InteractiveSteps": 30/)
     assert.match(await note.textContent(),/Preview only \u00b7 nothing is saved.*Coordinator/)
     await steps.fill('0')
     assert.match(await note.textContent(),/whole number from 1 to 60/)
     assert.match(await snippet.textContent(),/"InteractiveSteps": 20/,'invalid input keeps the actual values in the snippet')
     await page.locator('#qa-reset').click()
     assert.equal(await steps.inputValue(),'20')
     assert.match(await snippet.textContent(),/"InteractiveSteps": 20/)
     assert.match(await note.textContent(),/actual values/)
     // Two configured slots: the page juxtaposes the real per-host capacity
     // with the Coordinator limit and explains busy-host waits.
     assert.match(await page.locator('#limit-testslots').textContent(),/^2 slots per host · 2 concurrent test jobs on one host account, shared by every project and both adapters$/)
     assert.equal(await page.locator('#limit-testlimit').textContent(),'Up to 2 at once for this project when workers and slots are free.')
     assert.match(await page.locator('#limit-testwaits').textContent(),/all 2 slots are busy.*next configured host.*schedules a retry/)
     assert.match(await page.locator('#limit-testwaits').textContent(),/only busy.*waits one minute.*without charging/)
     assert.match(await page.locator('#settings').textContent(),/mw loop.*-workers/)
     // The worker text matches dispatch.go: ten workers by default, one per lane above ten.
     const settingsText=await page.locator('#settings').textContent()
     assert.match(settingsText,/mw loop.*starts with ten workers by default.*one per lane when you configure more than ten lanes/)
     assert.doesNotMatch(settingsText,/four workers|more than four lanes/)
     assert.equal(await page.locator('#settings').locator('form').count(),0)
     // The only inputs are the limit planner's bounded number fields; nothing submits.
     assert.equal(await page.locator('#settings').locator('input').count(),2)
     assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'settings overflow at '+width)
    }
    // Missing lane count uses the runtime default. An explicit one stays serial.
    await page.unroute('**/api/settings')
    await page.route('**/api/settings',r=>r.fulfill({json:{...limits,test_lanes:undefined,lead_planner:false,lead_follow_up:false,interactive_qa:false}}))
    await page.waitForFunction(()=>!pending.has('/api/settings'))
    await page.evaluate(()=>refresh())
    await page.locator('#limit-lanes').getByText(/^Up to 2 changes/).waitFor()
    assert.equal(await page.locator('#limit-lanes').textContent(),'Up to 2 changes can run tests at once')
    assert.match(await page.locator('#limit-browser-qa').textContent(),/^Not configured/)
    assert(await page.locator('#limit-qa-edit').isHidden())
    await page.unroute('**/api/settings')
    await page.route('**/api/settings',r=>r.fulfill({json:{...limits,test_lanes:1,lead_planner:false,lead_follow_up:false}}))
    await page.waitForFunction(()=>!pending.has('/api/settings'))
    await page.evaluate(()=>refresh())
    await page.locator('#limit-lanes').getByText(/^1 change at a time/).waitFor()
    assert.equal(await page.locator('#limit-lanes').textContent(),'1 change at a time')
    await page.waitForFunction(()=>!pending.has('/api/settings'))
    await page.evaluate(()=>refresh())
    await page.locator('#limit-planner').getByText(/^Not configured/).waitFor()
    assert.match(await page.locator('#limit-planner').textContent(),/Not configured.*Planner.*MW_PLANNER/)
    assert.match(await page.locator('#limit-followup').textContent(),/Not configured.*follow-up/)
    await page.unroute('**/api/settings')
    // An invalid MW_TEST_SLOTS is a configuration fault shown as such, never
    // silently clamped to the default or described as not configured.
    await page.route('**/api/settings',r=>r.fulfill({json:{...limits,test_slots:0}}))
    await page.waitForFunction(()=>!pending.has('/api/settings'))
    await page.evaluate(()=>refresh())
    await page.locator('#limit-testslots').getByText(/^Check MW_TEST_SLOTS/).waitFor()
    assert.match(await page.locator('#limit-testslots').textContent(),/not an integer from 1 to 16, so the adapters admit no test jobs/)
    assert.match(await page.locator('#limit-testlimit').textContent(),/No tests can start until MW_TEST_SLOTS is fixed/)
    assert.match(await page.locator('#limit-testwaits').textContent(),/never clamped to a default/)
    await page.unroute('**/api/settings')
    await page.route('**/api/settings',r=>r.fulfill({status:503}))
    await page.waitForFunction(()=>!pending.has('/api/settings'))
    await page.evaluate(()=>refresh())
    await page.locator('#limit-strategy').getByText('Unavailable').waitFor()
    assert.equal(await page.locator('#limit-planner').textContent(),'Unavailable')
    assert.equal(await page.locator('#limit-followup').textContent(),'Unavailable')
    assert.equal(await page.locator('#limit-lanes').textContent(),'Unavailable')
    assert.equal(await page.locator('#limit-testslots').textContent(),'Unavailable')
    assert.equal(await page.locator('#limit-testlimit').textContent(),'Unavailable')
    assert.equal(await page.locator('#limit-browser-qa').textContent(),'Unavailable')
    assert.match(await page.locator('#limit-testwaits').textContent(),/Test Runner slot settings are unavailable/)
    console.log('Factory passed stage counts, delayed telemetry, pause, rework, completed work, errors, activity summaries, evidence wording, agents, settings and five viewport widths')
  } finally { await browser.close() }
})()
