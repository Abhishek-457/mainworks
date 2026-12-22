// Record the reader walkthrough separately from unmodified QA evidence.
// Pass the Help page URL and an output .webm path.
const {chromium}=require('playwright')
const fs=require('node:fs/promises')
const os=require('node:os')
const path=require('node:path')
async function record(url,out){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mw-tour-'))
 const browser=await chromium.launch({chromiumSandbox:true})
 try{
  const viewport={width:1280,height:800}
  const context=await browser.newContext({viewport,recordVideo:{dir,size:viewport}})
  const p=await context.newPage()
  const video=p.video()
  await p.goto(url)
  await p.getByText('Where is state kept?',{exact:true}).waitFor({state:'attached'})
  await p.addStyleTag({content:`
   #tour{position:fixed;bottom:0;left:0;right:0;z-index:99999;display:flex;gap:22px;align-items:center;background:#07131c;border-top:2px solid #74edce;padding:22px 40px;font:500 22px/1.45 system-ui;color:white}
   #tour b{font:700 16px monospace;letter-spacing:1px;color:#7af2d0;white-space:nowrap}
   .focus-tour{outline:3px solid #7af2d0!important;outline-offset:-3px;background-color:#183d38!important}
   .eras article{transition:background-color .25s}
   body{padding-bottom:360px}
  `})
  await p.evaluate(()=>{const bar=document.createElement('div');bar.id='tour';document.body.append(bar)})
  async function show(title,caption,focus,section,seconds){
   await p.evaluate(({title,caption,focus,section})=>{
    const label=document.createElement('b')
    label.textContent=title
    document.querySelector('#tour').replaceChildren(label,caption)
    document.querySelectorAll('.focus-tour').forEach(el=>el.classList.remove('focus-tour'))
    if(focus)document.querySelectorAll(focus).forEach(el=>el.classList.add('focus-tour'))
    if(section)window.scrollTo({top:document.querySelector(section).getBoundingClientRect().top+scrollY-110,behavior:'smooth'})
   },{title,caption,focus,section})
   await p.waitForTimeout(seconds*1000)
  }
  await show('MAINWORKS','You set the goal. Mainworks tracks each change from the first commit to the live app.',null,null,5)
  await show('PRE-AI','People write the code, review it and test it. The project manager follows up.','.eras article:nth-of-type(1)','.eras',6)
  await show('TODAY','AI agents write code in parallel. People still coordinate the next steps.','.eras article:nth-of-type(2)',null,6)
  await show('FACTORY','AI agents build and review. The Coordinator assigns each step as checks finish.','.eras article:nth-of-type(3)',null,6)
  await show('STATE','Where did the change get to? The Ledger keeps the answer in one place.','.eras footer, .tasks b:last-child',null,5)
  const help=p.getByRole('button',{name:'Where does Mainworks keep state?'})
  await show('STATE MACHINE','Follow one change through testing, code review and validation.','.journey span:nth-child(-n+4)','.lifecycle',6)
  await help.click()
  await p.getByRole('tooltip').waitFor()
  await show('THE LEDGER','If work stops, the next worker can see the last step and its results.',null,null,6)
  await p.keyboard.press('Escape')
  await p.mouse.move(5,5)
  await p.locator('.lifecycle h2').click({position:{x:10,y:10}})
  await show('REWORK','A hidden download button fails QA. The Builder gets the finding and fixes the same change.','.journey strong,.journey span:first-child',null,7)
  await show('LIVE','After the fix passes, Mainworks merges, deploys and checks the running app.','.journey span:nth-child(n+5)',null,6)
  await show('YOUR ROLE','You control goals, accounts and budget. Each role gets only the access it needs.','.access','.access',6)
  await context.close()
  await video.saveAs(out)
 }finally{await browser.close();await fs.rm(dir,{recursive:true,force:true})}
}
record(process.argv[2],process.argv[3]).catch(e=>{console.error(e);process.exitCode=1})
