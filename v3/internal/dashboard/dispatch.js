const stageRole={held:'On hold',ready:'Builder',building:'Builder',queued:'Test Runner',testing:'Test Runner',verifying:'Test Runner',review:'Code Reviewer',validation:'QA checks',approved:'Merge writer',merged:'Deployer',released:'QA checks',rework:'Builder'}
// The current configuration tells us who will check the next change.
// Earlier Validator events may predate AI review.
function setQA(enabled){
 stageRole.validation=stageRole.released=enabled===true?'QA agent':enabled===false?'Automated checks':'QA checks'
}
const recordedRole=e=>e.actor==='Validator'?(e.qa_verdict?'QA agent':'QA checks'):e.actor
const assignedRole=owner=>owner==='Validator'?stageRole.validation:owner
// Harness and model recorded for one assignment or configured for one role. Missing values read as unknown.
const agentSetup=a=>'Harness '+(a?.harness||'unknown')+' · Model '+(a?.model||'unknown')
function evidenceKey(box,id){
 return (box.tagName==='LI'?'activity-':box.classList.contains('return-reason')?'reason-':'verdict-')+id
}
// Visual review and interactive Browser QA share one renderer.
// Browser QA media keep their archived interactive- names in the API path.
// Prominent results also show thumbnails and a recording player. The player
// loads nothing until it is played.
function qaEvidence(box,e,prominent=false){
 qaResult(box,e.id,'QA agent',e,'',prominent)
 if(e.interactive_qa)qaResult(box,e.id,'Browser QA',e.interactive_qa,'interactive-',prominent)
}
function qaResult(box,id,title,r,prefix,prominent){
 const verdict={pass:'Passed',fail:'Failed',blocked:'Needs more evidence'}[r.qa_verdict]
 if(verdict)box.append(el('b',title+' · '+verdict))
 if(r.qa_reason)box.append(el('p',r.qa_reason))
 const links=el('div',null,'row'),media=[]
 for(const name of new Set(r.qa_files||[])){
  const base=typeof name==='string'&&name.startsWith(prefix)?name.slice(prefix.length):''
  if(!/^(?:(?:[1-9]|[1-5]\d|60)\.png|run\.webm)$/.test(base))continue
  const a=el('a',base==='run.webm'?'Watch recording ↗':'Screenshot '+base.slice(0,-4)+' ↗')
  a.href='/api/qa/'+id+'/'+name
  a.target='_blank'
  a.rel='noopener noreferrer'
  a.dataset.focusKey=evidenceKey(box,id)+'-'+name
  if(prominent&&base==='run.webm'){
   const video=el('video',null,'shot')
   video.controls=true
   video.preload='none'
   video.src=a.href
   video.setAttribute('aria-label',title+' recording')
   media.push(video)
  }else if(prominent){
   const img=el('img',null,'shot')
   img.loading='lazy'
   img.alt=''
   img.src=a.href
   a.prepend(img)
  }
  links.append(a)
 }
 if(links.childElementCount)box.append(links)
 box.append(...media)
}
const stageLabel=s=>s==='verifying'?'Testing':s.charAt(0).toUpperCase()+s.slice(1)
// Blocked work waits for a person to resolve a hold. Parked work waits for
// the Lead or an operator to authorize another attempt. Neither is runnable,
// so neither counts as a runnable wait. Queue reasons come from the ledger.
const parkingLimits=w=>['failures','retries','recoveries','conflicts'].filter(k=>w[k]>=3)
function parkedNote(w){
 const reason=parkingLimits(w).map(k=>w[k]+' '+(k==='conflicts'?'merge conflicts':k)).join(', ')
 return 'Auto-parked'+(reason?' · '+reason:'')+'. The Lead or an operator must approve another attempt.'
}
function holdKind(w,q){
 if(w.attention||q?.reason==='attention')return 'blocked'
 if(q?.reason==='parked'||parkingLimits(w).length)return 'parked'
 return ''
}
// Describe the recorded snapshot. The Coordinator alone assigns work.
// An expired lease can be recovered even if the last recorded owner is gone.
// Queued reasons come from the ledger's own dispatch predicates.
function describeDispatch(work,paused,now,queue){
 const byID=new Map(work.map(w=>[w.id,w]))
 const queued=new Map((queue||[]).map(q=>[q.work_id,q]))
 // Match the Coordinator's publication waits (ledger/dispatch.go).
 const publishing=w=>['merged','released'].includes(w.stage)
 const deployment=work.find(w=>publishing(w)&&Date.parse(w.expires)>now)
 const merge=work.find(w=>w.stage==='approved'&&Date.parse(w.expires)>now)
 for(const w of work){
  w.needs??=[]
  if(w.after&&!w.needs.includes(w.after))w.needs.push(w.after)
  if(w.stage==='live')continue
  w.hold=['archived','held'].includes(w.stage)?'':holdKind(w,queued.get(w.id))
  if(w.stage==='archived'||w.stage==='held'){
   w.wait=w.stage
   w.note=w.stage==='held'?'Migration hold · Review required before assignment.':'Archived'
   continue
  }
  if(w.stage==='queued'){
   // A hold explains the wait before a pause or lane. Without a ledger
   // entry, a paused project still explains the wait.
   const q=queued.get(w.id),hold={blocked:{reason:'attention'},parked:{reason:'parked'}}[w.hold]
   const why=queueReason(hold??q??(paused?{reason:'paused'}:null),now,w)
   w.wait=why.kind
   w.note=why.text
   w.blocker=q?.reason==='lane'?q.blocker:0
   continue
  }
  const unmet=w.needs.filter(id=>byID.get(id)?.stage!=='live')
  delete w.note
  const blocker=w.stage==='approved'?merge:publishing(w)&&deployment
  const expired=w.owner&&Date.parse(w.expires)<=now
  if(w.owner&&!expired){
   w.wait='assigned'
   w.hold=''
   w.note='Recorded owner · '+assignedRole(w.owner)
   continue
  }
  // The first condition groups the row. Keep every reason visible together.
  const reasons=[]
  function wait(kind,text){
   if(!reasons.length)w.wait=kind
   reasons.push(text)
  }
  if(w.attention)wait('attention','Blocked for human attention. Automatic work stops until a person resolves the hold described below.')
  if(parkingLimits(w).length)wait('parked',parkedNote(w))
  if(w.waiting)wait('capacity',w.waiting)
  if(expired)wait('expired',assignedRole(w.owner)+' assignment expired.')
  if(unmet.length)wait('dependency','Waiting for live checks on #'+unmet.join(', #')+'.')
  if(Date.parse(w.retry_at)>now)wait('retry','Automatic retry eligible after '+new Date(w.retry_at).toLocaleString()+'.')
  if(blocker)wait('release','Waiting for '+(blocker===merge?'merge':'release')+' #'+blocker.id+(expired?' before recovery.':' before proceeding.'))
  if(paused)wait('paused','New assignments paused for this project.')
  if(expired&&reasons.length===1)reasons.push('Awaiting recovery.')
  if(!reasons.length)w.wait='available'
  if(reasons.length)w.note=reasons.join(' ')
 }
}
// Wording for one ledger queue reason. Unknown reasons fall back to neutral text.
function queueReason(q,now,w){
 switch(q?.reason){
 case 'lane':return {kind:'candidate',text:'Waiting for #'+q.blocker+' · '+stageLabel(q.blocker_stage||'')+'. '+(q.test_lanes?(q.lanes_busy||0)+' of '+q.test_lanes+' test lanes in use. ':'')+'If the earlier change fails, we retest on the latest main.'}
 case 'order':return {kind:'candidate',text:'An earlier change goes first. Testing starts when this change reaches the front of the line.'}
 case 'slot':return {kind:'capacity',text:'All test slots were busy. Mainworks will try again without counting a failed attempt.'}
 case 'paused':return {kind:'paused',text:'New assignments are paused for this project. Testing starts after assignments resume.'}
 case 'parked':return {kind:'parked',text:parkedNote(w)}
 case 'attention':return {kind:'attention',text:'Blocked for human attention before testing. Testing can start once a person resolves it.'}
 case 'retry':return {kind:'retry',text:Date.parse(q.retry_at)>now?'Delayed retry. Eligible for testing after '+new Date(q.retry_at).toLocaleString()+'.':'Retry delay ended. Waiting for the Coordinator to pick it up.'}
 case 'dependency':return {kind:'dependency',text:'Waiting for #'+(q.needs||[]).join(', #')+' to pass its live check before testing.'}
 case 'assigned':return {kind:'assigned',text:'A Test Runner holds this assignment.'}
 case 'next':return {kind:'available',text:'Eligible now. The next free Test Runner can start this change. Compatible queued work can share that run when this project batches tests.'}
 }
 return {kind:'unknown',text:'Queued. Mainworks has not reported a specific reason.'}
}
