// Run from the build folder containing scenes.json and voice.wav after narrate.py.
const {chromium}=require('playwright')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const fs=require('node:fs'), path=require('node:path')
const {pathToFileURL}=require('node:url')
const scenes=JSON.parse(fs.readFileSync('scenes.json'))
const fps=24
let duration=0,subs='WEBVTT\n\n'
const stamp=s=>new Date(s*1000).toISOString().slice(11,23)
for(const scene of scenes){
 scene.start=duration
 duration+=scene.length
 for(const cue of scene.cues){
  subs+=stamp(scene.start+cue.start)+' --> '+stamp(scene.start+cue.end+.15)+'\n'+cue.text+'\n\n'
 }
 scene.end=duration
}
fs.writeFileSync('story.vtt',subs)
async function main(){
 const browser=await chromium.launch({executablePath:'/usr/bin/chromium',chromiumSandbox:true})
 try{
  const make=async()=>{
   const page=await browser.newPage({viewport:{width:1600,height:900}})
   const errors=[]
   page.on('pageerror',e=>errors.push(e))
   await page.route(/^https?:/,r=>r.abort())
   await page.goto(pathToFileURL(path.join(__dirname,'movie.html')).href)
   await page.evaluate(()=>document.fonts.ready)
   return async(i,p,blend=1)=>{
    await page.evaluate(args=>window.renderScene(...args),[i,p,blend])
    if(errors.length)throw errors[0]
    return page.screenshot({type:'jpeg',quality:94})
   }
  }
  if(process.argv.includes('--preview')){
   const shot=await make()
   for(const i of scenes.keys())fs.writeFileSync('scene-'+String(i).padStart(2,'0')+'.jpg',await shot(i,.79))
   return
  }
  const pages=await Promise.all(Array.from({length:6},make))
  const enc=spawn('ffmpeg',['-v','error','-y','-f','image2pipe','-framerate',String(fps),'-vcodec','mjpeg','-i','-','-i','voice.wav','-i','story.vtt','-map','0:v','-map','1:a','-map','2:s','-af','loudnorm=I=-16:TP=-1.5:LRA=11','-c:v','libx264','-threads','4','-crf','16','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-b:a','160k','-c:s','mov_text','-metadata:s:s:0','language=eng','-movflags','+faststart','story.mp4'],{stdio:['pipe','inherit','inherit']})
  const done=once(enc,'exit')
  const count=Math.ceil(duration*fps)
  for(let f=0;f<count;f+=pages.length){
   const frames=await Promise.all(pages.slice(0,count-f).map((shot,k)=>{
    const time=(f+k)/fps,i=scenes.findIndex(s=>time<s.end),s=scenes[i]
    return shot(i,(time-s.start)/s.length,Math.min(1,(time-s.start)/.55))
   }))
   for(const frame of frames)if(!enc.stdin.write(frame))await once(enc.stdin,'drain')
   if(f%120===0)console.log(f,count)
  }
  enc.stdin.end()
  if((await done)[0])throw Error('Video encoding failed')
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
