import { ArrowDown, ArrowUp, ClipboardPaste, Columns2, Copy, Radio, RotateCw, Rows2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { layoutRects, ratioAt, type Divider, type Rect } from '../lib/paneLayout'
import { useT } from '../lib/useT'
import { closeTab, connectTab, reconnectTab, splitTab } from '../store/actions'
import { useApp, type Tab } from '../store/appStore'
import { registry } from '../terminal/registry'
import { ContextMenu, type MenuEntry } from './ContextMenu'
import { Welcome } from './Welcome'

const FULL: Rect = { left: 0, top: 0, width: 1, height: 1 }
const pct = (n: number): string => `${n * 100}%`

interface PaneMenu {
  tabId: string
  x: number
  y: number
}

interface TerminalViewProps {
  tab: Tab
  /** Where the pane sits in the terminal area. */
  rect: Rect
  /** Its tab is the one on screen. */
  shown: boolean
  /** It has the focus. */
  active: boolean
  /** It shares its tab with other panes. */
  split: boolean
  findOpen: boolean
  onMenu(menu: PaneMenu): void
}

function TerminalView({ tab, rect, shown, active, split, findOpen, onMenu }: TerminalViewProps) {
  const tabId = tab.id
  const innerRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef(onMenu)
  menuRef.current = onMenu

  useEffect(() => {
    const inner = innerRef.current
    if (!inner) return
    const entry = registry.attach(tabId, inner)
    if (!entry) return
    let raf = 0
    const scheduleFit = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => registry.fit(tabId))
    }
    const ro = new ResizeObserver(scheduleFit)
    ro.observe(inner)
    const resizeSub = entry.term.onResize(({ cols, rows }) => window.xmt.term.resize(tabId, cols, rows))
    const selSub = entry.term.onSelectionChange(() => {
      if (useApp.getState().settings.copyOnSelect && entry.term.hasSelection()) {
        void navigator.clipboard.writeText(entry.term.getSelection())
      }
    })
    // Right click opens the pane's menu; with "right-click paste" on it pastes, and Shift brings the menu.
    const onContext = (e: MouseEvent): void => {
      e.preventDefault()
      if (!useApp.getState().settings.pasteOnRightClick || e.shiftKey) {
        menuRef.current({ tabId, x: e.clientX, y: e.clientY })
        return
      }
      if (entry.term.hasSelection()) {
        void navigator.clipboard.writeText(entry.term.getSelection())
        entry.term.clearSelection()
      } else {
        void navigator.clipboard.readText().then((text) => text && entry.term.paste(text))
      }
    }
    inner.addEventListener('contextmenu', onContext)
    if (entry.needsConnect) {
      requestAnimationFrame(() => {
        registry.fit(tabId)
        connectTab(tabId)
      })
    }
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      resizeSub.dispose()
      selSub.dispose()
      inner.removeEventListener('contextmenu', onContext)
    }
  }, [tabId])

  useEffect(() => {
    if (!active) return
    const raf = requestAnimationFrame(() => {
      registry.fit(tabId)
      registry.focus(tabId)
    })
    return () => cancelAnimationFrame(raf)
  }, [active, tabId])

  const focus = (): void => {
    const store = useApp.getState()
    if (store.activeId !== tabId) store.setActive(tabId)
    registry.focus(tabId)
  }

  return (
    <div
      className={`term-pane ${shown ? 'shown' : ''} ${split ? 'split' : ''} ${active ? 'focused' : ''}`}
      data-pane={tabId}
      style={{ left: pct(rect.left), top: pct(rect.top), width: pct(rect.width), height: pct(rect.height) }}
    >
      <div className={`term-host ${active ? 'active' : ''}`} onMouseDown={focus}>
        <div ref={innerRef} style={{ width: '100%', height: '100%' }} />
      </div>
      {shown && <DisconnectedOverlay tab={tab} />}
      {active && findOpen && <FindBar tabId={tabId} />}
    </div>
  )
}

/** The lines between the panes of a split tab; dragging one resizes the two parts it separates. */
function PaneDividers({ group, dividers, areaRef }: { group: string; dividers: Divider[]; areaRef: RefObject<HTMLElement | null> }) {
  const setPaneRatio = useApp((s) => s.setPaneRatio)

  const startDrag = (divider: Divider, e: ReactPointerEvent<HTMLDivElement>): void => {
    const area = areaRef.current?.getBoundingClientRect()
    if (e.button !== 0 || !area || area.width === 0 || area.height === 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    handle.classList.add('dragging')
    const move = (ev: PointerEvent): void => {
      const at = divider.dir === 'row' ? (ev.clientX - area.left) / area.width : (ev.clientY - area.top) / area.height
      setPaneRatio(group, divider.path, ratioAt(divider, at))
    }
    const stop = (): void => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', stop)
      handle.removeEventListener('pointercancel', stop)
      handle.classList.remove('dragging')
      const activeId = useApp.getState().activeId
      if (activeId) registry.focus(activeId)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
  }

  return (
    <>
      {dividers.map((d) => (
        <div
          key={d.path}
          className={`pane-divider ${d.dir}`}
          data-path={d.path}
          role="separator"
          aria-orientation={d.dir === 'row' ? 'vertical' : 'horizontal'}
          style={
            d.dir === 'row'
              ? { left: pct(d.at), top: pct(d.area.top), height: pct(d.area.height) }
              : { top: pct(d.at), left: pct(d.area.left), width: pct(d.area.width) }
          }
          onPointerDown={(e) => startDrag(d, e)}
          onDoubleClick={() => setPaneRatio(group, d.path, 0.5)}
        />
      ))}
    </>
  )
}

function DisconnectedOverlay({ tab }: { tab: Tab }) {
  const t = useT()
  if (tab.status !== 'closed' && tab.status !== 'error') return null
  return (
    <div className="term-overlay">
      <span className={`dot ${tab.status}`} />
      <span className="msg truncate">{tab.message ?? t('sessionEnded')}</span>
      <button className="btn sm primary" onClick={() => reconnectTab(tab.id)}>
        <RotateCw size={13} /> {t('reconnect')}
      </button>
      <button className="btn sm ghost" onClick={() => closeTab(tab.id)} title={`${t('closeTab')} ⌘W`}>
        <X size={13} />
      </button>
    </div>
  )
}

function FindBar({ tabId }: { tabId: string }) {
  const t = useT()
  const setFindOpen = useApp((s) => s.setFindOpen)
  const [query, setQuery] = useState('')
  const search = registry.get(tabId)?.search
  const opts = {
    decorations: {
      matchBackground: '#fbbf2433',
      activeMatchBackground: '#fbbf24aa',
      matchOverviewRuler: '#fbbf24',
      activeMatchColorOverviewRuler: '#f59e0b'
    }
  }

  const close = (): void => {
    search?.clearDecorations()
    setFindOpen(false)
    registry.focus(tabId)
  }

  return (
    <div className="find-bar">
      <input
        autoFocus
        value={query}
        placeholder={t('findPlaceholder')}
        onChange={(e) => {
          setQuery(e.target.value)
          if (e.target.value) search?.findNext(e.target.value, { ...opts, incremental: true })
          else search?.clearDecorations()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close()
          if (e.key === 'Enter' && query) {
            if (e.shiftKey) search?.findPrevious(query, opts)
            else search?.findNext(query, opts)
          }
        }}
      />
      <button className="icon-btn sm" onClick={() => query && search?.findPrevious(query, opts)} title={`${t('findPrev')} ⇧↩`}>
        <ArrowUp size={13} />
      </button>
      <button className="icon-btn sm" onClick={() => query && search?.findNext(query, opts)} title={`${t('findNext')} ↩`}>
        <ArrowDown size={13} />
      </button>
      <button className="icon-btn sm" onClick={close} title={`${t('close')} esc`}>
        <X size={13} />
      </button>
    </div>
  )
}

export function TerminalArea() {
  const t = useT()
  const tabs = useApp((s) => s.tabs)
  const activeId = useApp((s) => s.activeId)
  const layouts = useApp((s) => s.layouts)
  const findOpen = useApp((s) => s.findOpen)
  const broadcast = useApp((s) => s.broadcast)
  const areaRef = useRef<HTMLElement>(null)
  const [menu, setMenu] = useState<PaneMenu | null>(null)
  const active = tabs.find((tab) => tab.id === activeId)
  const activeLayout = active ? layouts[active.group] : undefined
  const placed = useMemo(() => {
    const out: Record<string, ReturnType<typeof layoutRects>> = {}
    for (const [group, layout] of Object.entries(layouts)) out[group] = layoutRects(layout)
    return out
  }, [layouts])

  const closeMenu = useCallback(() => {
    setMenu(null)
    // The menu took the keyboard focus; give it back to whichever pane is current now.
    requestAnimationFrame(() => {
      const store = useApp.getState()
      if (store.activeId && !store.dialog) registry.focus(store.activeId)
    })
  }, [])

  const menuTab = menu ? tabs.find((tab) => tab.id === menu.tabId) : undefined
  const menuItems = (tab: Tab): MenuEntry[] => {
    const term = registry.get(tab.id)?.term
    const items: MenuEntry[] = []
    if (term?.hasSelection()) {
      items.push({ label: t('copy'), icon: <Copy size={14} />, onClick: () => void navigator.clipboard.writeText(term.getSelection()) })
    }
    items.push({
      label: t('paste'),
      icon: <ClipboardPaste size={14} />,
      onClick: () => void navigator.clipboard.readText().then((text) => text && term?.paste(text))
    })
    if (tab.kind !== 'http') {
      items.push(
        'separator',
        { label: t('splitHorizontally'), icon: <Rows2 size={14} />, onClick: () => splitTab(tab.id, 'column') },
        { label: t('splitVertically'), icon: <Columns2 size={14} />, onClick: () => splitTab(tab.id, 'row') }
      )
    }
    const split = Boolean(layouts[tab.group])
    items.push('separator', { label: t(split ? 'closePane' : 'closeTab'), icon: <X size={14} />, danger: true, onClick: () => closeTab(tab.id) })
    return items
  }

  return (
    <section className="terminal-area" ref={areaRef}>
      {broadcast && (
        <div className="broadcast-banner">
          <Radio size={13} /> {t('broadcastOn')}
        </div>
      )}
      {tabs.map((tab) => (
        <TerminalView
          key={tab.id}
          tab={tab}
          rect={placed[tab.group]?.panes.get(tab.id) ?? FULL}
          shown={tab.group === active?.group}
          active={tab.id === activeId}
          split={Boolean(layouts[tab.group])}
          findOpen={findOpen}
          onMenu={setMenu}
        />
      ))}
      {active && activeLayout && <PaneDividers group={active.group} dividers={placed[active.group].dividers} areaRef={areaRef} />}
      {!active && <Welcome />}
      {menu && menuTab && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menuTab)} onClose={closeMenu} />}
    </section>
  )
}
