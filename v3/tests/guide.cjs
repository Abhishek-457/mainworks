// Run with Playwright installed and MW_URL pointed at a read-only pilot.
// Covers the collapsed parallel-changes explainer on Help Overview.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  for(const width of [1280,320]){
   const guide=await browser.newPage({viewport:{width,height:900}})
   const errors=[]
   guide.on('pageerror',e=>errors.push(e.message))
   guide.setDefaultTimeout(5000)
   await guide.goto(new URL('/help',process.env.MW_URL).href)
   const explain=guide.locator('details.explain')
   assert.equal(await explain.count(),1,'one explainer at '+width)
   assert.equal(await explain.evaluate(d=>d.open),false,'collapsed at '+width)
   await explain.getByText('How do parallel changes ship?',{exact:true}).click()
   assert(await explain.evaluate(d=>d.open),'expanded at '+width)
   const paragraphs=await explain.locator('p').all()
   assert(paragraphs.length>0)
   for(const p of paragraphs)assert(await p.isVisible(),'paragraph visible at '+width)
   const text=await explain.innerText()
   for(const want of ['build at the same time','tested and released together','tested on its own','lease is lost','interactive browser QA','Factory Work when shared'])assert(text.includes(want),want+' at '+width)
   const hero=await guide.locator('.hero').boundingBox(),box=await explain.boundingBox(),eras=await guide.locator('.eras').boundingBox()
   assert(hero.y+hero.height<=box.y+1 && box.y+box.height<=eras.y+1,'no overlap at '+width)
   assert(await guide.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'fits at '+width)
   assert.deepEqual(errors,[])
   await guide.close()
   console.log('Help Overview explainer passed at',width)
  }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
