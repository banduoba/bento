import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconChevronRight } from '../icons'
import FileIcon from './FileIcon'
import { menuPosition, submenuPosition } from '../contextMenuPosition'

function MenuButton({ item, onPick, onHover }) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`menu-item${item.danger ? ' danger' : ''}${item.iconPath || item.iconSpace ? ' has-icon' : ''}`}
      disabled={item.disabled}
      data-label={item.label}
      title={item.title || item.label}
      onMouseEnter={onHover}
      onClick={() => onPick(item)}
    >
      {item.checked !== undefined && <span className="menu-check">{item.checked ? '✓' : ''}</span>}
      {(item.iconPath || item.iconSpace) && <span className="menu-app-icon" aria-hidden="true">
        {item.iconPath && <FileIcon path={item.iconPath} ext="app" />}
      </span>}
      <span className="menu-label">{item.label}</span>
      {item.shortcut && <span className="sc">{item.shortcut}</span>}
    </button>
  )
}

function SubMenu({ items, onPick, onEnter, onLeave, anchorRef, rootRef }) {
  const ref = useRef(null)
  const [box, setBox] = useState(null)

  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current
      const anchor = anchorRef.current
      const parent = rootRef.current
      if (!el || !anchor || !parent) return
      setBox(submenuPosition(parent.getBoundingClientRect(), anchor.getBoundingClientRect(), el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight))
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [items, anchorRef, rootRef])

  const style = box ? box : { left: 8, top: 8, visibility: 'hidden' }
  const content = (
    <div ref={ref} className="menu submenu" style={style} role="menu"
      onMouseEnter={onEnter} onMouseLeave={onLeave} onMouseDown={(e) => e.stopPropagation()}>
      <MenuItems items={items} onPick={onPick} rootRef={ref} />
    </div>
  )
  return createPortal(content, document.body)
}

function MenuBranch({ item, open, onOpen, onToggle, onScheduleClose, onPick, rootRef }) {
  const anchorRef = useRef(null)

  return (
    <div ref={anchorRef} className={`menu-sub${open ? ' open' : ''}`} onMouseEnter={onOpen} onMouseLeave={onScheduleClose}>
      <button
        type="button"
        className="menu-item"
        data-label={item.label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onToggle()
        }}
      >
        <span className="menu-label">{item.label}</span>
        <span className="sc chev" aria-hidden="true">
          <IconChevronRight size={12} />
        </span>
      </button>
      {open && <SubMenu items={item.children} onPick={onPick} onEnter={onOpen} onLeave={onScheduleClose} anchorRef={anchorRef} rootRef={rootRef} />}
    </div>
  )
}

function ColorPalette({ item, onPick, onHover }) {
  return <div className="menu-color-palette" role="group" aria-label={item.label} onMouseEnter={onHover}>
    {item.colors.map(color => <button
      key={color.value}
      type="button"
      className={`menu-color${color.value === 0 ? ' remove-color' : ''}`}
      role={color.value === 0 ? 'menuitem' : 'menuitemcheckbox'}
      aria-label={color.label}
      aria-checked={color.value === 0 ? undefined : color.checked}
      title={color.label}
      onClick={() => onPick(color)}
    >
      {color.value === 0 ? <span aria-hidden="true">×</span> : <span className={`menu-color-swatch${color.value === 5 ? ' yellow' : ''}`} style={{ background: color.color }} aria-hidden="true">
        {color.checked === true ? '✓' : color.checked === 'mixed' ? '−' : ''}
      </span>}
    </button>)}
  </div>
}

function MenuItems({ items, onPick, rootRef }) {
  const [openKey, setOpenKey] = useState(null)
  const closeTimer = useRef(null)

  useEffect(() => () => clearTimeout(closeTimer.current), [])

  // 同级菜单项共享唯一展开的子菜单键：滑入任意相邻项或普通项时立刻切换，绝不同时高亮两个父项。
  const closeNow = () => {
    clearTimeout(closeTimer.current)
    setOpenKey(null)
  }
  const openBranch = (key) => {
    clearTimeout(closeTimer.current)
    setOpenKey(key)
  }
  const toggleBranch = (key) => {
    clearTimeout(closeTimer.current)
    setOpenKey((cur) => (cur === key ? null : key))
  }
  const scheduleClose = (key) => {
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      setOpenKey((cur) => (cur === key ? null : cur))
    }, 120)
  }

  return items.map((it, i) => {
    const key = `${it.label}-${i}`
    return it.sep ? (
      <hr key={`sep-${i}`} />
    ) : it.colors ? (
      <ColorPalette key={`colors-${i}`} item={it} onPick={onPick} onHover={closeNow} />
    ) : it.children ? (
      <MenuBranch
        key={key}
        item={it}
        open={openKey === key}
        onOpen={() => openBranch(key)}
        onToggle={() => toggleBranch(key)}
        onScheduleClose={() => scheduleClose(key)}
        onPick={onPick}
        rootRef={rootRef}
      />
    ) : (
      <MenuButton key={key} item={it} onPick={onPick} onHover={closeNow} />
    )
  })
}

export default function ContextMenu({ menu, onClose, keyboard = false }) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ left: menu.x, top: menu.y })

  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current
      if (!el) return
      const r = el.getBoundingClientRect()
      setPos(menuPosition(menu.x, menu.y, r.width, r.height, window.innerWidth, window.innerHeight))
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [menu])

  useEffect(() => {
    const close = (e) => onClose(e)
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (keyboard) {
          e.preventDefault()
          e.stopPropagation()
        }
        onClose(e)
      } else if (keyboard && e.key === 'Tab') onClose(e)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu, onClose, keyboard])

  useEffect(() => {
    if (keyboard) ref.current?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [keyboard])

  const onPick = (item) => {
    onClose({ type: 'pick' })
    item.action?.()
  }

  return (
    <div
      ref={ref}
      className="menu"
      style={pos}
      role="menu"
      onKeyDown={keyboard ? (e) => {
        // Pane-local menus are not tracked by App's global shortcut handler.
        e.stopPropagation()
        if (e.key === 'Escape' || e.key === 'Tab') {
          if (e.key === 'Escape') e.preventDefault()
          onClose(e)
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        const buttons = [...ref.current.querySelectorAll('button:not(:disabled)')]
        const active = buttons.indexOf(ref.current.ownerDocument.activeElement)
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
          : (active + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus({ preventScroll: true })
      } : undefined}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault()
        if (keyboard) e.stopPropagation()
      }}
    >
      <MenuItems items={menu.items} onPick={onPick} rootRef={ref} />
    </div>
  )
}
