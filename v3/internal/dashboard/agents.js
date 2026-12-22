// Shared header. Shows the public project label beside Mainworks and links
// Agents to the Factory Agents tab, the only agent view. Private health
// records stay with mw agents on the Coordinator.
;(()=>{
 function el(tag,text,cls){
  const n=document.createElement(tag)
  if(cls)n.className=cls
  if(text!=null)n.textContent=text
  return n
 }
 function read(){
  return fetch('/api/project',{cache:'no-store',signal:AbortSignal.timeout(5000)})
   .then(r=>{if(!r.ok)throw Error('unavailable');return r.json()})
   .catch(()=>null)
 }
 function mount(){
  const brand=document.querySelector('header .brand'),help=document.querySelector('header .help-link')
  if(!brand||!help||document.getElementById('project-name'))return
  const name=el('span','','project-name')
  name.id='project-name'
  name.title='Active project'
  const line=brand.querySelector('.brand-line')||brand,text=brand.querySelector('.brand-text')||brand
  line.append(name)
  const engine=el('span','','engine-version')
  engine.id='engine-version'
  text.append(engine)
  const open=el('a','Agents','agents-link')
  open.href='/factory?tab=agents'
  const mark=()=>{
   const here=location.pathname==='/factory'&&new URLSearchParams(location.search).get('tab')==='agents'
   if(here)open.setAttribute('aria-current','page')
   else open.removeAttribute('aria-current')
  }
  mark()
  addEventListener('popstate',mark)
  help.before(open)
  read().then(d=>{name.textContent=d?.name||'Project'})
  fetch('/api/version',{cache:'no-store',signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.json():null).catch(()=>null).then(v=>showVersion(engine,v))
 }
 // Version, short revision and last update of the running process. The
 // server reads install metadata once at startup and never sends paths.
 function showVersion(box,v){
  if(!v||typeof v.version!=='string'||!/^[0-9A-Za-z.+-]{1,40}$/.test(v.version)){box.textContent='Version unknown';box.title='Version information unavailable';return}
  const rev=/^[0-9a-f]{7,64}$/.test(v.revision||'')?v.revision.slice(0,7):''
  const at=Date.parse(v.updated),known=!Number.isNaN(at)&&['activated','binary'].includes(v.updated_source)
  const source=known?v.updated_source:'unknown',day=new Date(at)
  const short=known?day.toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'',full=known?day.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}):''
  box.textContent=['v'+v.version,rev,{activated:'Updated '+short,binary:'Binary date '+short,unknown:'Update unknown'}[source]].filter(Boolean).join(' \u00b7 ')
  box.title=['Mainworks '+v.version,rev?'Revision '+v.revision:'Revision unknown',{activated:'Activated '+full+' local time',binary:'File last changed '+full+'. The installation date is unknown',unknown:'Last update unknown'}[source]].join('. ')
 }
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount)
 else mount()
})()
