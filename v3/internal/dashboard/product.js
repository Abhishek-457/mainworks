// Work numbers are explicit project links. The ledger's feature number
// identifies a Mainworks design decision, not a product capability.
// Imported V2 history is read-only. Only explicit ArchiveKeys link it to a feature.
let workArchive
const archiveURL='/factory?tab=work&source=archive'
// User flows pass only on Validator receipts for explicitly linked V3 work.
// One receipt must name every required proof for the item's current revision
// in that environment. Stages, browser suites and readiness checks never count.
const flowStates={pass:'Passed',missing:'Result missing',failed:'Latest check failed',stale:'Stale',untested:'Untested',
 unavailable:'Linked items missing',unlinked:'No work linked',undefined:'No verification check linked',loading:'Evidence not loaded'}
function latestValidation(events,id,env){
 let latest=null
 for(const e of events||[]){
  if(e.work_id!==id)continue
  if(e.action==='base-moved'||(e.action==='passed'&&['queued','review'].includes(e.stage))){latest=null;continue}
  if(e.actor!=='Validator'||!['passed','failed'].includes(e.action))continue
  const at=e.evidence?.environment||e.environment||(['released','live'].includes(e.stage)?'live':'candidate')
  if(at===env)latest=e
 }
 return latest
}
function flowResult(f,flow,work,events,env){
 const proofs=[...new Set(flow.Proofs||[])],ids=[...new Set(f.WorkIDs||[])]
 if(!proofs.length)return {state:'undefined'}
 if(!ids.length)return {state:'unlinked'}
 if(!work)return {state:'loading'}
 const items=new Map(work.map(w=>[w.id,w])),rank=Object.keys(flowStates).reverse()
 let best={state:'unavailable'}
 for(const id of ids){
  const w=items.get(id)
  if(!w)continue
  const e=latestValidation(events,id,env),evidence=e?.evidence
  let r
  if(!e)r={state:'untested',w}
  else if(e.action!=='passed')r={state:'failed',w,e,revision:evidence?.revision||''}
  else if(evidence?.environment!==env||!evidence.revision||!evidence.passed||typeof evidence.passed!=='object')r={state:'missing',w,e,revision:evidence?.revision||'',missing:proofs}
  else if(evidence.revision!==w.candidate)r={state:'stale',w,e,revision:evidence.revision}
  else{
   const missing=proofs.filter(p=>!Object.hasOwn(evidence.passed,p))
   r={state:missing.length?'missing':'pass',w,e,revision:evidence.revision,missing}
  }
  if(rank.indexOf(r.state)>rank.indexOf(best.state))best=r
 }
 return best
}
function flowLine(env,r){
 const parts=[env==='live'?'Live':'Candidate',flowStates[r.state]]
 if(r.w)parts.push('#'+r.w.id)
 if(r.revision)parts.push('Revision '+r.revision.slice(0,9))
 if(r.w?.candidate&&r.revision!==r.w.candidate)parts.push('Current '+r.w.candidate.slice(0,9))
 if(r.missing?.length)parts.push('Needs '+r.missing.join(', '))
 return parts.join(' · ')
}
function projectReport(root,work,shipped,within,events){
 if(page==='product/guide')return
 const config=JSON.parse($('project-map').textContent)
 const features=config.FeatureMap||[]
 let nodes=config.ProductArchitecture||[],fromMain=false
 const items=new Map((work||[]).map(w=>[w.id,w]))
 const archive=workArchive?.Work||[],byKey=new Map(archive.map(w=>[w.Key,w]))
 const migrated=page==='product'&&archive.length>0
 const record=w=>link('#'+w.id+' · '+w.title,'/factory?work='+w.id+'#detail')
 const openIDs=new Set(Array.from(document.querySelectorAll('#report details[open]'),d=>d.id))
 function details(id,title){
  const box=el('details')
  box.id=id
  box.open=openIDs.has(id)
  box.append(el('summary',title))
  return box
 }
 function related(entry,id){
  const ids=[...new Set(entry.WorkIDs)]
  if(!ids.length){
   if(migrated)return null
   const hint=page!=='product/architecture'?'To link V3 work, add its numbers to workIDs for this feature in the project map.'
    :fromMain?'To link V3 work, add this component under architectureWorkIDs in the project map and restart the dashboard.'
    :'To link V3 work, add its numbers to workIDs for this component in the project map.'
   const box=el('div')
   box.append(el('p','No linked work','meta'),el('p',hint,'meta'))
   return box
  }
  if(!work)return el('p',$('warning').hidden?'Reading linked work…':'Linked work unavailable','meta link-status')
  const verified=ids.filter(n=>items.get(n)?.stage==='live').length
  const unknown=ids.filter(n=>!items.has(n)).length
  const summary=verified+' / '+ids.length+' linked changes verified'
  const box=details(id,summary+(unknown?' · '+unknown+' unavailable':''))
  if(page==='product/architecture')ids.sort((a,b)=>(Date.parse(items.get(b)?.updated_at)||0)-(Date.parse(items.get(a)?.updated_at)||0))
  for(const n of ids){
   const w=items.get(n),row=el('div',null,'row entry')
   if(w&&page==='product/architecture'&&w.updated_at)row.append(el('time',new Date(w.updated_at).toLocaleDateString(),'meta'))
   if(w)row.append(record(w),el('small',w.stage==='live'?'Verified':stageLabel(w.stage)))
   else row.append(el('span','#'+n+' unavailable','meta'))
   box.append(row)
  }
  return box
 }
 function resource(title,value){
  if(!value)return null
  try{
   const url=new URL(value,location.origin)
   if(!['https:','http:'].includes(url.protocol)||url.username||url.password)return null
   const a=link(title+' ↗',url.href)
   a.target='_blank'
   a.rel='noopener noreferrer'
   return a
  }catch{return null}
 }
 function imported(f,i){
  const keys=[...new Set((f.ArchiveKeys||[]).filter(k=>/^GY-[0-9]+$/.test(k)))]
  if(!keys.length)return null
  if(workArchive===undefined)return el('p','Reading imported history…','meta')
  if(workArchive===null)return el('p','Imported history unavailable','meta')
  if(!workArchive.TakenAt)return el('p','No imported snapshot configured','meta')
  const missing=keys.filter(k=>!byKey.has(k)).length
  const box=details('imported-'+i,(keys.length-missing)+' / '+keys.length+' imported records matched'+(missing?' · '+missing+' not in snapshot':''))
  for(const k of keys){
   const w=byKey.get(k),row=el('div',null,'row entry')
   if(w)row.append(link(k+' · '+w.Title,archiveURL+'&work='+k+'#detail'),el('small','Original stage · '+(w.Stage||'Unknown')))
   else row.append(el('span',k+' · Not in snapshot','meta'))
   box.append(row)
  }
  return box
 }
 const proofLabel=name=>Object.hasOwn(config.ProofNames||{},name)?config.ProofNames[name]:name
 function flowList(f,i){
  const flows=f.Flows||[]
  if(!flows.length){
   // Operational checks are not user journeys, so a missing flow is expected.
   if(f.Kind==='operational')return null
   const box=el('div')
   box.append(el('p','No user flows defined','meta'),el('p','To add a flow, list it under flows for this feature in the project map with ordered steps, the expected result and proof names, then restart the dashboard.','meta'))
   return box
  }
  const box=el('div',null,'flows')
  box.append(el('h3','User flows · '+flows.length))
  flows.forEach((flow,j)=>{
   const proofs=[...new Set(flow.Proofs||[])]
   const results=['candidate','live'].map(env=>[env,flowResult(f,flow,work,events,env)])
   const item=details('flow-'+i+'-'+j,flow.Name)
   const passed=results.every(([,r])=>r.state==='pass')
   const shared=results[0][1].state===results[1][1].state?results[0][1].state:null
   const summary=shared==='missing'?'No matching result for candidate or live':
    shared==='undefined'?'No verification check linked':
    results.map(([env,r])=>(env==='live'?'Live ':'Candidate ')+flowStates[r.state]).join(' · ')
   item.firstChild.append(el('span',' · '+summary,passed?'meta':'warn'))
   const steps=el('ol')
   for(const step of flow.Steps||[])steps.append(el('li',step))
   item.append(steps.children.length?steps:el('p','No steps listed','meta'),el('p','Expected · '+(flow.Expected||'Not described')),
    el('p',proofs.length?'Required checks · '+proofs.map(proofLabel).join(' · '):
     'The project map lists this flow without a check to confirm it before release or on the live site.','meta'))
   if(shared==='missing')item.append(el('p','The recorded checks do not confirm this flow. A successful deployment alone cannot verify these steps.','meta'))
   for(const test of flow.Tests||[])item.append(el('p','Planned test · '+[test.Scenario,test.Path].filter(Boolean).join(' · '),'meta'))
   if(shared==='undefined'){box.append(item);return}
   for(const [env,r] of results){
    const row=el('div',null,'entry')
    row.append(el('div',flowLine(env,r),r.state==='pass'?'':'warn'))
    if(r.state==='pass')for(const name of proofs)row.append(el('p',proofLabel(name)+' · '+(r.e.evidence.passed[name]||'Observation not shared')))
    if(r.w)row.append(link('Open #'+r.w.id+' · '+r.w.title,'/factory?work='+r.w.id+'#detail'))
    item.append(row)
   }
   box.append(item)
  })
  return box
 }
 if(page==='product'){
  if(features.length){
   const featureCard=(f,i)=>{
    const card=el('article'),head=el('div',null,'route')
    card.id='feature-'+i
    head.append(el('h2',f.Name))
    head.append(el('code',f.URL||'No route configured'))
    card.append(head)
    const links=[resource('Open feature',f.DemoURL),resource('View screenshot',f.ScreenshotURL)].filter(Boolean)
    if(links.length){
     const bar=el('div',null,'row')
     bar.append(...links)
     card.append(bar)
    }
    for(const node of [related(f,'changes-'+i),imported(f,i),flowList(f,i)])if(node)card.append(node)
    if(f.Traps?.length){
     const notes=details('notes-'+i,'Testing notes')
     for(const text of f.Traps)notes.append(el('p',text))
     card.append(notes)
    }
    return card
   }
   // User journeys come first. Operational checks keep their map index, so IDs and links stay stable.
   const entries=features.map((f,i)=>[f,i])
   const users=entries.filter(([f])=>f.Kind!=='operational'),operational=entries.filter(([f])=>f.Kind==='operational')
   if(users.length){
    const grid=el('div',null,'capabilities')
    for(const [f,i] of users)grid.append(featureCard(f,i))
    root.append(grid)
   }else root.append(el('p','No user features mapped. Add featureMap entries without kind for the journeys people follow.','meta'))
   if(operational.length){
    const box=details('operational-checks','Operational checks · '+operational.length)
    box.classList.add('panel','operational')
    box.append(el('p','Service and deployment checks, listed apart from user journeys. A route shows where to look, not that a check passed. Only validator receipts on linked work count.','meta'))
    const grid=el('div',null,'capabilities')
    for(const [f,i] of operational)grid.append(featureCard(f,i))
    box.append(grid)
    root.append(box)
   }
  }else root.append(el('p','No project feature map configured.'))
  if(migrated){
   const box=panel('Imported work · '+archive.length,'Browse imported work',archiveURL),stages=new Map()
   box.id='imported-work'
   for(const w of archive)stages.set(w.Stage||'Unknown',(stages.get(w.Stage||'Unknown')||0)+1)
   const counts=[...stages].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([s,n])=>s+' '+n)
   box.append(el('p','Original stages · '+counts.join(' · ')),el('p','V2 snapshot · '+time(workArchive.TakenAt)+' · Read-only history. Imported records never count as V3 live checks.','meta'))
   root.append(box)
  }
  if(!work)return
  const recent=panel('Recently verified changes','Release history','/releases')
  const passed=work.filter(w=>w.stage==='live').sort((a,b)=>b.live-a.live)
  for(const w of passed.slice(0,5)){
   const row=el('div',null,'row entry')
   row.append(record(w),el('span',time(w.live),'meta'))
   recent.append(row)
  }
  if(!passed.length)recent.append(el('p',migrated?'No V3 live checks since migration. The snapshot from '+time(workArchive.TakenAt)+' is history only.':'No live checks recorded yet.'))
  root.append(recent)
  return
 }
 if(page==='product/architecture'){
  const manual=nodes.length>0,generated=generatedMap?.Status==='ok'?generatedMap:null
  if(!manual&&generated){
   fromMain=true
   nodes=(generated.Components||[]).map(c=>({Name:c.Name,DependsOn:c.DependsOn||[],WorkIDs:c.WorkIDs||[]}))
  }
  if(!nodes.length){
   root.append(el('p',architectureEmpty(generatedMap)))
   return
  }
  const source=manual?'Source · Project map':'Source · Generated from main · '+generated.Revision.slice(0,7)+(generated.GeneratedAt?' · '+time(generated.GeneratedAt):'')
  const selected=nodes.find(n=>'#component-'+encodeURIComponent(n.Name)===location.hash)||nodes[0]
  const linked=n=>[...new Set(n.WorkIDs)].map(id=>items.get(id)).filter(Boolean)
  const component=n=>{
   const a=link(n.Name,'#component-'+encodeURIComponent(n.Name))
   const changes=linked(n)
   const attention=changes.filter(w=>w.stage==='rework'||w.wait==='parked'||w.wait==='held').length
   const assigned=changes.filter(w=>w.wait==='assigned').length
   if(attention)a.append(el('span',' · '+attention+' need attention','warn'))
   if(assigned)a.append(el('span',' · '+assigned+' assigned'))
   return a
  }
  const choices=el('div',null,'components')
  choices.id='component-list'
  for(const n of nodes){
   const a=component(n)
   if(n===selected)a.setAttribute('aria-current','true')
   choices.append(a)
  }
  const diagram=el('div',null,'connections')
  function column(title,list,unknown=[]){
   const box=el('div')
   box.id=title==='Used by'?'parents':'dependencies'
   box.append(el('small',title))
   if(!list.length&&!unknown.length){
    const used=title==='Used by'
    box.append(el('p','None mapped','meta'),el('p',fromMain
     ?(used?'Nothing at main uses this component. Select another component above to explore.':'Uses no other component at main. Select another component above to explore.')
     :(used?'To map a caller, add this name to the dependsOn of another component in the project map.':'To map what this uses, list component names in its dependsOn in the project map.'),'meta'))
   }
   for(const n of list)box.append(component(n))
   for(const name of unknown)box.append(el('div',name+' · Unmapped','warn'))
   return box
  }
  const center=el('div',null,'component')
  const heading=el('h2',selected.Name)
  heading.id='selected-component'
  heading.tabIndex=-1
  center.append(heading)
  if(selected.Description)center.append(el('p',selected.Description))
  const missing=(selected.DependsOn||[]).filter(name=>!nodes.some(n=>n.Name===name))
  diagram.append(column('Used by',nodes.filter(n=>n.DependsOn?.includes(selected.Name))),
   el('span','→'),center,el('span','→'),column('Depends on',nodes.filter(n=>selected.DependsOn?.includes(n.Name)),missing))
  const box=panel('Project dependencies')
  box.append(el('p',source,'meta'),choices,diagram)
  // Walk toward callers. A component may be reachable through multiple paths.
  const seen=new Set([selected.Name])
  let layer=[selected],distance=0
  while(layer.length){
   const names=new Set(layer.map(n=>n.Name))
   layer=nodes.filter(n=>!seen.has(n.Name)&&n.DependsOn?.some(name=>names.has(name)))
   for(const n of layer)seen.add(n.Name)
   if(++distance>1&&layer.length){
    const row=el('div',null,'components indirect')
    row.append(el('small','Indirect callers · '+distance+' hops'))
    for(const n of layer)row.append(component(n))
    box.append(row)
   }
  }
  const changes=linked(selected)
  if(work&&changes.length){
   const active=changes.filter(w=>!['live','archived'].includes(w.stage))
   const verified=changes.filter(w=>w.stage==='live')
   const checks=new Set(changes.flatMap(w=>w.proofs||[]))
   const signals=el('div',null,'map-signals')
   for(const [label,value] of [['Unfinished',active.length],['Passed live check',verified.length],['Required checks',checks.size||'None listed']]){
    const cell=el('div')
    cell.append(el('small',label),el('strong',value))
    signals.append(cell)
   }
   box.append(signals)
   if(checks.size){
    const proofList=details('checks-'+nodes.indexOf(selected),'Required checks across linked work')
    for(const key of checks)proofList.append(el('div',config.ProofNames?.[key]||key,'entry'))
    box.append(proofList)
   }
   for(const w of active){
    const row=el('div',null,'row entry')
    row.append(record(w),el('span',stageLabel(w.stage),w.stage==='rework'?'warn':'meta'))
    box.append(row)
   }
  }
  box.append(related(selected,'component-work-'+nodes.indexOf(selected)))
  root.append(box)
  return
 }
 const current=panel('Failed or interrupted · Now')
 const checks=panel('Validation history · '+period)
 let failed=0,verified=0,passed=0,interrupted=0
 const outcomes={passed:'Passed',failed:'Failed',retry:'Interrupted',recovered:'Interrupted · Reassigned'}
 const check=e=>['Validator','Test Runner'].includes(e.actor)&&Object.hasOwn(outcomes,e.action)
 for(const w of [...work].sort((a,b)=>Date.parse(b.updated_at)-Date.parse(a.updated_at))){
  const last=w.history.at(-1)
  const expired=['Validator','Test Runner'].includes(w.owner)&&Date.parse(w.expires)<=Date.now()
  if(expired&&!['live','archived','held'].includes(w.stage)){
   const row=el('div',null,'row entry')
   row.append(record(w),el('span',w.note||'Assignment expired. Awaiting recovery.','warn'))
   current.append(row)
  }else if(last&&check(last)&&last.stage===w.stage&&!w.owner&&['failed','retry'].includes(last.action)
     &&!['live','archived','held'].includes(w.stage)){
   const row=el('div',null,'row entry')
   row.append(record(w),el('span',recordedRole(last)+' · '+outcomes[last.action]+' · '+time(last.ms),'warn'))
   current.append(row)
  }
  const history=w.history.filter(e=>within(e.ms)&&check(e))
  if(!history.length)continue
  const failures=history.filter(e=>e.action==='failed').length
  const box=details('checks-'+w.id,'#'+w.id+' · '+w.title+' · '+quantity(history.length,'attempt'))
  if(failures)box.firstChild.append(el('span',' · '+failures+' failed'+(w.stage==='live'?' · Now live':''),'warn'))
  if(w.proofs?.length)box.append(el('p','Required observations · '+w.proofs.join(' · ')))
  for(const e of history.reverse()){
   const row=el('div',null,'row entry')
   const live=e.environment==='live'||e.stage==='released'||e.stage==='live'
   const kind=e.actor==='Test Runner'?'Automated tests':live?'Live validation':'Candidate validation'
   if(e.action==='failed')failed++
   else if(e.action!=='passed')interrupted++
   else if(e.actor==='Test Runner')passed++
   else if(!live)verified++
   row.append(el('span',kind),el('span',time(e.ms),'meta'),el('small',outcomes[e.action],e.action==='passed'?'':'warn'))
   if(e.summary)row.append(el('span',e.summary))
   qaEvidence(row,e)
   if(e.screenshot?.startsWith('/screenshots/'))row.append(screenshotThumb(e.screenshot))
   if(e.screenshot)row.append(link('View screenshot ↗',e.screenshot))
   box.append(row)
  }
  box.append(record(w))
  checks.append(box)
 }
 root.append(stats(['Automated runs passed',passed],['Pre-merge validations passed',verified],['Live checks passed',shipped.length],['Failed attempts',failed,interrupted+' interrupted separately']))
 if(current.children.length>1)root.append(current)
 if(checks.children.length===1)checks.append(el('p','No test or validation attempts recorded in this window.'))
 root.append(checks,el('p','Code coverage and per-step recordings are unavailable in this ledger.','meta'))
}
function screenshotThumb(src){
 const a=document.createElement('a'),img=document.createElement('img')
 img.className='shot'
 img.loading='lazy'
 img.alt=''
 img.src=a.href=src
 a.tabIndex=-1
 a.setAttribute('aria-hidden','true')
 a.append(img)
 return a
}
function showMap(){
 if(snapshot)report(...snapshot)
 else{
  const root=document.createDocumentFragment(),host=$('report')
  const key=n=>[n.closest('[id]')?.id,n.tagName,n.getAttribute('href')].join('|')
  const focus=host.contains(document.activeElement)?key(document.activeElement):null
  projectReport(root,null)
  host.replaceChildren(root)
  if(focus)Array.from(host.querySelectorAll('a,summary')).find(n=>key(n)===focus)?.focus({preventScroll:true})
 }
}
// The generated map is reread on each refresh, so a new main appears without a restart.
let generatedMap,generatedText
function loadArchitecture(){
 fetch('/api/architecture',{cache:'no-store',signal:AbortSignal.timeout(8000)})
  .then(r=>{if(!r.ok)throw Error();return r.json()})
  .then(d=>d&&typeof d==='object'?JSON.stringify(d):'null',()=>generatedText??'null')
  .then(text=>{
   if(text===generatedText)return
   generatedText=text
   generatedMap=JSON.parse(text)
   showMap()
  })
}
function architectureEmpty(map){
 const run=' Run v3/scripts/export-architecture.mjs from a trusted Mainworks checkout, as described under Generate the component map from main in the operations guide.'
 if(map===undefined)return 'Reading component map…'
 if(map===null)return 'Component map unavailable. Check that the dashboard is running, then reload this page.'
 return ({
  none:'No component map configured for this project. Add productArchitecture to the project map, or set MW_ARCHITECTURE_MAP on the dashboard and generate the map from main.'+run,
  missing:'The component map has not been generated yet.'+run,
  mismatch:'The generated component map belongs to another project. Regenerate it with MW_PROJECT naming this project file.'+run,
  unreadable:'The generated component map exists but the dashboard cannot read it. Check that the dashboard account can read the file (owner and mode), then refresh.',
  invalid:'The generated component map could not be parsed. Regenerate it with --force.'+run,
  ok:'No components were found at main '+String(map.Revision||'').slice(0,7)+'. Check that main holds the project source, then rerun v3/scripts/export-architecture.mjs with --force.'
 })[map.Status]||'No component map configured for this project. Add productArchitecture to the project map.'
}
function loadWorkArchive(){
 fetch('/api/work-archive',{signal:AbortSignal.timeout(8000)})
  .then(r=>{if(!r.ok)throw Error();return r.json()})
  .then(d=>{workArchive={TakenAt:d?.TakenAt||'',Work:Array.isArray(d?.Work)?d.Work:[]}},()=>{workArchive=null})
  .then(showMap)
}
window.addEventListener('hashchange',()=>{
 if(page==='product/architecture'){
  showMap()
  $('selected-component')?.focus()
 }
})

// These controls stay mounted while the ledger refreshes.
let paginateChecks,showCases=()=>{},importedMatches=[],checkOffset=0,linkedCheck='',checking=false
function revealCheck(){
 if(!linkedCheck)return
 const item=$(linkedCheck)
 if(!item)return
 linkedCheck=''
 item.open=true
 item.querySelector('summary').focus({preventScroll:true})
 item.scrollIntoView({block:'start'})
}

function productHelp(){
 const topics={
  product:[
   ['Feature links','Open feature launches the demo in a new tab. View screenshot shows a saved image that may be older than the demo.'],
   ['Verified changes','The fraction shows how many linked changes passed live checks. The total includes unavailable items. It doesn’t tell you how much of the feature was tested.'],
   ['Imported history','These older V2 records are here for reference. You can’t edit them, and they don’t count toward verified or live totals.'],
   ['User flows','Open a flow to see the steps and expected result. A pass requires one check to confirm every required result for the same current version in that environment.']
  ],
  'product/architecture':[
   ['Follow a dependency','Arrows point to the components each part uses. Select a name to follow the next connection.'],
   ['Change impact','“Used by” lists components that depend on this one directly. Other components may rely on it through them. Check both before making changes.'],
   ['Linked work','See related work available in this project. Assigned means a worker has the item. Each required check name counts once.'],
   ['Map scope','Unmapped means a component is mentioned but has no entry. None mapped means no connections are listed in that direction. The source shows where the map came from.']
  ],
  'product/quality':[
   ['How attempts count','One automated run counts as one attempt, even if it runs many tests. Retrying the same change adds another attempt.'],
   ['Pre-merge vs live','Mainworks checks a proposed change before it joins main and checks the installed version again. Expand the change to compare results.'],
   ['Failures & interruptions','A failure stays in the history after a fix. An interrupted check gave no result. Current issues appear in every time window.'],
   ['Grouping','Group imported cases by feature or user flow with the select beside the search. Only caseIDs in the project map create case groups, and a flow with declared tests shows its plan in both grouped modes, even beside imported cases. A shared case appears in every journey, so the row count can exceed the unique total, which the status line keeps. Groups follow the same pager as the flat list.'],
   ['Feature flows','Compare how each user flow worked before release and on the live app. Open Product → Features to see the steps and any missing evidence.']
  ],
  releases:[
   ['Which version is running?','The header shows the Mainworks version. The project version here is the last one to pass live checks. A newer version may already be running.'],
   ['Release timeline','See when each change joined main, was installed and passed live checks. The time filter applies only to past events.']
  ],
  'product/guide':[
   ['Approved guide','This is the AGENTS.md file from the main branch at the version shown. Pending edits appear only after they merge.'],
   ['Edits and sharing','Only the private operator can propose edits. Preview and submit to start tests and review. The read-only view shows only versions the operator approved.']
  ]
 }
 const bar=el('div',null,'explain')
 for(const [label,text] of topics[page]){
  const item=el('span',label)
  item.append(help(label,text))
  bar.append(item)
 }
 $('period').before(bar)
 if(page!=='product/quality')return
 const catalog=panel('Test cases')
 catalog.id='catalog'
 catalog.querySelector('h2').append(help('About project checks','Search requirements, browser tests and imported cases. Results reflect the date shown. Check Releases to see whether the current version passed.'))
 const current=el('table')
 current.setAttribute('aria-label','Current checks')
 current.id='current-cases'
 const archive=el('div','Loading test cases…')
 const container=el('div')
 container.id='case-list'
 container.append(archive)
 const controls=el('div',null,'row')
 controls.id='case-controls'
 controls.classList.add('table-filters')
 const query=el('input')
 query.type='search'
 query.placeholder='Search by name, ID or category'
 query.setAttribute('aria-label','Search tests and checks')
 controls.append(query)
 const groupBy=el('select')
 groupBy.id='group-by'
 // The accessible name contains the visible label text (WCAG 2.5.3).
 groupBy.setAttribute('aria-label','Group by')
 for(const [value,label] of [['none','Flat list'],['feature','By feature'],['flow','By user flow']])groupBy.add(new Option(label,value))
 // A visible label keeps the control readable for sighted users too.
 const groupWrap=el('label')
 groupWrap.id='group-by-wrap'
 groupWrap.hidden=true
 groupWrap.append(el('span','Group by'),groupBy)
 controls.append(groupWrap)
 groupBy.onchange=()=>filterChecks($('current-cases'),true)
 controls.oninput=()=>filterChecks()
 const empty=el('div','No matching current checks.','meta')
 empty.id='no-checks'
 empty.hidden=true
 const pages=el('div')
 paginateChecks=tablePager(pages,start=>{
  checkOffset=start
  filterChecks(current,false)
 })
 const counts=el('div',null,'meta')
 counts.id='match-counts'
 catalog.firstChild.append(counts)
 catalog.append(controls,pages,empty,current,container)
 const views=el('nav')
 views.id='quality-views'
 views.setAttribute('aria-label','Quality views')
 const tests=link('Test cases','#cases'),historyLink=link('Validation history','#history')
 const checks=link('Current checks','#current')
 views.append(tests,checks,historyLink)
 const coverage=el('section',null,'panel')
 coverage.id='flow-coverage'
 coverage.setAttribute('aria-label','Feature flow coverage')
 coverage.append(el('h2','Feature flows'),el('p','Reading flow evidence…','meta'))
 bar.before(coverage,views,catalog)
 function selectView(){
  linkedCheck=/^#checks-\d+$/.test(location.hash)?location.hash.slice(1):''
  const changed=checking!==(location.hash==='#current')
  checking=location.hash==='#current'
  if(changed){
   query.value=''
   query.placeholder=checking?'Search observations and suites':'Search by name, ID or category'
   catalog.querySelector('h2').firstChild.textContent=checking?'Current checks':'Test cases'
   controls.oninput()
  }
  const anchor=['#period','#report'].includes(location.hash)
  const history=anchor||location.hash==='#history'||!!linkedCheck
  catalog.hidden=history
  bar.hidden=$('period').hidden=$('report').hidden=!history
  revealCheck()
  if(anchor)$(location.hash.slice(1)).scrollIntoView()
  if(location.hash==='#archive')$('archive')?.scrollIntoView()

  for(const view of [tests,checks,historyLink]){
   if(view===(history?historyLink:checking?checks:tests))view.setAttribute('aria-current','page')
   else view.removeAttribute('aria-current')
  }
 }
 window.addEventListener('hashchange',selectView)
 selectView()
 loadArchive(archive)
}

// A plain summary of configured flows. Steps and observations stay on Product → Features.
function refreshFlowCoverage(work,events){
 const host=$('flow-coverage')
 if(!host)return
 const features=JSON.parse($('project-map').textContent).FeatureMap||[]
 const rows=features.flatMap(f=>(f.Flows||[]).map(flow=>[f.Name,flow.Name,flowResult(f,flow,work,events,'candidate'),flowResult(f,flow,work,events,'live')]))
 const key=JSON.stringify(rows.map(([a,b,c,l])=>[a,b,flowLine('candidate',c),flowLine('live',l)]))
 if(host.dataset.key===key)return
 host.dataset.key=key
 const open=!!$('flow-coverage-list')?.open,focused=host.contains(document.activeElement)
 const body=[el('h2','Feature flows')]
 if(!features.length)body.push(el('p','No project feature map configured.','meta'))
 else{
  const operational=features.filter(f=>f.Kind==='operational').length
  body.push(el('p',quantity(rows.length,'flow')+' defined · '+quantity(features.filter(f=>f.Kind!=='operational'&&!f.Flows?.length).length,'feature')+' without flows'+(operational?' · '+quantity(operational,'operational check')+' listed separately':'')))
  for(const [i,env] of ['Candidate','Live'].entries()){
   const counts=new Map()
   for(const row of rows)counts.set(row[2+i].state,(counts.get(row[2+i].state)||0)+1)
   const parts=[env,'Passed '+(counts.get('pass')||0)+' / '+rows.length]
   for(const state of Object.keys(flowStates))if(state!=='pass'&&counts.get(state))parts.push(flowStates[state]+' '+counts.get(state))
   body.push(el('p',parts.join(' · ')))
  }
  if(rows.length){
   const list=el('details')
   list.id='flow-coverage-list'
   list.open=open
   list.append(el('summary','Flows by feature'))
   for(const [feature,name,candidate,live] of rows){
    const row=el('div',null,'entry')
    row.append(el('strong',feature+' · '+name),el('div',flowLine('candidate',candidate),'meta'),el('div',flowLine('live',live),'meta'))
    list.append(row)
   }
   body.push(list)
  }
  body.push(link('Open feature flows →','/product'),el('p','Only validator receipts for explicitly linked work count. Stages, browser suites and readiness checks do not.','meta'))
 }
 host.replaceChildren(...body)
 if(focused)(host.querySelector('summary')||host.querySelector('a'))?.focus({preventScroll:true})
}

function filterChecks(rows=$('current-cases'),reset=true){
 if(reset)checkOffset=0
 const controls=$('case-controls'),term=controls.querySelector('input').value.trim().toLowerCase()
 for(const select of controls.querySelectorAll('select'))if(select.id!=='group-by')select.hidden=checking
 const current=$('current-cases')
 const boxes=[...rows.querySelectorAll('details')]
 const matches=[]
 for(const box of boxes){
  box.hidden=!!term&&!box.dataset.search.includes(term)
  if(box.dataset.key==='suites'){
   const names=[]
   for(const item of box.querySelectorAll('[data-suite]')){
    item.hidden=!!term&&!'browser suites'.includes(term)&&!item.textContent.toLowerCase().includes(term)
    if(!item.hidden)names.push(item.dataset.suite)
   }
   box.hidden=!names.length
   box.querySelector('summary').textContent=term?'Configured suites · '+names.join(', ')+' · Whole job · '+box.dataset.verdict:box.dataset.label
  }
  if(!box.hidden)matches.push(box)
 }
 const results=checking?matches:importedMatches
 const {items:visible,offset}=paginateChecks(results,checkOffset)
 checkOffset=offset
 const counts=$('match-counts')
 counts.hidden=checking
 for(const box of boxes)box.closest('tr').hidden=!visible.includes(box)
 for(const section of rows.querySelectorAll('tbody'))section.hidden=!section.querySelector('tr:not([hidden]) details')
 current.hidden=!checking||!matches.length
 $('no-checks').hidden=!checking||!!matches.length
 $('case-list').hidden=checking
 if(!checking){
  const groupWrap=$('group-by-wrap')
  groupWrap.hidden=checking||!$('group-by').dataset.mappings
  showCases(visible,results,rows!==current)
 }
}

function refreshCases(work,events){
 const {ProofNames={},BrowserSuites=[]}=JSON.parse($('project-map').textContent)
 const current=$('current-cases')
 const previous=new Map([...current.querySelectorAll('details')].map(d=>[d.dataset.key,{open:d.open,scrollTop:d.scrollTop}]))
 const focused=document.activeElement.closest('#current-cases details')?.dataset.key
 const eventID=document.activeElement.dataset.event
 const oldLink=focused&&eventID&&document.activeElement.getBoundingClientRect()
 const bounds=oldLink&&document.activeElement.closest('details').getBoundingClientRect()
 const visible=oldLink&&oldLink.bottom>Math.max(0,bounds.top)&&oldLink.top<Math.min(innerHeight,bounds.bottom)
 const next=document.createDocumentFragment()
 function group(key,label){
  const box=el('details')
  box.dataset.key=key
  box.open=!!previous.get(key)?.open
  box.dataset.search=(key==='suites'?['Browser suites',...BrowserSuites.map(s=>s.Name+' '+s.Description)].join(' '):key.slice(6)+' '+label).toLowerCase()
  box.append(el('summary',label))
  next.lastChild.insertRow().insertCell().append(box)
  return box
 }
 const names=new Set(work.flatMap(w=>w.proofs||[]))
 function section(title){
  const body=el('tbody'),heading=el('th')
  heading.scope='rowgroup'
  heading.append(el('h3',title))
  body.insertRow().append(heading)
  next.append(body)
 }
 const workById=new Map(work.map(w=>[w.id,w]))
 const latestChecks=new Map()
 for(const e of events){
  const id=e.work_id
  if(e.action==='base-moved'||(e.action==='passed'&&['queued','review'].includes(e.stage)))latestChecks.delete(id)
  if(e.actor!=='Validator')continue
  if(!latestChecks.has(id))latestChecks.set(id,{})
  const live=e.environment==='live'||['released','live'].includes(e.stage)
  latestChecks.get(id)[live?'live':'candidate']=e
 }
 const currentPasses=events.filter(e=>{
  if(latestChecks.get(e.work_id)?.[e.evidence?.environment]!==e)return false
  if(e.actor!=='Validator'||e.action!=='passed'||!e.evidence?.passed)return false
  const w=workById.get(e.work_id)
  if(!w?.candidate||w.candidate!==e.evidence.revision)return false
  return e.evidence.environment==='candidate'||(e.evidence.environment==='live'&&['merged','released','live'].includes(w.stage))
 })
 if(names.size)section('QA observations')
 for(const name of names){
  const receipts=currentPasses.filter(e=>workById.get(e.work_id).proofs?.includes(name)&&Object.hasOwn(e.evidence.passed,name)).reverse()
  const label=Object.hasOwn(ProofNames||{},name)?ProofNames[name]:name
  const box=group('proof-'+name,label+' · '+(receipts.length?quantity(receipts.length,'recorded result'):'No recorded pass'))
  box.append(el('p','Requirement · '+name,'meta'))
  let missingCount=0
  for(const w of work){
   if(!w.proofs?.includes(name))continue
   const environments=['merged','released','live'].includes(w.stage)?['candidate','live']:['candidate']
   for(const env of environments){
    if(w.candidate&&receipts.some(e=>e.work_id===w.id&&e.evidence.revision===w.candidate&&e.evidence.environment===env))continue
    const row=el('div',null,'entry')
    const due=w.candidate&&(env==='live'?['released','live']:['validation','approved','merged','released','live']).includes(w.stage)
    const status=due?'No individual result':env==='live'?'Awaiting deployment':'Stage '+stageLabel(w.stage)+' · No current validation'
    const missing=link('#'+w.id+' · '+status+' · '+env+(w.candidate?' · '+w.candidate.slice(0,9):''),'/factory?work='+w.id+'#detail')
    missing.dataset.event='missing-'+w.id+'-'+env
    row.append(missing)
    box.append(row)
    if(due)missingCount++
   }
  }
  if(missingCount)box.firstChild.append(el('span',' · '+missingCount+' without results','meta'))
  for(const e of receipts){
   const row=el('div',null,'entry')
   row.append(link('#'+e.work_id+' · '+(e.evidence.environment==='live'?'Live':'Candidate')+' passed','/factory?work='+e.work_id+'#detail'),
    el('p',e.evidence.passed[name]||'Observation not shared'),el('div',time(e.at)+' · '+e.evidence.revision.slice(0,9),'meta'))
   row.firstChild.dataset.event=e.id
   box.append(row)
  }
 }
 if(BrowserSuites?.length){
  section('Automated jobs')
  const attempts=events.filter(e=>['Test Runner','Verifier'].includes(e.actor))
  const job=attempts.findLast(e=>['passed','failed'].includes(e.action))
  const latest=attempts.at(-1)
  const suites=group('suites','Browser suites · '+BrowserSuites.length+' · '+(job?'Last completed verdict · '+job.action:'No automated verdict recorded'))
  suites.dataset.label=suites.firstChild.textContent
  suites.dataset.verdict=job?job.action:'No automated verdict recorded'
  suites.append(el('p','This configuration lists expected suites. The job verdict covers the whole run and cannot confirm which suites ran.','meta'))
  if(latest&&latest!==job){
   const state=({assigned:'Assigned',retry:'Interrupted',recovered:'Reassigned'})[latest.action]||latest.action
   const recent=link('#'+latest.work_id+' · Latest test event · '+state+' · '+time(latest.at),'/factory?work='+latest.work_id+'#detail')
   recent.dataset.event='event-'+latest.id
   suites.append(el('div'))
   suites.lastChild.append(recent)
  }
  if(job){
   const ref=link('#'+job.work_id+' · Automated job '+job.action+' · '+time(job.at),'/factory?work='+job.work_id+'#detail')
   ref.dataset.event='event-'+job.id
   suites.append(ref)
  }
  for(const suite of BrowserSuites){
   const item=el('div',suite.Name+' · '+suite.Description,'entry')
   item.dataset.suite=suite.Name
   suites.append(item)
  }
 }
 filterChecks(next,false)
 if([...next.children].every((n,i)=>n.isEqualNode(current.children[i]||null))&&next.childElementCount===current.childElementCount)return
 current.replaceChildren(next)
 for(const box of current.querySelectorAll('details')){
  const old=previous.get(box.dataset.key)
  if(old?.open)box.scrollTop=old.scrollTop
  if(box.dataset.key!==focused||box.closest('[hidden]'))continue
  const target=eventID&&Array.from(box.querySelectorAll('a')).find(a=>a.dataset.event===eventID)
  const trigger=target||box.firstChild
  if(visible&&target)box.scrollTop+=target.getBoundingClientRect().top-oldLink.top
  trigger.focus({preventScroll:true})
  if(visible)trigger.scrollIntoView({block:'nearest'})
  return
 }
 if(focused)$('case-controls').querySelector('input').focus({preventScroll:true})
}

// Historical cases join to journeys only through explicit caseIDs in the
// project map. Similar titles, categories or numbers never create a join.
function caseJourneys(){
 const FeatureMap=JSON.parse($('project-map').textContent).FeatureMap||[]
 const groups=[]
 for(const [i,f] of FeatureMap.entries()){
  const flows=(f.Flows||[]).map((flow,j)=>({label:f.Name+' · '+flow.Name,href:'/product#flow-'+i+'-'+j,
   cases:[...new Set(flow.CaseIDs||[])],tests:(flow.Tests||[]).map(t=>({level:t.Level,path:t.Path,scenario:t.Scenario}))}))
  groups.push({label:f.Name,href:'/product#feature-'+i,cases:[...new Set(f.CaseIDs||[])],flows})
 }
 return groups
}
// Declared flow tests are plans from the current map. They stay visible even
// with no imported snapshot, and they never borrow an imported result.
function declaredPlans(journeys){
 return journeys.flatMap(g=>g.flows.filter(f=>f.tests.length).map(f=>({label:f.label,href:f.href,tests:f.tests})))
}
// A standalone plan section for pages without an imported snapshot.
// The journey name rides on the accessible name, so screen readers announce
// which journey each "Open in Product → Features" link targets.
function journeyLink(label,href){
 const a=link('Open in Product → Features',href)
 a.setAttribute('aria-label',label+' · open in Product → Features')
 return a
}
function plansSection(plans){
 const box=el('section',null,'case-group')
 box.append(el('h3','Declared tests (plan)'))
 for(const p of plans){
  const row=el('div',null,'entry')
  row.append(journeyLink(p.label,p.href))
  for(const t of p.tests)row.append(el('p',t.level+' · '+t.path+' · '+t.scenario,'meta'))
  box.append(row)
 }
 box.append(el('p','Declared tests are plans, not results. Only an imported snapshot or a current validation records an outcome.','meta'))
 return box
}
function caseDefinition(source){
 // Only allowlisted fields render, always as text. Unknown fields are ignored.
 if(!source||source.Unavailable||typeof source.Revision!=='string'||!source.Revision)return el('p','Definition unavailable · The recorded results above still apply.','meta')
 const box=el('div',null,'case-source')
 const label=el('p','What this case checked · Definition from historical revision '+source.Revision.slice(0,9)+' recorded by this run · Current code may differ','meta')
 label.title=source.Revision
 box.append(label)
 for(const text of String(source.Description||'').split(/\n\s*\n/).map(s=>s.trim()).filter(Boolean))box.append(el('p',text))
 const steps=Array.isArray(source.Steps)?source.Steps:[]
 if(!steps.length){
  box.append(el('p','No actions listed','meta'))
  return box
 }
 const list=el('ol',null,'case-steps')
 list.setAttribute('aria-label','Ordered actions')
 for(const step of steps){
  const item=el('li',typeof step?.Name==='string'&&step.Name?step.Name:'Unnamed action')
  for(const part of [step?.Kind,step?.Method])if(typeof part==='string'&&part)item.append(el('span',' · '+part,'meta'))
  if(Number.isInteger(step?.Status))item.append(el('span',' · Expects HTTP '+step.Status,'meta'))
  list.append(item)
 }
 box.append(list)
 return box
}

async function loadArchive(host){
 try{
  const response=await fetch('/api/case-archive',{signal:AbortSignal.timeout(8000)})
  if(!response.ok)throw Error()
  const {TakenAt,Window,Cases}=await response.json()
  if(!Cases?.length){
   host.textContent=TakenAt?'V2 snapshot · '+time(TakenAt)+' · No cases recorded':'No imported cases.'
   // Declared tests come from the current map, so they stay visible without
   // any snapshot.
   const plans=declaredPlans(caseJourneys())
   if(plans.length)host.append(plansSection(plans))
   return
  }
  const box=el('section')
  box.id='archive'
  const journeys=caseJourneys()
  const hasMappings=journeys.some(g=>g.cases.length||g.flows.some(f=>f.cases.length||f.tests.length))
  if(hasMappings)$('group-by').dataset.mappings='1'
  $('match-counts').textContent='Historical results · '+time(TakenAt)
  const controls=$('case-controls')
  function select(label,options){
   const input=el('select')
   input.setAttribute('aria-label',label)
   for(const option of options)input.add(new Option(option))
   controls.append(input)
   return input
  }
  const query=controls.querySelector('input')
  const scope=select('Case type',Cases.some(c=>c.Target)?['E2E','All cases']:['All cases','E2E'])
  const filter=select('Case result',['All results','Passed','Failing','Flaky','Never run','Required'])
  const list=el('div',null,'results')
  const groups=el('div',null,'case-groups')
  const totals=el('p',null,'meta')
  totals.id='group-counts'
  totals.setAttribute('role','status')
  totals.hidden=true
  const empty=el('p','No cases match these filters.','meta')
  box.append(list,groups,totals,empty)
  function sectionTable(label){
   const t=el('table')
   // Phone layouts use grid for the rows. Keep their table roles explicit.
   t.role='table'
   t.setAttribute('aria-label',label)
   const headings=t.createTHead().insertRow()
   t.tHead.role='rowgroup'
   headings.role='row'
   for(const text of ['Case','Last result','Target or category','Runs']){
    const cell=el('th',text)
    cell.role='columnheader'
    cell.scope='col'
    headings.append(cell)
   }
   return t
  }
  let shown=0,found=null,focusID=null,previousRows,previousMode
  function addCase(table,c,expanded){
   const state=({pass:'Passed',fail:'Failed',skipped:'Skipped'})[c.Result]||(c.Runs?'No verdict':'Never run')
   const body=table.createTBody(),line=body.insertRow()
   body.role='rowgroup'
   line.role='row'
   const title=el('button',c.Title||c.ID)
   const name=el('th')
   name.scope='row'
   name.append(title)
   line.append(name,el('td',state+(c.Flaky?' · Flaky':'')+(c.Stale?' · Older revision':''),c.Result==='fail'?'warn':'meta'),
     el('td',c.Target||c.Category||'—'),el('td',String(c.Runs)))
   const detail=body.insertRow(),row=detail.insertCell()
   for(const cell of line.cells)cell.role=cell===name?'rowheader':'cell'
   detail.role='row'
   row.role='cell'
   row.colSpan=4
   title.dataset.caseId=c.ID
   // focusID lives here so addCase can restore focus in every render path.
   if(focusID!=null&&c.ID===focusID)found=title
   detail.hidden=!expanded.has(c.ID)
   detail.id='case-detail-'+shown
   title.setAttribute('aria-controls',detail.id)
   title.setAttribute('aria-expanded',String(!detail.hidden))
   title.onclick=()=>{
    detail.hidden=!detail.hidden
    title.setAttribute('aria-expanded',String(!detail.hidden))
   }
   row.append(el('p',[c.ID,c.Category,c.Target,c.Target?(c.Required?'Required':'Optional'):''].filter(Boolean).join(' · '),'meta'))
   if(c.At)row.append(el('p',[time(c.At),c.Environment,c.SHA.slice(0,9)].filter(Boolean).join(' · ')))
   row.append(el('p',quantity(c.Runs,'run')+(c.PassRate!=null?' · '+Math.round(c.PassRate*100)+'% passed among judged attempts in the last '+Window+' runs':'')))
   if(c.LastFailure)row.append(el('p','Last failure · '+time(c.LastFailure),'warn'))
   if(c.Target)row.append(caseDefinition(c.Source))
   shown++
  }
  function planBox(tests,withFlow){
   const box=el('div',null,'declared-tests')
   box.append(el('p','Declared tests (plan) · '+quantity(tests.length,'check')+' · current map, no recorded result','meta'))
   for(const t of tests)box.append(el('p',(withFlow?t.flow+' · ':'')+t.level+' · '+t.path+' · '+t.scenario,'meta'))
   return box
  }
  function planGroup(label,href,tests){
   const item=el('section',null,'case-group')
   const head=el('h3')
   head.append(el('span',label))
   head.append(journeyLink(label,href))
   item.append(head,planBox(tests,false),
    el('p','No imported cases name this journey on this page.','meta'))
   return item
  }
  // Journeys stay listed in project-map order. A shared case appears in every
  // journey that names it; joins never use titles or categories. `plans`
  // names the flows whose declared tests the section renders inline.
  function groupedSections(rows,mode){
   const sections=[]
   for(const g of journeys){
    if(mode==='feature'){
     const ids=new Set(g.cases)
     for(const flow of g.flows)for(const id of flow.cases)ids.add(id)
     const items=rows.filter(c=>ids.has(c.ID))
     if(!items.length)continue
     const flows=g.flows.filter(f=>f.tests.length)
     sections.push({label:g.label,href:g.href,items,plans:flows.map(f=>f.label),
      tests:g.flows.flatMap(f=>f.tests.map(t=>({...t,flow:f.label})))})
    }
    if(mode==='flow'){
     const direct=rows.filter(c=>g.cases.includes(c.ID))
     if(direct.length)sections.push({label:g.label,href:g.href,items:direct,plans:[],tests:[]})
     for(const flow of g.flows){
      const items=rows.filter(c=>flow.cases.includes(c.ID))
      const hasTests=!!flow.tests.length
      if(!items.length&&!hasTests)continue
      sections.push({label:flow.label,href:flow.href,items,plans:hasTests?[flow.label]:[],tests:flow.tests})
     }
    }
   }
   const mapped=new Set(sections.flatMap(s=>s.items.map(c=>c.ID)))
   const unmapped=rows.filter(c=>!mapped.has(c.ID))
   return {sections,unmapped,total:sections.reduce((n,s)=>n+s.items.length,0)+unmapped.length}
  }
  // Grouped mode shares the flat list's pager: one page of unique matching
  // cases at a time, so mounting stays bounded and paging stays meaningful.
  // Journeys with declared tests but no imported cases on this page render as
  // plan-only groups on every page, in both modes.
  showCases=(page,rows,refresh)=>{
   empty.hidden=!!importedMatches.length
   const mode=$('group-by').value
   if(mode!=='none'){
    // Totals cover the whole filtered list; rendering covers only this page.
    const gr=groupedSections(rows,mode)
    totals.textContent=rows.length+' unique cases · '+gr.total+' rows across groups'
   }
   // Compare the rendered page; the mode must also match so switching the
   // select re-renders even when the pager's slice is unchanged.
   if(previousRows&&previousMode===mode&&page.length===previousRows.length&&page.every((c,i)=>c===previousRows[i]))return
   previousRows=page
   previousMode=mode
   const container=mode==='none'?list:groups
   const scroll=refresh&&mode==='none'?list.scrollTop:0
   focusID=container.contains(document.activeElement)?document.activeElement.dataset.caseId:null
   const expanded=new Set(refresh?[...container.querySelectorAll('[aria-expanded=true]')].map(b=>b.dataset.caseId):[])
   shown=0
   found=null
   // The other view is emptied so case IDs and aria-controls targets stay
   // unique inside the visible tree.
   list.hidden=mode!=='none'||!page.length
   groups.hidden=mode==='none'
   totals.hidden=mode==='none'
   list.replaceChildren()
   groups.replaceChildren()
   if(mode!=='none'){
    const gp=groupedSections(page,mode)
    const shownPlans=new Set(gp.sections.flatMap(s=>s.plans))
    for(const s of gp.sections){
     // A flow with declared tests but no imported cases on this page renders
     // as a plan-only group with no results table.
     if(!s.items.length){groups.append(planGroup(s.label,s.href,s.tests));continue}
     const item=el('section',null,'case-group')
     const head=el('h3')
     head.append(el('span',s.label+' · '+s.items.length))
     head.append(journeyLink(s.label,s.href))
     item.append(head)
     if(s.tests.length)item.append(planBox(s.tests,mode==='feature'))
     const t=sectionTable('Imported results · '+s.label)
     for(const c of s.items)addCase(t,c,expanded)
     item.append(t)
     groups.append(item)
    }
    // Journeys whose declared tests are not shown by an on-page section stay
    // visible as plan-only groups on every page, in both grouped modes.
    for(const p of declaredPlans(journeys))if(!shownPlans.has(p.label))groups.append(planGroup(p.label,p.href,p.tests))
    const spare=el('section',null,'case-group')
    const head=el('h3')
    head.append(el('span','Unmapped · '+gp.unmapped.length))
    spare.append(head,el('p','Not named by caseIDs in the project map. Joining never uses titles.','meta'))
    if(gp.unmapped.length){
     const t=sectionTable('Unmapped imported cases')
     for(const c of gp.unmapped)addCase(t,c,expanded)
     spare.append(t)
    }
    groups.append(spare)
   }else{
    const t=sectionTable('Imported test cases')
    for(const c of page)addCase(t,c,expanded)
    list.replaceChildren(t)
    list.scrollTop=scroll
   }
   // Restore focus like the flat list always has; the search input is the
   // fallback when the focused case left the page.
   if(focusID!=null)(found&&found.nodeType?found:query).focus({preventScroll:true})
  }
  function search(reset=true){
   const term=query.value.toLowerCase().trim()
   importedMatches=Cases.filter(c=>(scope.value!=='E2E'||c.Target)&&
    [c.Title,c.ID,c.Category].some(s=>s.toLowerCase().includes(term))&&
    ({Passed:c.Result==='pass',Failing:c.Result==='fail',Flaky:c.Flaky,'Never run':!c.Runs,Required:c.Required,'All results':true})[filter.value])
   filterChecks($('current-cases'),reset)
  }
  controls.oninput=()=>search()
  // Render before the swap so a failure here still reaches the attached host.
  search(false)
  host.replaceWith(box)
  if(location.hash==='#archive')box.scrollIntoView()
 }catch{
  host.textContent='Imported cases unavailable. Open Current checks for validation results.'
  // Declared plans come from the current map, not the snapshot, so they stay
  // visible even when the archive endpoint fails.
  const plans=declaredPlans(caseJourneys())
  if(plans.length)host.append(plansSection(plans))
 }
}

// Product → Project guide shows AGENTS.md at main as plain text, never HTML. The private
// operator can preview a draft and submit it as an ordinary work item. The
// approved guide stays until that item merges.
async function loadGuide(){
 $('report').hidden=true
 let box=$('project-guide')
 if(!box){
  box=el('section',null,'panel')
  box.id='project-guide'
  box.setAttribute('aria-label','Project guide')
  $('report').before(box)
 }
 box.replaceChildren(el('p','Reading the guide…','meta'))
 let g
 try{
  const r=await fetch('/api/guide',{cache:'no-store',signal:AbortSignal.timeout(8000)})
  g=await r.json().catch(()=>({}))
  if(!r.ok)throw Error(g.error||'Guide unavailable. Reload the page.')
 }catch(e){
  box.replaceChildren(el('p',e instanceof TypeError||e.name==='TimeoutError'?'Guide unavailable. Reload the page.':e.message,'warn'))
  return
 }
 showGuide(box,g)
}
function guideLinks(){
 const config=JSON.parse($('project-map').textContent),bar=el('div',null,'row')
 for(const [label,value] of [['Product spec',config.ProductSpecURL],['Style guide',config.StyleGuideURL]]){
  if(!value)continue
  const a=link(label+' →',new URL(value,location.origin).href)
  a.target='_blank'
  a.rel='noopener noreferrer'
  bar.append(a)
 }
 return bar.children.length?bar:null
}
function guideText(text){
 const pre=el('pre',text,'guide-text')
 pre.tabIndex=0
 return pre
}
function guideButton(label,action){
 const b=el('button',label)
 b.type='button'
 b.onclick=action
 return b
}
function showGuide(box,g,note){
 const head=el('div',null,'row'),parts=[head],links=guideLinks()
 head.append(el('h2','AGENTS.md'),el('span','Main · '+String(g.revision||'').slice(0,9),'meta'))
 if(links)parts.push(links)
 if(note)parts.push(note)
 if(g.missing)parts.push(el('p','No AGENTS.md on main yet.'))
 else if(g.withheld)parts.push(el('p','This version is not shared on this dashboard. The operator can approve it.','meta'))
 else if(g.secret)parts.push(el('p','This guide looks like it holds a credential, so its text is withheld. Remove it with an edit through a work item.','warn'))
 else parts.push(guideText(g.text||''))
 if(g.blob)parts.push(el('p','To share this version read-only, add '+g.blob+' to MW_SHARED_GUIDE and restart mw serve.','meta'))
 if(g.editable&&!g.secret){
  const bar=el('div',null,'buttons')
  bar.append(guideButton(g.missing?'Create guide':'Edit guide',()=>editGuide(box,g,g.missing?'':g.text||'')))
  parts.push(bar)
 }
 box.replaceChildren(...parts)
}
function editGuide(box,g,draft){
 const area=el('textarea'),status=el('p',null,'warn'),bar=el('div',null,'buttons')
 area.value=draft
 area.rows=16
 area.setAttribute('aria-label','Guide draft')
 status.setAttribute('role','status')
 bar.append(guideButton('Preview',()=>{
  if(area.value.trim())return previewGuide(box,g,area.value)
  status.textContent='Enter the guide text.'
  area.focus()
 }),guideButton('Cancel',()=>showGuide(box,g)))
 box.replaceChildren(el('h2','Edit AGENTS.md'),el('p','The draft stays private. Submitting creates a work item that must pass review, tests and merge.','meta'),area,status,bar)
 area.focus()
}
function previewGuide(box,g,draft){
 const status=el('p'),bar=el('div',null,'buttons')
 status.setAttribute('role','status')
 const submit=guideButton('Submit for review',async()=>{
  for(const b of bar.children)b.disabled=true
  status.className=''
  status.textContent='Submitting…'
  try{
   const r=await fetch('/api/guide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({base:g.blob||'',rev:g.revision||'',text:draft}),signal:AbortSignal.timeout(15000)})
   const result=await r.json().catch(()=>({}))
   if(!r.ok||result.ok!==true)throw Error(result.error||'Request declined. Reload the page and try again.')
   const note=el('p','Submitted as work #'+result.id+'. The guide below stays until that work merges. ')
   note.setAttribute('role','status')
   note.append(link('Open #'+result.id,'/factory?work='+result.id+'#detail'))
   showGuide(box,g,note)
  }catch(e){
   status.className='warn'
   status.textContent=e instanceof TypeError||e.name==='TimeoutError'?'Could not confirm the change. Check the work list before retrying.':e.message
   for(const b of bar.children)b.disabled=false
  }
 })
 bar.append(submit,guideButton('Keep editing',()=>editGuide(box,g,draft)),guideButton('Cancel',()=>showGuide(box,g)))
 box.replaceChildren(el('h2','Preview'),el('p','Plain text, as agents read it. Base · Main '+String(g.revision||'').slice(0,9),'meta'),guideText(draft),status,bar)
 submit.focus()
}
