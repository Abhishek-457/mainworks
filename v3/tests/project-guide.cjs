// Start mw serve with MW_FEATURE_MAP=$PWD/tests/product.json. Only the browser receives the simulated guide.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [390,1280]){
   const p=await browser.newPage({viewport:{width,height:860}})
   const errors=[]
   p.on('pageerror',e=>errors.push(e.message))
   p.setDefaultTimeout(5000)
   const revision='a'.repeat(40),blob='b'.repeat(40),posts=[]
   let view={revision,blob,text:'# Guide\n<b>Keep it simple.</b>',editable:true}
   let reply={status:200,json:{ok:true,id:7}}
   await p.route('**/api/state*',r=>r.fulfill({json:{work:[],events:[]}}))
   await p.route('**/api/guide',r=>{
    if(r.request().method()!=='POST')return r.fulfill({json:view})
    posts.push(r.request().postDataJSON())
    return r.fulfill(reply)
   })
   const fits=async()=>assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   const guide=p.locator('#project-guide')
   const button=name=>guide.getByRole('button',{name,exact:true})
   async function preview(text){
    await button('Edit guide').click()
    await guide.getByLabel('Guide draft').fill(text)
    await button('Preview').click()
    await guide.locator('pre').getByText(text.split('\n').at(-1)).waitFor()
   }
   await p.goto(new URL('/product/guide',process.env.MW_URL).href)
   await p.locator('#product-tabs a[aria-current="page"]').getByText('Project guide').waitFor()
   assert.equal(await p.locator('#title').evaluate(n=>n.firstChild.textContent),'Product')
   // Repository text is plain text, never HTML.
   await guide.locator('pre').getByText('<b>Keep it simple.</b>').waitFor()
   assert.equal(await guide.locator('pre b').count(),0)
   assert.equal(await guide.getByRole('link',{name:'Product spec →'}).getAttribute('href'),new URL('/spec',process.env.MW_URL).href)
   await guide.getByRole('link',{name:'Style guide →'}).waitFor()
   await guide.getByText(blob).waitFor()
   await fits()
   // Cancel discards the preview and sends nothing.
   await preview('# Guide\nDraft rule')
   await fits()
   await button('Cancel').click()
   await guide.locator('pre').getByText('Keep it simple.').waitFor()
   assert.equal(await guide.getByLabel('Guide draft').count(),0)
   assert.equal(posts.length,0)
   await preview('# Guide\nDraft rule')
   await button('Keep editing').click()
   assert.equal(await guide.getByLabel('Guide draft').inputValue(),'# Guide\nDraft rule')
   await button('Preview').click()
   await button('Submit for review').click()
   await guide.getByText('Submitted as work #7').waitFor()
   assert.deepEqual(posts,[{base:blob,rev:revision,text:'# Guide\nDraft rule'}])
   await guide.locator('pre').getByText('Keep it simple.').waitFor()
   // A stale base is refused and the draft stays for another try.
   reply={status:409,json:{error:'Main has a newer guide. Reload the page and redo your edit.'}}
   await preview('# Guide\nLater rule')
   await button('Submit for review').click()
   await guide.getByText('Main has a newer guide').waitFor()
   assert(await button('Submit for review').isEnabled())
   await fits()
   // A credential-bearing guide is flagged with its text withheld and no edit button.
   view={revision,secret:true,editable:true}
   await p.reload()
   await guide.getByText(/looks like it holds a credential/).waitFor()
   assert.equal(await guide.getByRole('button').count(),0)
   assert.equal(await guide.locator('pre').count(),0)
   // A missing file can be created.
   view={revision,missing:true,editable:true}
   await p.reload()
   await guide.getByText('No AGENTS.md on main yet.').waitFor()
   await button('Create guide').waitFor()
   // The shared dashboard is read-only.
   view={revision,withheld:true}
   await p.reload()
   await guide.getByText(/not shared/).waitFor()
   assert.equal(await guide.getByRole('button').count(),0)
   view={revision,text:'# Shared guide'}
   await p.reload()
   await guide.locator('pre').getByText('# Shared guide').waitFor()
   assert.equal(await guide.getByRole('button').count(),0)
   await fits()
   assert.deepEqual(errors,[])
   await p.close()
   console.log('Project guide passed at',width)
  }
 }finally{await browser.close()}
})()
