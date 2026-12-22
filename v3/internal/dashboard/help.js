// Keep help outside clipped panels. Leave the original text visible without JS.
let tipID = 0
class ContextHelp extends HTMLElement {
  connectedCallback() {
    const tip = document.createElement('span')
    tip.id = 'tip-' + ++tipID
    tip.role = 'tooltip'
    tip.textContent = this.textContent
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = 'i'
    button.setAttribute('aria-label', this.getAttribute('label'))
    button.setAttribute('aria-describedby', tip.id)
    this.replaceChildren(button, tip)
    tip.hidden = true

    const hide = () => { tip.scrollTop = 0; tip.hidden = true }
    const show = () => {
      if (tip.hidden) dismissHelp()
      tip.hidden = false
      const rect = button.getBoundingClientRect()
      tip.style.left = Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 12)) + 'px'
      const below = innerHeight - rect.bottom - 6
      const above = rect.top - 6
      const down = below >= above || below >= tip.scrollHeight + 2
      tip.style.maxHeight = Math.floor(down ? below : above) + 'px'
      tip.style.top = (down ? rect.bottom : rect.top - tip.offsetHeight) + 'px'
    }
    this.show = show
    this.onpointerenter = e => { if (e.pointerType === 'mouse') show() }
    this.onpointerleave = e => {
      if (e.pointerType !== 'mouse' || tip.hidden || document.activeElement === button) return
      hide()
      document.activeElement.closest('mw-help')?.show()
    }
    button.onkeydown = e => {
      // A keyboard action returns control to the focused help, even if
      // the pointer has temporarily previewed another explanation.
      if (!['ArrowDown','ArrowUp','PageDown','PageUp'].includes(e.key)) return
      if (tip.hidden) {
        if (!document.querySelector('mw-help span:not([hidden])')) return
        button.scrollIntoView({block:'center'})
        show()
        e.preventDefault()
      }
      if (tip.scrollHeight <= tip.clientHeight) return
      const step = {ArrowDown:40, ArrowUp:-40, PageDown:tip.clientHeight, PageUp:-tip.clientHeight}[e.key]
      e.preventDefault()
      tip.scrollTop += step
    }
    button.onfocus = show
    button.onclick = () => { button.focus(); show() }
    button.onblur = hide
  }
}
customElements.define('mw-help', ContextHelp)
function dismissHelp() {
  for (const tip of document.querySelectorAll('mw-help span:not([hidden])')) { tip.scrollTop = 0; tip.hidden = true }
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') dismissHelp() })
document.addEventListener('pointerdown', e => { if (!e.target.closest('mw-help')) dismissHelp() })
window.addEventListener('resize', dismissHelp)
function positionHelp() {
  const info = document.querySelector('mw-help:has(span:not([hidden]))')
  if (!info) return
  const rect = info.getBoundingClientRect()
  if (rect.bottom < 0 || rect.top > innerHeight) dismissHelp()
  else info.show()
}
window.addEventListener('scroll', positionHelp)
