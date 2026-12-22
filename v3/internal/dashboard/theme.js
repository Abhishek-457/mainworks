// Runs synchronously in <head> so the saved theme applies before first paint.
// Dark is the default. Storage can be blocked, so every access is guarded and
// the choice still holds for the current page.
;(()=>{
 const key='mainworks.theme',root=document.documentElement
 let chosen=null,button=null
 function read(){
  try{
   const saved=localStorage.getItem(key)
   if(saved==='light'||saved==='dark')return saved
  }catch{}
  return chosen||'dark'
 }
 function apply(theme){
  root.dataset.theme=theme
  if(!button)return
  const light=theme==='light'
  button.setAttribute('aria-pressed',String(light))
  button.title=light?'Switch to dark theme':'Switch to light theme'
  button.firstChild.textContent=light?'\u2600':'\u263e'
 }
 function mount(){
  const help=document.querySelector('header .help-link')
  if(!help||button)return
  button=document.createElement('button')
  button.type='button'
  button.className='theme-toggle'
  button.setAttribute('aria-label','Light theme')
  const icon=document.createElement('span')
  icon.setAttribute('aria-hidden','true')
  button.append(icon)
  button.onclick=()=>{
   chosen=root.dataset.theme==='light'?'dark':'light'
   try{localStorage.setItem(key,chosen)}catch{}
   apply(chosen)
  }
  help.before(button)
  apply(root.dataset.theme)
 }
 apply(read())
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount)
 else mount()
 addEventListener('storage',e=>{if(e.key===key||e.key===null)apply(read())})
 addEventListener('pageshow',()=>apply(read()))
})()
