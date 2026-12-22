const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const b=await chromium.launch({executablePath:'/usr/bin/chromium',chromiumSandbox:true})
 try{
  for(const [width,height] of [[1600,900],[390,844]]){
   const p=await b.newPage({viewport:{width,height}})
   const errors=[]
   p.on('pageerror',err=>errors.push(err))
   p.setDefaultTimeout(8000)
   await p.goto(process.argv[2])
   for(const id of [2,3,4,5]){
    await p.goto(process.argv[2]+'#'+id)
    const stage=p.locator('.slide.on .progression [aria-current=step]')
    await stage.waitFor()
    assert.equal(await stage.innerText().then(t=>t.replace(/\s/g,'')), '0'+(id-1)+['People','Pairing','Loops','Factory'][id-2])
    if(id<4)continue
    const diagram=p.locator('.slide.on .triggers')
    await diagram.waitFor()
    const cells=await diagram.locator('article').evaluateAll(items=>items.map(el=>el.getBoundingClientRect()))
    assert.equal(cells.length,6)
    for(let i=0;i<6;i+=2){
     assert(cells[i].right<cells[i+1].left)
     assert(Math.abs(cells[i].y+cells[i].height/2-cells[i+1].y-cells[i+1].height/2)<1)
    }
   }
   await p.goto(process.argv[2]+'#1')
   const v=p.locator('video')
   assert(await v.evaluate(e=>e.paused))
   await p.getByText(/watch film/i).first().click()
   await v.waitFor({state:'visible'})
   await p.waitForTimeout(550)
   console.log(width,await v.boundingBox())
   await v.evaluate(e=>{e.textTracks[0].mode='showing';return e.play()})
   await p.waitForFunction(()=>document.querySelector('video').currentTime>0.5)
   assert.equal(Math.round(await v.evaluate(e=>e.duration)),190)
   await p.waitForFunction(()=>document.querySelector('video').textTracks[0].cues?.length===43)
   for(const phrase of ['Give every engineer a software factory','For decades','working alongside AI agents','That’s a loop','give each loop a trigger','state machine','the factory connects those loops']){
    const cueTime=await v.evaluate((e,phrase)=>Array.from(e.textTracks[0].cues).find(c=>c.text.includes(phrase)).startTime, phrase)
    await v.evaluate((e,t)=>{e.currentTime=t},cueTime)
    await p.waitForFunction(({t,phrase})=>{
     const e=document.querySelector('video')
     return e.currentTime>t+.2 && e.textTracks[0].activeCues[0]?.text.includes(phrase)
    },{t:cueTime,phrase})
   }
   await p.evaluate(()=>document.activeElement.blur())
   await p.keyboard.press('ArrowLeft')
   await p.waitForTimeout(700)
   assert(await v.evaluate(e=>e.paused))
   assert.deepEqual(errors,[])
   await p.close()
  }
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
