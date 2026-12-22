// Both catalogs keep the complete filtered list locally. Only mount one page.
function tablePager(root,change){
 root.classList.add('pager')
 root.innerHTML='<label>Rows <select aria-label="Rows per page"><option>20</option><option selected>40</option><option>80</option></select></label><small id="range" role="status"></small><button id="prev">Previous</button><button id="next">Next</button>'
 const size=root.querySelector('select'),prev=root.querySelector('#prev'),next=root.querySelector('#next')
 let offset=0
 size.onchange=()=>change(0)
 prev.onclick=()=>change(offset-Number(size.value))
 next.onclick=()=>change(offset+Number(size.value))
 return (rows,start=0)=>{
  const n=Number(size.value)
  offset=Math.floor(Math.max(0,Math.min(start,rows.length-1))/n)*n
  const end=Math.min(offset+n,rows.length)
  const focused=document.activeElement
  prev.disabled=offset===0
  next.disabled=end===rows.length
  if((focused===prev||focused===next)&&focused.disabled){
   const fallback=!prev.disabled?prev:!next.disabled?next:size
   fallback.focus({preventScroll:true})
  }
  const range=rows.length?(offset+1)+'–'+end+' of '+rows.length:'0 of 0'
  const status=root.querySelector('#range')
  if(status.textContent!==range)status.textContent=range
  return {items:rows.slice(offset,end),offset}
 }
}
