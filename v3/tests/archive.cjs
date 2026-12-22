// Run against mw serve with the actual export in MW_CASE_ARCHIVE. No mocked responses.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
const {cases}=JSON.parse(require('node:fs').readFileSync(process.env.MW_CASE_ARCHIVE))
;(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROMIUM})
 try{
  const page=await b.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(new URL('/product/quality',process.env.MW_URL).href)
  const res=await page.request.get(new URL('/api/case-archive',process.env.MW_URL).href)
  assert.equal(res.status(),200)
  const {Cases}=await res.json()
  assert.deepEqual(Cases.map(c=>[c.ID,c.Result,c.Flaky,c.Target,c.PassRate]),
    cases.map(c=>[c.id,c.result||'',c.flaky||false,c.target||'',c.passRate??null]))
  const e2e=cases.filter(c=>c.target)
  await page.locator('#archive').waitFor()
  const scope=page.getByLabel('Case type')
  assert.equal(await scope.inputValue(),'E2E')
  await page.waitForFunction(()=>document.querySelector('#sync').textContent.startsWith('Updated'))
  assert(await page.locator('#current-cases').isHidden())
  assert.equal(await page.locator('#archive tbody').count(),Math.min(40,e2e.length))
  await page.getByText('1–'+Math.min(40,e2e.length)+' of '+(e2e.length)).waitFor()
  await scope.selectOption({label:'All cases'})
  await page.getByText('1–'+Math.min(40,cases.length)+' of '+(cases.length)).waitFor()
  await scope.selectOption({label:'E2E'})
  const expected=e2e.find(c=>c.id===(process.argv[2]||'account-availability-one-authority'))
  assert(expected,'Supply an expected repository E2E case ID from this snapshot')
  const verdict=({pass:'Passed',fail:'Failed',skipped:'Skipped'})[expected.result]
  assert(verdict,'Expected a recorded case verdict')
  const search=page.getByLabel('Search tests and checks')
  await search.fill(expected.id)

  const row=page.locator('.results tbody').filter({hasText:expected.id}).first()
  await row.locator('button').click()
  assert((await row.innerText()).includes(expected.id))
  assert((await row.locator('tr').first().innerText()).includes(verdict))
  await search.clear()
  console.log('Verified E2E case',expected.id,verdict)
  for(const [label,match] of [['Failing',c=>c.result==='fail'],['Flaky',c=>c.flaky],['Required',c=>c.required]]){
   await page.getByLabel('Case result').selectOption({label})
   const filtered=e2e.filter(match)
   await page.getByText((filtered.length?'1–'+Math.min(40,filtered.length)+' of '+filtered.length:'0 of 0'),{exact:true}).waitFor()
   if(filtered.length)assert((await page.locator('.results button').first().textContent()).startsWith(filtered[0].title||filtered[0].id))
  }
  console.log('Checked exported cases through HTTP and browser',cases.length)
 }finally{await b.close()}
})()
