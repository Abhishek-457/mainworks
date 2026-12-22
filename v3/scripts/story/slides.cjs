const {chromium}=require('playwright')
const fs=require('node:fs')
;(async()=>{
 const b=await chromium.launch({executablePath:'/usr/bin/chromium',chromiumSandbox:true})
 try{
  for(const [width,height] of [[1600,900],[390,844]]){
   const p=await b.newPage({viewport:{width,height},reducedMotion:'reduce'})
   await p.goto(process.argv[2])
   if(width===1600)await p.addStyleTag({content:'.nav,.download,.hint,.note{visibility:hidden} .film>p{font-size:0}.film>p:after{content:"Play the film in Slide Show view · 3 min 10 sec · AI narration";font-size:18px}'})
   const list=[]
   for(let n=1;n<=12;n++){
    await p.waitForTimeout(390)
    const s=p.locator('.slide.on')
    const text=await s.innerText({timeout:1500})
    if(list.some(x=>x.text===text)) break
    const movie=await s.locator('video').boundingBox({timeout:60}).catch(()=>null)
    const watch=await s.getByText(/watch film/i).first().boundingBox({timeout:60}).catch(()=>null)
    list.push({text,movie,watch})
    await p.screenshot({path:(width===1600?'slide-':'mobile-')+n+'.png'})
    await p.keyboard.press('ArrowRight')
   }
   if(width===1600)fs.writeFileSync('slides.json',JSON.stringify(list,null,2))
   console.log(width,list.length)
   await p.close()
  }
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
