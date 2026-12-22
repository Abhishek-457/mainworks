// Run with Playwright installed and MW_URL pointed at a read-only pilot.
// Covers the light/dark toggle in the shared header across dashboard routes.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
const routes=['overview','product','factory','lead','performance','help']
const url=path=>new URL('/'+path,process.env.MW_URL).href
// Contrast of the first visible match against its nearest opaque background.
function contrasts(selectors){
 const rgb=s=>s.match(/[\d.]+/g).map(Number)
 const lum=c=>c.slice(0,3).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4}).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0)
 const back=n=>{
  for(;n;n=n.parentElement){const c=rgb(getComputedStyle(n).backgroundColor);if(c.length<4||c[3]>.5)return c}
  return [255,255,255]
 }
 return selectors.flatMap(s=>{
  const n=[...document.querySelectorAll(s)].find(n=>n.checkVisibility()&&n.textContent.trim())
  if(!n)return []
  const a=lum(rgb(getComputedStyle(n).color)),b=lum(back(n))
  return [[s,(Math.max(a,b)+.05)/(Math.min(a,b)+.05)]]
 })
}
const checked=['h1','p','header nav a','header nav a[aria-current]','.meta','small','button','.badge','.theme-toggle','mw-help button','mw-help span:not([hidden])','#project-name','#engine-version','.agents-link']
// Server projection fixture: exhausted, busy and stale rows.
function roster(){
 const at=minutes=>new Date(Date.now()+minutes*60000).toISOString()
 return {checked_at:at(0),registry:true,health_readable:true,agents:[
  {alias:'blue',roles:['Builder'],status:'Exhausted',reason:'Credit used up. Waiting for a fresh observation.',slots:1,occupied:0,active:[],valid_until:at(60)},
  {alias:'green',roles:['Builder','Code Reviewer'],status:'Busy',reason:'Every slot in use by this project',slots:1,occupied:1,active:[7],valid_until:at(60)},
  {alias:'gold',roles:['Code Reviewer'],status:'Unknown',reason:'Health record expired',occupied:0,active:[],valid_until:at(-5)}]}
}
// Agents in the header opens the read-only Factory Agents tab.
async function agentsTab(page,label){
 await page.locator('header').getByRole('link',{name:'Agents',exact:true}).click()
 await page.waitForURL(u=>u.searchParams.get('tab')==='agents')
 await page.locator('.agent-row').nth(2).waitFor()
 await page.locator('#agent-pools summary').click()
 const text=await page.locator('#agents').innerText()
 for(const want of ['Exhausted','Busy','Unknown','BuilderAccounts','ReviewAccounts','Registry','mw agents','mw attention'])assert(text.includes(want),label+' '+want)
 assert.equal(await page.locator('#agents').locator('input,select,textarea,form').count(),0,label+' read only')
 for(const [selector,ratio] of await page.evaluate(contrasts,['.agent-name b','.agent-name .meta','.agent-status b','.agent-status .meta','.agent-load span','.agent-seen','#agent-pools summary','#agent-pools dd','#agent-pools code']))assert(ratio>=4.5,label+' '+selector+' contrast '+ratio.toFixed(2))
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),label+' fits')
 return text
}
// Status paragraphs (warnings, prompts, notes) keep their own colors in both themes.
function tones(classes){
 const main=document.querySelector('main'),vars={warn:'--b',prompt:'--a',meta:'--muted',quiet:'--muted'}
 const read=(cls,value)=>{const n=document.createElement('p');n.className=cls;n.style.color=value;n.textContent='x';main.append(n);const c=getComputedStyle(n).color;n.remove();return c}
 return classes.map(cls=>[cls,read(cls,''),read('','var('+vars[cls]+')')])
}
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [1440,320]){
   const context=await browser.newContext({viewport:{width,height:900},hasTouch:width<500})
   // Record the theme when <body> first appears, before anything can paint.
   await context.addInitScript(()=>{
    new MutationObserver((_,observer)=>{
     if(!document.body)return
     window.themeAtBody=document.documentElement.dataset.theme||'unset'
     observer.disconnect()
    }).observe(document,{childList:true,subtree:true})
   })
   const page=await context.newPage()
   const errors=[]
   page.on('pageerror',e=>errors.push(e.message))
   page.setDefaultTimeout(5000)
   await page.route('**/api/agents',r=>r.fulfill({json:roster()}))
   const toggle=page.getByRole('button',{name:'Light theme'})
   await page.goto(url('overview'))
   await toggle.waitFor()
   assert.equal(await page.evaluate(()=>themeAtBody),'dark')
   assert.equal(await toggle.getAttribute('aria-pressed'),'false')
   assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),'rgb(8, 14, 20)')
   for(const [cls,got,want] of await page.evaluate(tones,['warn','meta']))assert.equal(got,want,'dark '+cls)
   await toggle.click()
   assert.equal(await toggle.getAttribute('aria-pressed'),'true')
   assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),'rgb(242, 245, 246)')
   for(const [cls,got,want] of await page.evaluate(tones,['warn','meta']))assert.equal(got,want,'light '+cls)
   for(const path of routes){
    await page.goto(url(path))
    await toggle.waitFor()
    assert.equal(await page.evaluate(()=>themeAtBody),'light',path)
    assert.equal(await page.locator('header .theme-toggle').count(),1)
    assert.equal(await toggle.getAttribute('aria-pressed'),'true')
    // Every route names the active project beside Mainworks and offers Agents.
    const project=page.locator('header .brand #project-name')
    await project.waitFor()
    assert.match(await project.textContent(),/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u,path)
    assert.equal(await page.locator('header').getByRole('link',{name:'Agents',exact:true}).count(),1,path)
    // The second brand line shows the running version without a static V3 tag.
    await page.waitForFunction(()=>document.getElementById('engine-version')?.textContent)
    assert.match(await page.locator('header .brand #engine-version').textContent(),/^(v\d+\.\d+\.\d+\S*( \u00b7 |$)|Version unknown$)/,path)
    assert.equal(await page.locator('header .brand small').count(),0,path)
    const help=page.locator('mw-help button:visible').first()
    await help.waitFor()
    await help.focus()
    await help.locator('+ span').waitFor()
    for(const [selector,ratio] of await page.evaluate(contrasts,checked))assert(ratio>=4.5,path+' '+selector+' contrast '+ratio.toFixed(2)+' at '+width)
    await page.keyboard.press('Escape')
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   }
   // A fixed configuration shows counts. A label and pool sizes are all the page receives.
   await page.route('**/api/project',r=>r.fulfill({json:{name:'Invoice Portal',builders:2,reviewers:2,registry:true}}))
   // A typical version line wraps instead of clipping, so its labelled date stays visible.
   await page.route('**/api/version',r=>r.fulfill({json:{version:'3.1.0-dev',revision:'0123456789abcdef0123456789abcdef01234567',go:'go1.24',os:'linux',arch:'amd64',updated_source:'binary',updated:'2026-12-17T08:30:00Z'}}))
   await page.goto(url('lead'))
   await page.locator('#project-name',{hasText:'Invoice Portal'}).waitFor()
   const engine=page.locator('#engine-version',{hasText:'Binary date'})
   await engine.waitFor()
   assert.match(await engine.textContent(),/^v3\.1\.0-dev \u00b7 0123456 \u00b7 Binary date \S/,'version line at '+width)
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'header fits at '+width)
   if(width===1440)assert((await page.locator('header').boundingBox()).height<100,'compact header at 1440')
   assert(await engine.evaluate(n=>{const r=n.getBoundingClientRect(),s=getComputedStyle(n);return n.scrollWidth<=n.clientWidth&&n.scrollHeight<=n.clientHeight+1&&s.textOverflow!=='ellipsis'&&r.left>=0&&r.right<=innerWidth}),'version line clipped at '+width)
   const setup=await agentsTab(page,'light '+width)
   for(const want of ['2 aliases configured','Configured','Health expired'])assert(setup.includes(want),want)
   await page.unroute('**/api/project')
   await page.unroute('**/api/version')
   await page.route('**/api/state?overview',r=>r.fulfill({json:{work:[{stage:'queued',updated_at:new Date().toISOString()},{stage:'rework',updated_at:new Date().toISOString()}],paused:false}}))
   await page.goto(url('factory'))
   await page.locator('.station').first().waitFor()
   // Gauge faces switch away from their dark fills.
   assert.equal(await page.locator('.station svg path').first().evaluate(n=>getComputedStyle(n).fill),'rgb(244, 247, 248)')
   for(const [cls,got,want] of await page.evaluate(tones,['warn','prompt','meta','quiet']))assert.equal(got,want,'light factory '+cls)
   // Warning buttons keep their amber tone over the light button reset.
   await page.locator('#rework.warn').waitFor()
   const [rework,amber]=await page.locator('#rework').evaluate(n=>{const p=document.createElement('span');p.style.color='var(--b)';n.after(p);const c=getComputedStyle(p).color;p.remove();return [getComputedStyle(n).color,c]})
   assert.equal(rework,amber,'light rework button')
   await page.unroute('**/api/state?overview')
   if(width===1440){
    // Machines readings stay compact for one or several hosts at desktop and phone widths.
    const host=(Host,Minute)=>({Host,CPUs:8,Busy:12.34,IO:7.46,Memory:52.4,Disk:61,Free:41.2,Minute,At:new Date().toISOString(),Offline:false})
    for(const hosts of [[host('builder-1',3.2)],[host('builder-1',3.2),host('runner-2',24),host('runner-3',1)]]){
     await page.route('**/api/fleet',r=>r.fulfill({json:hosts}))
     for(const size of [1440,390]){
      const where=hosts.length+' hosts at '+size
      await page.setViewportSize({width:size,height:900})
      await page.goto(url('factory?tab=machines'))
      await page.locator('#machines article').nth(hosts.length-1).waitFor()
      const cards=await page.locator('#machines article').evaluateAll(nodes=>nodes.map(card=>{
       const box=card.getBoundingClientRect()
       const cells=[...card.querySelectorAll('.reading')].map(n=>n.getBoundingClientRect())
       return {height:box.height,text:card.textContent,fits:card.scrollWidth<=card.clientWidth&&cells.every(r=>r.left>=box.left&&r.right<=box.right),widths:cells.map(r=>r.width),rows:new Set(cells.map(r=>Math.round(r.top))).size}
      }))
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'machines overflow '+where)
      assert.equal(await page.locator('#machines article.alert').count(),hosts.filter(h=>h.Minute>=20).length,where)
      assert.equal(await page.getByRole('meter',{name:'CPU busy'}).first().getAttribute('aria-valuetext'),'12.3%')
      assert.equal(await page.getByRole('meter',{name:'I/O pressure'}).count(),hosts.length)
      for(const card of cards){
       assert.equal(card.widths.length,4,where)
       assert(card.fits,'reading overflow '+where)
       assert(Math.max(...card.widths)-Math.min(...card.widths)<1,'unequal readings '+where)
       for(const text of ['8 logical CPUs','CPU busy','12.3%','I/O pressure','7.5%','Memory','52%','Disk','61%','41 GiB free','1 min'])assert(card.text.includes(text),text+' missing '+where)
       if(size===1440)assert(card.height<300,'card height '+card.height+' '+where)
       if(size===1440&&hosts.length===1)assert.equal(card.rows,1,'side by side '+where)
       else assert(card.rows>1,'wrapped '+where)
      }
      assert(cards[0].text.includes('3.2%'),'minute I/O '+where)
      for(const [selector,ratio] of await page.evaluate(contrasts,['#machines .key','.reading-head span','.reading-head b','.extra span']))assert(ratio>=4.5,'machines '+selector+' contrast '+ratio.toFixed(2)+' '+where)
     }
     await page.unroute('**/api/fleet')
    }
    await page.setViewportSize({width,height:900})
   }
   await toggle.click()
   assert.equal(await toggle.getAttribute('aria-pressed'),'false')
   await page.reload()
   await toggle.waitFor()
   assert.equal(await page.evaluate(()=>themeAtBody),'dark')
   assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),'rgb(8, 14, 20)')
   // The Agents tab stays readable in the dark theme.
   await agentsTab(page,'dark '+width)
   assert.deepEqual(errors,[])
   await context.close()
   // Blocked storage falls back to dark and still switches the open page.
   const blocked=await browser.newContext({viewport:{width,height:900}})
   await blocked.addInitScript(()=>Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new DOMException('Blocked','SecurityError')}}))
   const strict=await blocked.newPage()
   const failures=[]
   strict.on('pageerror',e=>failures.push(e.message))
   await strict.goto(url('factory'))
   const button=strict.getByRole('button',{name:'Light theme'})
   await button.waitFor()
   assert.equal(await strict.evaluate(()=>document.documentElement.dataset.theme),'dark')
   await button.click()
   assert.equal(await strict.evaluate(()=>document.documentElement.dataset.theme),'light')
   assert.equal(await button.getAttribute('aria-pressed'),'true')
   assert.deepEqual(failures,[])
   await blocked.close()
   console.log('Theme toggle passed persistence, first paint, contrast, status colors and blocked storage at',width)
  }
 }finally{await browser.close()}
})()
