import useFileLabels from '../useFileLabels'
import { fileLabelStyle } from '../fileLabels'
import FileLabelDot from './FileLabelDot'
import { shortcutLabel } from '../keyBindings'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Channel } from '@tauri-apps/api/core'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { trace, makeDragPreview, fallbackPreview, runNativeDrag } from '../nativeDrag'
import { api, hasTauri } from '../api'
import { LIST_ROW_HEIGHT } from '../shortcuts'
import { changedDirectories, marqueePaths, paneToastPosition } from '../paneFeedback'
import { setWatch, clearWatch, onFsChange } from '../fsWatch'
import { applyDirDelta, normalizeFsChanges } from '../fsApply'
import { applyOverlay, nextLoadRequestId, noteDelta, reduceLoadBatches, shouldRestartLoad } from '../dirLoad'
import { fmtSize, fmtDate, basename, parentPath, labelOf, makeMatcher, copyText, kindOf, splitName } from '../format'
import { COL_MIN, COL_MAX, DEFAULT_COLS, applyColVars, fitColumns, normalizeCols, normalizeVis } from '../columns'
import { IconCheck, IconChevronLeft, IconChevronRight, IconCopy, IconFolder, IconSearch, IconTabStacked, IconTabTop } from '../icons'
import FileIcon from './FileIcon'
import InlineRename from './InlineRename'
import ContextMenu from './ContextMenu'
import { ColumnView, IconView } from './ViewSurfaces'

const MIME = 'application/x-bento'
const NAME_COLLATOR = new Intl.Collator('zh-CN', { numeric: true })
const KIND_COLLATOR = new Intl.Collator('zh-CN')

function sortEntries(list, key, dir) {
  const f = dir === 'asc' ? 1 : -1
  // 文件与文件夹按所选规则统一混排（Finder/QSpace 惯例）
  return [...list].sort((a, b) => {
    let c = 0
    if (key === 'size') c = a.size - b.size
    else if (key === 'mtime') c = a.mtime_ms - b.mtime_ms
    else if (key === 'btime') c = (a.btime_ms || 0) - (b.btime_ms || 0)
    else if (key === 'kind') c = KIND_COLLATOR.compare(kindOf(a), kindOf(b)) || NAME_COLLATOR.compare(a.name, b.name)
    else c = NAME_COLLATOR.compare(a.name, b.name)
    return c * f
  })
}

export default function Pane({
  index,
  area,
  pane,
  viewMode = 'list',
  home,
  cfg,
  tabStyle = 'stacked',
  onTabStyleChange,
  focused,
  selection,
  filter,
  renaming,
  tick,
  directoryVersions = {},
  directoryKeyFor,
  cutSet,
  editPathSignal,
  flash,
  reveal,
  onHistoryReady,
  onRevealDone,
  springOpen = null,
  springHover = null,
  onFocus,
  onNav,
  onBack,
  onForward,
  onParent,
  columnNavigate,
  onOpen,
  onSelect,
  onMenu,
  onBlankMenu,
  onTabMenu,
  onNewTab,
  onCloseTab,
  onSwitchTab,
  onDropTransfer,
  onFilter,
  onSort,
  onColWidths,
  onColMenu,
  onStats,
  onRowsCache,
  onActiveDirectory,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
}) {
  const [entries, setEntries] = useState(null)
  const [loadProgress, setLoadProgress] = useState(null) // { total, live } | null。live 时列表随批次增长
  const [error, setError] = useState(null)
  const loadStateRef = useRef(null)
  const beginLoadRef = useRef(() => 0)
  const cancelLoadRef = useRef(() => {})
  const folderKeyRef = useRef('')
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const [dropTarget, setDropTarget] = useState(null) // 'bg' | 文件夹路径
  const [editingPath, setEditingPath] = useState(null) // 非空 = 地址栏编辑中
  const [pathError, setPathError] = useState(null) // 回车跳转失败时的行内错误，保留输入
  const [pathFocusNonce, setPathFocusNonce] = useState(0) // ⌘L / 铅笔：进入编辑后聚焦并全选
  const [completions, setCompletions] = useState(null) // { base, matches, active } Tab 候选；active < 0 表示还没选定一条
  const completionsRef = useRef(null) // 与 state 同步，连按 Tab 时不用等下一次渲染
  const editSeq = useRef(0) // 作废过期的 resolve（继续输入、Esc、再次 ⌘L）
  const completeSeq = useRef(0) // 作废过期的补全
  const pathEditClosed = useRef(false)
  const caretRef = useRef(null) // 补全写入后把光标放到末尾，避免沿用进入编辑时的全选
  const suggestRef = useRef(null)
  const [collapsedCount, setCollapsedCount] = useState(0) // 面包屑溢出时折叠的前置层级数
  const [copiedPath, setCopiedPath] = useState(null) // 行内复制路径反馈
  const [copyToast, setCopyToast] = useState(null) // { path, x, y, placeLeft } 锚定按钮的提示条
  const [expandedDirs, setExpandedDirs] = useState(() => new Set()) // 树形展开的文件夹
  const springOwned = useRef(new Set()) // only folders opened by the current drag
  const springCloseTimers = useRef(new Map())
  const [kidsVersion, setKidsVersion] = useState(0)
  const [activity, setActivity] = useState({}) // dirPath -> 递归活动时间(ms)，后台懒加载
  const kidsRef = useRef({}) // dirPath -> 子条目数组（null=载入中）
  const kidsLoadsRef = useRef({}) // 每个展开目录只接收最新请求，并重放等待期间的增量
  const copyTimer = useRef(null)
  const toastTimer = useRef(null)
  completionsRef.current = completions
  const setCompletionList = (next) => {
    completionsRef.current = next
    setCompletions(next)
  }
  const showCopyToast = (path, btnRect) => {
    setCopiedPath(path)
    const paneRect = paneElRef.current?.getBoundingClientRect()
    if (!paneRect) return
    const pos = paneToastPosition(paneRect, btnRect)
    setCopyToast({ path, x: pos.x - paneRect.left, y: pos.y - paneRect.top, maxWidth: pos.maxWidth })
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopiedPath(null), 1200)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setCopyToast(null), 2200)
  }
  const [moreMenu, setMoreMenu] = useState(null) // { x, y, segs } 折叠层级的悬停列表
  const [clickFocus, setClickFocus] = useState(null) // 最近一次点击的行；键盘移动选择后若不在选区里则回退到当前选中项
  const moreTimer = useRef(null)
  const anchorRef = useRef(null)
  const scrollRef = useRef(null)
  const crumbsRef = useRef(null)
  const renameRef = useRef(null)
  const pathInputRef = useRef(null)
  const pathRevealFrame = useRef(null)
  const pathMenuButton = useRef(null)
  const [pathMenu, setPathMenu] = useState(null)
  const cancelPathReveal = () => {
    if (pathRevealFrame.current != null) cancelAnimationFrame(pathRevealFrame.current)
    pathRevealFrame.current = null
  }
  const innerRef = useRef(null)


  // ---------- 行原生拖拽（拖出到其他软件/本应用窗格） ----------
  const rowDragRef = useRef(null)
  const rowSuppressRef = useRef(false)
  const [draggingPaths, setDraggingPaths] = useState(() => new Set())
  useEffect(() => {
    let live = true
    let suppressTimer
    const finishDrag = (d) => {
      if (!live || rowDragRef.current !== d) return
      rowDragRef.current = null
      setDraggingPaths(new Set())
      suppressTimer = setTimeout(() => {
        rowSuppressRef.current = false
      }, 0)
    }
    const onMove = (e) => {
      const d = rowDragRef.current
      if (!d || d.started) return
      if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) >= 3) {
        d.started = true
        trace(`row-dragstart ${d.paths.length} paths`)
        rowSuppressRef.current = true
        clearTimeout(suppressTimer)
        setDraggingPaths(new Set(d.paths))
        d.preview.then((icon) => {
          if (!live || rowDragRef.current !== d) return
          d.nativeStarted = true
          // Promise 仅表示会话启动；结束/取消由原生回调通知。
          return runNativeDrag(d.paths, icon, () => finishDrag(d))
        })
      }
    }
    const onUp = () => {
      const d = rowDragRef.current
      if (d && !d.nativeStarted) finishDrag(d)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      live = false
      clearTimeout(suppressTimer)
      rowDragRef.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  const beginRowDrag = (e, entry) => {
    // A physical press starts a new gesture even if an older native session
    // has not delivered its ended callback yet.
    rowSuppressRef.current = false
    const paths = selection?.has(entry.path) && selection.size > 1 ? [...selection] : [entry.path]
    const preview = makeDragPreview(paths.length, entry.is_dir).catch((err) => {
      trace(`makeDragPreview failed: ${err?.message || err}`)
      return fallbackPreview(entry.is_dir)
    })
    rowDragRef.current = { x: e.clientX, y: e.clientY, paths, preview, started: false }
    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !selection?.has(entry.path)) {
      setClickFocus(entry.path)
      onSelect(tab.id, new Set([entry.path]))
    }
  }

  // ---------- 列：宽度可拖动、可勾选显示、窗格太窄自动隐藏次要列（松手后按当前文件夹记住） ----------
  const isStacked = tabStyle !== 'top'
  const colsInnerRef = useRef(null)
  const paneElRef = useRef(null)
  const stackMainRef = useRef(null)
  const [paneW, setPaneW] = useState(0)
  useLayoutEffect(() => {
    const el = (isStacked && stackMainRef.current) || paneElRef.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setPaneW(Math.round(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [isStacked])
  const prevTabIdxRef = useRef(pane.active)
  const [flipAnim, setFlipAnim] = useState(null)
  useEffect(() => {
    const prev = prevTabIdxRef.current
    prevTabIdxRef.current = pane.active
    if (isStacked && prev !== pane.active) {
      setFlipAnim((cur) => ({ dir: pane.active > prev ? 'right' : 'left', seq: (cur?.seq || 0) + 1 }))
    }
  }, [pane.active, isStacked])
  const flipLockRef = useRef(0)
  const stepStackedTab = (delta) => {
    if (pane.tabs.length <= 1) return false
    const next = Math.max(0, Math.min(pane.tabs.length - 1, pane.active + delta))
    if (next === pane.active) return false
    onFocus(index)
    onSwitchTab(index, next)
    return true
  }
  const onSpineWheel = (e) => {
    if (pane.tabs.length <= 1) return
    const primary = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY
    if (Math.abs(primary) < 8) return
    e.preventDefault()
    e.stopPropagation()
    const now = Date.now()
    if (now - flipLockRef.current < 220) return
    if (stepStackedTab(primary > 0 ? 1 : -1)) flipLockRef.current = now
  }
  const onStackMainWheel = (e) => {
    if (!isStacked || pane.tabs.length <= 1 || viewMode === 'columns') return
    if (Math.abs(e.deltaX) < 24 || Math.abs(e.deltaX) <= Math.abs(e.deltaY) * 1.4) return
    const scroller = e.target?.closest?.('.rows, .crumbs, .icon-view')
    if (scroller && scroller.scrollWidth > scroller.clientWidth + 2) return
    const now = Date.now()
    if (now - flipLockRef.current < 280) return
    if (stepStackedTab(e.deltaX > 0 ? 1 : -1)) {
      e.preventDefault()
      flipLockRef.current = now
    }
  }
  const shownCols = fitColumns(normalizeVis(pane.colVisible), normalizeCols(pane.colWidths), paneW)
  const shownKey = shownCols.join(',')
  // 列模板写成该窗格根元素上的 CSS 变量；每个窗格各存各的（pane.colWidths / pane.colVisible）
  useLayoutEffect(() => {
    if (paneElRef.current) applyColVars(pane.colWidths, paneElRef.current, shownCols)
  }, [pane.colWidths, shownKey])
  const startColResize = (e, key) => {
    e.preventDefault()
    e.stopPropagation()
    const cur = normalizeCols(pane.colWidths)
    const startW = cur[key] ?? e.currentTarget.parentElement.getBoundingClientRect().width // 名称列自适应时取当前实际宽度
    const startX = e.clientX
    const [lo, hi] = key === 'name' ? [120, 1600] : [COL_MIN, COL_MAX]
    let next = cur
    document.body.classList.add('col-resizing')
    const onMove = (ev) => {
      next = { ...cur, [key]: Math.max(lo, Math.min(hi, Math.round(startW + ev.clientX - startX))) }
      applyColVars(next, paneElRef.current) // 拖动中只改本窗格的 CSS 变量，松手才写配置
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('col-resizing')
      onColWidths?.(next)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const resetCol = (key) => {
    const cur = normalizeCols(pane.colWidths)
    onColWidths?.({ ...cur, [key]: DEFAULT_COLS[key] })
  }
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = () => {
      if (colsInnerRef.current) colsInnerRef.current.style.transform = `translateX(${-el.scrollLeft}px)`
    }
    el.addEventListener('scroll', sync, { passive: true })
    return () => el.removeEventListener('scroll', sync)
  }, [])

  // ---------- 空白处拖拽框选（rubber band） ----------
  const rowsRef = useRef([])
  const marqueeRef = useRef(null)
  const [marqueeRect, setMarqueeRect] = useState(null)
  const suppressClickRef = useRef(false)

  const onMarqueeMove = (e) => {
    const m = marqueeRef.current
    const el = scrollRef.current
    if (!m || !el) return
    const rect = el.getBoundingClientRect()
    m.cx1 = e.clientX
    m.cy1 = e.clientY
    m.y1 = e.clientY - rect.top + el.scrollTop
    if (Math.abs(m.cx1 - m.cx0) > 3 || Math.abs(m.cy1 - m.cy0) > 3) m.moved = true
    setMarqueeRect({
      x: Math.min(m.cx0, m.cx1),
      y: Math.min(m.cy0, m.cy1),
      w: Math.abs(m.cx1 - m.cx0),
      h: Math.abs(m.cy1 - m.cy0),
    })
    const list = rowsRef.current
    if (!list.length) return
    const yA = Math.min(m.y0, m.y1)
    const yB = Math.max(m.y0, m.y1)
    const next = new Set(marqueePaths(list, yA, yB))
    anchorRef.current = Math.min(list.length - 1, Math.ceil(yB / LIST_ROW_HEIGHT) - 1)
    onSelect(tab.id, next)
  }

  const onMarqueeUp = () => {
    window.removeEventListener('mousemove', onMarqueeMove)
    window.removeEventListener('mouseup', onMarqueeUp)
    const m = marqueeRef.current
    if (m && !m.moved) {
      onSelect(tab.id, new Set()) // 空白处单击 = 取消选择
    }
    if (m && m.moved) {
      suppressClickRef.current = true
      setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    }
    marqueeRef.current = null
    setMarqueeRect(null)
  }

  const startMarquee = (e) => {
    if (e.button !== 0) return
    const el = scrollRef.current
    if (!el) return
    onFocus(index)
    const rect = el.getBoundingClientRect()
    marqueeRef.current = {
      cx0: e.clientX,
      cy0: e.clientY,
      y0: e.clientY - rect.top + el.scrollTop,
      cx1: e.clientX,
      cy1: e.clientY,
      y1: e.clientY - rect.top + el.scrollTop,
      moved: false,
      onMove: onMarqueeMove,
      onUp: onMarqueeUp,
    }
    window.addEventListener('mousemove', onMarqueeMove)
    window.addEventListener('mouseup', onMarqueeUp)
  }

  const tab = pane.tabs[pane.active] || pane.tabs[0]

  // 移动成功后先从当前列表拿掉源路径，不必等目录重读返回。
  useEffect(() => {
    const onMoved = (event) => {
      const gone = new Set(event.detail?.paths || [])
      if (!gone.size) return
      setEntries((prev) => {
        if (!prev) return prev
        const next = prev.filter((entry) => !gone.has(entry.path))
        return next.length === prev.length ? prev : next
      })
      let changed = false
      for (const dir of Object.keys(kidsRef.current)) {
        const kids = kidsRef.current[dir]
        if (!Array.isArray(kids)) continue
        const next = kids.filter((entry) => !gone.has(entry.path))
        if (next.length !== kids.length) {
          kidsRef.current[dir] = next
          changed = true
        }
      }
      if (changed) setKidsVersion((v) => v + 1)
    }
    window.addEventListener('bento-moved', onMoved)
    return () => window.removeEventListener('bento-moved', onMoved)
  }, [])

  // 打开目录：第一批先画出来，其余约 500 条一批补上。刷新同一目录时先留着旧列表，扫完再换。
  // request id 对不上、或这次加载已取消，就丢掉批次。切走时再通知后端停掉还没扫完的批。
  const cancelLoad = (id) => {
    if (id == null) return
    const session = loadStateRef.current
    if (session && session.id === id) {
      session.cancelled = true
      if (session.raf) cancelAnimationFrame(session.raf)
      session.raf = 0
    }
    api.cancelListDir(id).catch(() => {})
  }
  const beginLoad = (path, showHidden, blank, tabId, sortKey, sortDir) => {
    const prev = loadStateRef.current
    if (prev && !prev.settled && !prev.cancelled) {
      prev.cancelled = true
      if (prev.raf) cancelAnimationFrame(prev.raf)
      prev.raf = 0
      api.cancelListDir(prev.id).catch(() => {})
    }
    const id = nextLoadRequestId()
    const paintLive = !!blank
    const session = {
      id,
      tabId,
      path,
      showHidden,
      sortKey: sortKey || 'name',
      sortDir: sortDir || 'asc',
      cancelled: false,
      done: false,
      settled: false,
      commandFinished: false,
      sawBatch: false,
      streamDone: false,
      paintStarted: false,
      raf: 0,
      total: null,
      built: [],
      removes: new Set(),
      upserts: new Map(),
    }
    loadStateRef.current = session
    if (blank) {
      entriesRef.current = null
      setEntries(null)
    }
    setError(null)
    setLoadProgress({ total: null, live: paintLive })
    const pending = []
    const flush = () => {
      if (session.cancelled || loadStateRef.current !== session) return
      const batches = pending.splice(0)
      if (!batches.length) {
        const next = reduceLoadBatches(session.built, [], session, showHidden)
        if (next !== session.built) {
          session.built = next
          if (paintLive || session.settled) setEntries(next)
        }
        return
      }
      session.built = reduceLoadBatches(session.built, batches, session, showHidden)
      session.sawBatch = true
      const last = batches[batches.length - 1]
      if (typeof last?.total === 'number') session.total = last.total
      if (batches.some((batch) => batch?.done)) session.streamDone = true
      // 打开目录时每批都画。刷新时先攒着，最终批次提交时再换。
      if (paintLive) setEntries(session.built)
      if (!session.settled) {
        setLoadProgress(session.streamDone ? null : { total: session.total, live: paintLive, waiting: session.commandFinished })
      }
    }
    const commit = () => {
      if (!session.streamDone || session.settled || session.cancelled || loadStateRef.current !== session) return
      if (session.raf) cancelAnimationFrame(session.raf)
      session.raf = 0
      flush()
      if (session.sawBatch) setEntries(session.built)
      else if (paintLive) setEntries([])
      session.settled = true
      session.done = true
      setLoadProgress(null)
    }
    const channel = hasTauri ? new Channel() : { onmessage: null }
    channel.onmessage = (batch) => {
      if (session.settled || session.cancelled || loadStateRef.current !== session) return
      pending.push(batch)
      const flushNow = !session.paintStarted || !!batch?.done
      session.paintStarted = true
      if (flushNow) {
        if (session.raf) cancelAnimationFrame(session.raf)
        session.raf = 0
        flush()
        if (batch?.done) commit()
        return
      }
      if (!session.raf) {
        session.raf = requestAnimationFrame(() => {
          session.raf = 0
          flush()
        })
      }
    }
    api
      .listDirStream(path, showHidden, id, session.sortKey, session.sortDir, channel)
      .then(() => {
        if (session.settled || session.cancelled || loadStateRef.current !== session) return
        session.commandFinished = true
        if (session.raf) cancelAnimationFrame(session.raf)
        session.raf = 0
        flush()
        // invoke 和 Channel 的大包 fetch 独立结束。只有最终批次已提交才算完成。
        if (session.streamDone) commit()
        else setLoadProgress({ total: session.total, live: paintLive, waiting: true })
      })
      .catch((err) => {
        if (session.settled || session.cancelled || loadStateRef.current !== session) return
        if (session.raf) cancelAnimationFrame(session.raf)
        session.raf = 0
        flush()
        session.settled = true
        session.done = false
        setLoadProgress(null)
        setError(String(err))
        if (session.sawBatch) setEntries(session.built)
        else if (paintLive) setEntries([])
      })
    return id
  }
  beginLoadRef.current = beginLoad
  cancelLoadRef.current = cancelLoad

  // watcher 可在同一目录里替换请求；卸载必须取消此刻活动的请求，而不是初次打开时的 id。
  useLayoutEffect(() => () => {
    kidsLoadsRef.current = {}
    cancelLoadRef.current(loadStateRef.current?.id)
  }, [])

  // layout 阶段就清掉上一个目录，避免画出一帧旧列表。请求本身仍然是异步的。
  // 排序放进依赖：视图设置会在这次导航的父级 layout 里改 sortKey。扫描还没结束就改用新排序。
  // 目录已经列完时，点表头只在前端重排，不重新读盘。
  const tickSeenRef = useRef(tick)
  useLayoutEffect(() => {
    const key = `${tab.id}\0${tab.path}\0${cfg.showHidden ? 1 : 0}`
    const folderChanged = folderKeyRef.current !== key
    folderKeyRef.current = key
    const tickChanged = tickSeenRef.current !== tick
    tickSeenRef.current = tick
    const session = loadStateRef.current
    const inFlight =
      !!session &&
      !session.settled &&
      session.tabId === tab.id &&
      session.path === tab.path &&
      !!session.showHidden === !!cfg.showHidden
    if (
      !shouldRestartLoad({
        folderChanged,
        tickChanged,
        hasEntries: entriesRef.current != null,
        inFlight,
      })
    ) {
      return
    }
    const blank = folderChanged || entriesRef.current == null
    setError(null)
    anchorRef.current = null
    beginLoadRef.current(tab.path, cfg.showHidden, blank, tab.id, tab.sortKey, tab.sortDir)
  }, [tab.id, tab.path, cfg.showHidden, tick, tab.sortKey, tab.sortDir])

  const rows = useMemo(() => {
    const base = entries || []
    const match = makeMatcher(filter)
    if (viewMode !== 'list') return sortEntries(match ? base.filter(e => match(e.name)) : base, tab.sortKey, tab.sortDir)
    // 筛选时使用平铺列表
    if (match) return sortEntries(base.filter((e) => match(e.name)), tab.sortKey, tab.sortDir)
    // 树形展开：已展开文件夹的子条目就地插入
    const build = (list, depth) => {
      const withTimes = list.map((e) =>
        e.is_dir && activity[e.path] != null ? { ...e, mtime_ms: activity[e.path], btime_ms: activity[e.path] } : e
      )
      const out = []
      for (const e of sortEntries(withTimes, tab.sortKey, tab.sortDir)) {
        out.push({ ...e, depth })
        if (e.is_dir && expandedDirs.has(e.path)) {
          const kids = kidsRef.current[e.path]
          if (kids === null) out.push({ path: e.path + '/:loading', name: '载入中…', isPseudo: true, depth: depth + 1 })
          else if (kids.length === 0) out.push({ path: e.path + '/:empty', name: '（空文件夹）', isPseudo: true, depth: depth + 1 })
          else out.push(...build(kids, depth + 1))
        }
      }
      return out
    }
    return build(base, 0)
  }, [entries, filter, tab.sortKey, tab.sortDir, expandedDirs, kidsVersion, activity, viewMode])
  rowsRef.current = rows

  const [columnRows, setColumnRows] = useState([])
  const [columnDirectory, setColumnDirectory] = useState(null)
  const effectiveRows = viewMode === 'columns' ? columnRows : rows
  const entryMap = useMemo(() => {
    const m = {}
    for (const r of effectiveRows) m[r.path] = r
    return m
  }, [effectiveRows])

  // 注册当前行数据到 App（供 ⌘A 全选 / ⌘↓ 打开 / 回车按设置打开或重命名）
  useEffect(() => {
    if (viewMode !== 'columns') onRowsCache(tab.id, rows.filter((r) => !r.isPseudo))
  }, [rows, tab.id, viewMode])

  // 目录活动时间：仅在显示修改/创建日期列或按日期排序时才后台递归计算，避免图标/分栏模式无谓扫盘。
  const needsDirActivity = tab.sortKey === 'mtime' || tab.sortKey === 'btime'
    || (viewMode === 'list' && (shownCols.includes('mtime') || shownCols.includes('btime')))
  useEffect(() => {
    if (!needsDirActivity || loadProgress) return
    if (!entries?.length) return
    const dirs = entries.filter((e) => e.is_dir).map((e) => e.path).slice(0, 200)
    if (!dirs.length) return
    let live = true
    api
      .dirActivity(dirs)
      .then((list) => {
        if (!live || !list?.length) return
        setActivity((prev) => {
          const next = { ...prev }
          let changed = false
          for (const d of list) {
            if (next[d.path] !== d.mtime_ms) {
              next[d.path] = d.mtime_ms
              changed = true
            }
          }
          return changed ? next : prev
        })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [entries, tick, loadProgress, needsDirActivity])

  // History restores wait for the matching terminal snapshot so missing files
  // cannot become phantom selections or scroll a later visit unexpectedly.
  const visibleReveal = reveal?.kind === 'history' ? null : reveal
  useEffect(() => {
    if (reveal?.kind !== 'history' || reveal.tabId !== tab.id || reveal.root !== tab.path) return
    const session = loadStateRef.current
    if (!session?.settled || session.path !== tab.path || session.tabId !== tab.id || entries === null) return
    const visible = new Set(session.done ? rows.map(row => row.path) : [])
    onHistoryReady?.(reveal, reveal.selectionPaths.filter(path => visible.has(path)))
  }, [reveal, rows, loadProgress, error, tab.id, tab.path])

  // 搜索定位：行就绪后选中目标并滚动到可见处
  useEffect(() => {
    if (viewMode !== 'list' || !visibleReveal || entries === null) return
    const idx = rows.findIndex((r) => r.path === visibleReveal.path)
    if (idx === -1) return
    if (!visibleReveal.selectionPaths) onSelect(tab.id, new Set([visibleReveal.path]))
    anchorRef.current = idx
    try {
      virt.scrollToIndex(idx, { align: 'center' })
    } catch {}
    onRevealDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleReveal, rows, viewMode])

  // 向上汇报统计
  useEffect(() => {
    let selSize = 0
    for (const p of selection || []) {
      const e = entryMap[p]
      if (e && !e.is_dir) selSize += e.size
    }
    onStats(tab.id, {
      count: viewMode === 'columns' ? effectiveRows.length : entries?.length ?? 0,
      total: loadProgress?.total ?? null,
      listing: loadProgress != null,
      listingLive: !!loadProgress?.live,
      incomplete: !!error,
      selCount: selection?.size || 0,
      selSize,
    })
  }, [entryMap, selection, entries, loadProgress, error, effectiveRows, viewMode])



  // 切换目录/标签或隐藏规则时作废子目录请求，避免旧响应写入新视图。
  const previousVisibility = useRef({ tabId: tab.id, path: tab.path, showHidden: cfg.showHidden })
  useLayoutEffect(() => {
    const before = previousVisibility.current
    if (viewMode === 'columns' && before.tabId === tab.id && before.path === tab.path && before.showHidden !== cfg.showHidden) {
      onSelect?.(tab.id, new Set())
    }
    previousVisibility.current = { tabId: tab.id, path: tab.path, showHidden: cfg.showHidden }
    setExpandedDirs(new Set())
    setActivity({})
    springOwned.current.clear()
    springCloseTimers.current.forEach(clearTimeout)
    springCloseTimers.current.clear()
    kidsRef.current = {}
    kidsLoadsRef.current = {}
  }, [tab.id, tab.path, cfg.showHidden])

  // 重新拉取已展开目录的内容（手动刷新 tick / 文件系统变化）；内容没变就不触发重渲染
  const entriesSig = (list) => list.map((e) => `${e.path}|${e.size}|${e.mtime_ms}|${e.is_dir}`).join('\n')
  const loadKids = (path) => {
    const request = { removes: new Set(), upserts: new Map() }
    kidsLoadsRef.current[path] = request
    if (kidsRef.current[path] === undefined) kidsRef.current[path] = null
    api.listDir(path, cfg.showHidden).then((result) => {
      if (kidsLoadsRef.current[path] !== request) return
      delete kidsLoadsRef.current[path]
      const list = applyOverlay(result.entries, request, cfg.showHidden)
      const old = kidsRef.current[path]
      if (!Array.isArray(old) || entriesSig(old) !== entriesSig(list)) {
        kidsRef.current[path] = list
        setKidsVersion((v) => v + 1)
      }
    }).catch(() => {
      if (kidsLoadsRef.current[path] !== request) return
      delete kidsLoadsRef.current[path]
      if (kidsRef.current[path] === null) {
        kidsRef.current[path] = applyOverlay([], request, cfg.showHidden)
        setKidsVersion((v) => v + 1)
      }
    })
  }
  const onColumnTrailChange = paths => {
    const keep = new Set(paths)
    for (const path of Object.keys(kidsRef.current)) {
      if (!keep.has(path)) {
        delete kidsRef.current[path]
        delete kidsLoadsRef.current[path]
      }
    }
    setExpandedDirs(current => current.size === keep.size && [...current].every(path => keep.has(path)) ? current : keep)
    for (const path of paths) if (kidsRef.current[path] === undefined) loadKids(path)
  }
  const reloadKids = (only) => {
    const paths = Object.keys(kidsRef.current).filter((p) => {
      if (only && !only.has(p)) return false
      const kids = kidsRef.current[p]
      // 手动刷新时跳过还在载入的目录；文件系统事件点名时要再读一次，避免快照早于变更
      if (kids === null && !only) return false
      return kids !== undefined
    })
    paths.forEach(loadKids)
  }
  const reloadKidsRef = useRef(reloadKids)
  reloadKidsRef.current = reloadKids
  // Global manual refresh still reloads all cached children. Root-local invalidations must not.
  const manualTick = String(tick).split(':')[0]
  useEffect(() => {
    reloadKidsRef.current()
  }, [manualTick])
  const seenDirectoryVersions = useRef(directoryVersions)
  const childDirectoryIdentities = useRef(new Map())
  // Keep the last handled snapshot per child; a cancelled identity lookup has handled nothing.
  const childHandledVersions = useRef(new Map())
  useEffect(() => {
    childDirectoryIdentities.current.clear()
    childHandledVersions.current.clear()
  }, [tab.id, tab.path])
  useEffect(() => {
    const before = seenDirectoryVersions.current
    const cached = Object.keys(kidsRef.current)
    const paths = changedDirectories(before, directoryVersions, cached, directoryKeyFor)
    seenDirectoryVersions.current = directoryVersions
    if (paths.length) {
      reloadKidsRef.current(new Set(paths))
      for (const path of paths) childHandledVersions.current.set(path, directoryVersions)
    }
    // An expanded symlink can point outside its pane-root alias. Resolve identity only (no listing),
    // and cache it so later writes through a physical path reach that expanded directory too.
    let live = true
    const pending = cached.filter(path => !paths.includes(path)).map(path => {
      if (!childHandledVersions.current.has(path)) childHandledVersions.current.set(path, before)
      if (!childDirectoryIdentities.current.has(path)) {
        const request = api.resolvePath(path.endsWith('/') ? path : path + '/').catch(() => {
          if (childDirectoryIdentities.current.get(path) === request) childDirectoryIdentities.current.delete(path)
          return null
        })
        childDirectoryIdentities.current.set(path, request)
      }
      return childDirectoryIdentities.current.get(path).then(key => [path, key])
    })
    Promise.all(pending).then(resolved => {
      if (!live || seenDirectoryVersions.current !== directoryVersions) return
      const aliased = resolved.filter(([path, key]) => key != null && Object.hasOwn(kidsRef.current, path)
        && (childHandledVersions.current.get(path)?.[key] || 0) !== (directoryVersions[key] || 0)).map(([path]) => path)
      if (aliased.length) reloadKidsRef.current(new Set(aliased))
      for (const [path, key] of resolved) {
        if (key != null) childHandledVersions.current.set(path, directoryVersions)
      }
    })
    return () => { live = false }
  }, [directoryVersions, tab.id, tab.path])

  // 文件系统监听：当前目录 + 展开的子目录有文件新增/修改/删除时自动刷新，无需 ⌘R
  // 设置里「自动刷新目录」关闭时不登记监听（后端随之释放全部 FSEvents 流）
  const autoRefresh = cfg.autoRefresh !== false
  const watchRef = useRef({})
  watchRef.current = {
    tabId: tab.id,
    path: tab.path,
    showHidden: cfg.showHidden,
    autoRefresh,
    sortKey: tab.sortKey,
    sortDir: tab.sortDir,
  }
  useEffect(() => {
    if (!autoRefresh) return
    const id = `pane-${tab.id}`
    setWatch(id, [tab.path, ...expandedDirs])
    return () => clearWatch(id)
  }, [tab.id, tab.path, expandedDirs, autoRefresh])
  useEffect(
    () =>
      onFsChange((payload) => {
        const cur0 = watchRef.current
        if (!cur0.autoRefresh) return
        const changes = normalizeFsChanges(payload)
        if (!changes.length) return
        const { tabId, path, showHidden, sortKey, sortDir } = cur0
        const mine = changes.filter((c) => c.dir === path)
        const session = loadStateRef.current
        const loadingThis =
          session &&
          !session.settled &&
          !session.cancelled &&
          session.tabId === tabId &&
          session.path === path &&
          session.showHidden === showHidden
        // 整表重读走同一条分批加载。加载过程中的增量先按路径贴上，并记进 overlay，
        // 后面的批次合并后再套一遍，避免扫描快照把刚删掉的路径加回来。
        if (mine.some((c) => c.reload) || (mine.length && !entriesRef.current && !loadingThis)) {
          beginLoadRef.current(path, showHidden, !entriesRef.current, tabId, sortKey, sortDir)
        } else if (mine.length) {
          if (loadingThis) {
            for (const change of mine) {
              const next = noteDelta(session, change)
              session.removes = next.removes
              session.upserts = next.upserts
            }
          }
          setEntries((prev) => {
            const cur = watchRef.current
            if (cur.tabId !== tabId || cur.path !== path || cur.showHidden !== showHidden || !prev) return prev
            return mine.reduce((list, change) => applyDirDelta(list, change, showHidden), prev)
          })
        }
        const reloadKidsDirs = new Set()
        let kidsChanged = false
        for (const change of changes) {
          if (!Object.hasOwn(kidsRef.current, change.dir)) continue
          const kids = kidsRef.current[change.dir]
          const request = kidsLoadsRef.current[change.dir]
          if (request && !change.reload) {
            const overlay = noteDelta(request, change)
            request.removes = overlay.removes
            request.upserts = overlay.upserts
          }
          if (change.reload || (!Array.isArray(kids) && !request)) {
            reloadKidsDirs.add(change.dir)
            continue
          }
          if (!Array.isArray(kids)) continue
          const next = applyDirDelta(kids, change, showHidden)
          if (next !== kids) {
            kidsRef.current[change.dir] = next
            kidsChanged = true
          }
        }
        if (kidsChanged) setKidsVersion((v) => v + 1)
        if (reloadKidsDirs.size) reloadKidsRef.current(reloadKidsDirs)
      }),
    []
  )

  // 展开/折叠文件夹
  const toggleExpand = (e, entry) => {
    e.stopPropagation()
    const p = entry.path
    springOwned.current.delete(p) // explicit clicks take ownership away from the drag
    clearTimeout(springCloseTimers.current.get(p))
    springCloseTimers.current.delete(p)
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(p)) next.delete(p)
      else next.add(p)
      return next
    })
    if (kidsRef.current[p] === undefined) {
      loadKids(p)
    }
  }

  // 地址栏进入编辑模式（点击路径空白/末尾区、铅笔、⌘L 或 ⌘⇧G 信号）
  const beginPathEdit = () => {
    cancelPathReveal()
    setPathMenu(null)
    editSeq.current += 1
    completeSeq.current += 1
    pathEditClosed.current = false
    setPathError(null)
    setCompletionList(null)
    caretRef.current = null
    setEditingPath(tab.path)
    setPathFocusNonce((n) => n + 1)
  }

  // 进入编辑后再聚焦并全选。不要依赖 editingPath：每次按键都会改它，全选会把后续输入冲掉。
  useEffect(() => {
    if (editingPath == null || !pathFocusNonce) return
    const el = pathInputRef.current
    if (!el) return
    el.focus()
    el.select()
    // WebKit can reveal the selection start after focus/select returns. Wait
    // through that paint, then move only the viewport, preserving selection.
    pathRevealFrame.current = requestAnimationFrame(() => {
      pathRevealFrame.current = requestAnimationFrame(() => {
        pathRevealFrame.current = null
        if (pathEditClosed.current || pathInputRef.current !== el ||
            el.ownerDocument?.activeElement !== el ||
            el.selectionStart !== 0 || el.selectionEnd !== el.value.length) return
        el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth)
      })
    })
    return cancelPathReveal
  }, [pathFocusNonce])

  useEffect(() => {
    if (!focused) {
      cancelPathReveal()
      setPathMenu(null)
    }
  }, [focused])

  useEffect(() => {
    if (editPathSignal) beginPathEdit()
  }, [editPathSignal])

  // 导航后退出编辑模式
  useEffect(() => {
    cancelPathReveal()
    setPathMenu(null)
    editSeq.current += 1
    completeSeq.current += 1
    pathEditClosed.current = true
    setPathError(null)
    setCompletionList(null)
    setEditingPath(null)
  }, [tab.id, tab.path])

  const cancelPathEdit = () => {
    cancelPathReveal()
    editSeq.current += 1
    completeSeq.current += 1
    pathEditClosed.current = true
    setPathError(null)
    setCompletionList(null)
    caretRef.current = null
    setEditingPath(null)
  }

  // 补全会替换整段文本。同步把光标放到末尾；值没变时 effect 不会跑，所以这里也直接拨一次。
  const writePathText = (text) => {
    caretRef.current = text.length
    setEditingPath(text)
    requestAnimationFrame(() => {
      const el = pathInputRef.current
      if (!el || el.value !== text) return
      try {
        el.setSelectionRange(text.length, text.length)
      } catch {}
    })
  }

  useEffect(() => {
    if (caretRef.current == null || editingPath == null) return
    const pos = caretRef.current
    caretRef.current = null
    const el = pathInputRef.current
    if (!el) return
    try {
      el.setSelectionRange(pos, pos)
    } catch {}
  }, [editingPath])

  useEffect(() => {
    if (!completions || completions.active < 0) return
    suggestRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [completions])

  const pathErrorText = (e) => {
    if (typeof e === 'string' && e.trim()) return e
    if (e && typeof e.message === 'string' && e.message.trim()) return e.message
    return '路径不存在'
  }

  // Enter / 失焦提交。失败时留在编辑态，不清空已输入的文本。
  // override 是字符串时用它（候选刚写入，受控输入的 DOM 值可能还是旧的）。
  const commitPathEdit = async (override) => {
    if (pathEditClosed.current || editingPath == null) return
    completeSeq.current += 1
    setCompletionList(null)
    const raw = typeof override === 'string' ? override : (pathInputRef.current?.value ?? editingPath)
    const v = raw.trim()
    if (!v) {
      setPathError('请输入路径')
      return
    }
    // 没改路径就直接回到面包屑，不必再问后端
    if (v === tab.path) {
      pathEditClosed.current = true
      setPathError(null)
      setEditingPath(null)
      return
    }
    const seq = ++editSeq.current
    try {
      const resolved = await api.resolvePath(v)
      if (seq !== editSeq.current || pathEditClosed.current) return
      pathEditClosed.current = true
      setPathError(null)
      setEditingPath(null)
      if (resolved !== tab.path) onNav(tab.id, resolved)
    } catch (err) {
      if (seq !== editSeq.current || pathEditClosed.current) return
      setPathError(pathErrorText(err))
    }
  }

  const requestCompletion = async () => {
    if (pathEditClosed.current || editingPath == null) return
    const v = (pathInputRef.current?.value ?? editingPath).trim()
    if (!v) return
    const seq = ++completeSeq.current
    try {
      const res = await api.completePath(v)
      if (seq !== completeSeq.current || pathEditClosed.current) return
      const matches = Array.isArray(res?.matches) ? res.matches : []
      if (!matches.length) return
      const base = typeof res.base === 'string' ? res.base : ''
      let text = typeof res.text === 'string' ? res.text : v
      let active = -1
      // 已经补到分叉点：Tab 再按一次才选定第一条。还没分叉（文本没变长）就直接选定第一条。
      if (matches.length > 1 && text === v) {
        active = 0
        const m = matches[0]
        text = `${base}${m.name}${m.is_dir ? '/' : ''}`
      }
      writePathText(text)
      setPathError(null)
      setCompletionList(matches.length > 1 ? { base, matches, active } : null)
    } catch {
      // 目录读不了或路径还不完整：保持原输入，不打断编辑
    }
  }

  const stepCompletion = (dir) => {
    const list = completionsRef.current
    if (!list?.matches?.length) return
    const n = list.matches.length
    const cur = list.active
    const i = cur < 0 ? (dir > 0 ? 0 : n - 1) : (cur + dir + n) % n
    const m = list.matches[i]
    writePathText(`${list.base}${m.name}${m.is_dir ? '/' : ''}`)
    setCompletionList({ ...list, active: i })
  }

  // navigate：Enter / 点击确认后按现有回车逻辑跳转。方向键和 Tab 只预览，不跳转。
  const acceptCompletion = (index, navigate) => {
    const list = completionsRef.current
    if (!list?.matches?.length) return
    const i = Math.max(0, Math.min(index, list.matches.length - 1))
    const m = list.matches[i]
    const text = `${list.base}${m.name}${m.is_dir ? '/' : ''}`
    writePathText(text)
    if (navigate) commitPathEdit(text)
    else setCompletionList({ ...list, active: i })
  }

  const onPathKeyDown = (e) => {
    cancelPathReveal()
    const composing = e.nativeEvent.isComposing || e.keyCode === 229
    const list = completionsRef.current
    if (e.key === 'Tab') {
      // ⌃Tab 仍交给全局快捷键切换标签
      if (e.ctrlKey) return
      e.preventDefault()
      e.stopPropagation()
      if (composing) return
      if (list?.matches?.length > 1) stepCompletion(e.shiftKey ? -1 : 1)
      else requestCompletion()
      return
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list?.matches?.length > 1 && !composing) {
      e.preventDefault()
      e.stopPropagation()
      stepCompletion(e.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (e.key === 'Enter') {
      if (composing) return
      e.preventDefault()
      e.stopPropagation()
      // 已经高亮某一条时 Enter 按该候选跳转；否则仍是原来的「按输入框内容跳转」
      if (list?.matches?.length > 1 && list.active >= 0) acceptCompletion(list.active, true)
      else commitPathEdit()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (list) {
        completeSeq.current += 1
        setCompletionList(null)
        return
      }
      cancelPathEdit()
      return
    }
    // 普通按键不外泄；⌘ 组合键（⌘C/⌘V/⌘A…）放行给全局文本快捷键
    if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
  }

  const renamingHere = renaming && renaming.tabId === tab.id ? renaming : null
  const appliedSpring = useRef(null)
  useEffect(() => {
    if (!springOpen || appliedSpring.current === springOpen) return
    appliedSpring.current = springOpen
    if (springOpen.tabId !== tab.id || springOpen.root !== tab.path || viewMode !== 'list' || renamingHere) return
    const { element, path } = springOpen
    if (!element?.isConnected || element.dataset?.path !== path || element.dataset?.springFolder !== path) return
    const entry = rows.find(row => row.path === path)
    if (!entry?.is_dir || entry.isPseudo || expandedDirs.has(path)) return
    springOwned.current.add(path)
    setExpandedDirs(previous => new Set(previous).add(path))
    if (kidsRef.current[path] === undefined) loadKids(path)
  }, [springOpen, tab.id, tab.path, viewMode, renamingHere, rows, expandedDirs])

  useEffect(() => () => {
    springCloseTimers.current.forEach(clearTimeout)
    springCloseTimers.current.clear()
  }, [])
  useEffect(() => {
    const hoverPath = viewMode === 'list' && springHover?.tabId === tab.id && springHover?.root === tab.path
      ? springHover.path : null
    for (const path of springOwned.current) {
      const staysInside = hoverPath && (hoverPath === path || hoverPath.startsWith(path + '/'))
      if (staysInside) {
        clearTimeout(springCloseTimers.current.get(path))
        springCloseTimers.current.delete(path)
        continue
      }
      const close = () => {
        springCloseTimers.current.delete(path)
        if (!springOwned.current.delete(path)) return
        setExpandedDirs(previous => {
          const next = new Set(previous)
          next.delete(path)
          return next
        })
      }
      // An existing leave deadline survives movement across other rows.
      if (!springHover || viewMode !== 'list') {
        clearTimeout(springCloseTimers.current.get(path))
        close()
      } else if (!springCloseTimers.current.has(path)) {
        springCloseTimers.current.set(path, setTimeout(close, 250))
      }
    }
  }, [springHover?.tabId, springHover?.root, springHover?.path, tab.id, tab.path, viewMode])

  useEffect(() => {
    if (!renamingHere || !marqueeRef.current) return
    window.removeEventListener('mousemove', marqueeRef.current.onMove)
    window.removeEventListener('mouseup', marqueeRef.current.onUp)
    marqueeRef.current = null
    setMarqueeRect(null)
  }, [renamingHere?.path, renamingHere?.tabId])
  const renameIndex = renamingHere ? rows.findIndex(row => row.path === renamingHere.path) : -1
  const renameKey = renamingHere ? `${tab.id}:${renamingHere.path}` : null
  const [renameSize, setRenameSize] = useState(null)
  const renameHeight = renameSize?.key === renameKey ? renameSize.height : LIST_ROW_HEIGHT
  const onRenameHeight = height => setRenameSize(previous =>
    previous?.key === renameKey && previous.height === height ? previous : { key: renameKey, height })
  const renameRange = useMemo(() => range => {
    const indexes = defaultRangeExtractor(range)
    // Keep only the active editor outside overscan; scrolling must not unmount focus.
    if (renameIndex >= 0 && !indexes.includes(renameIndex)) indexes.push(renameIndex)
    return indexes.sort((a, b) => a - b)
  }, [renameIndex])
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => LIST_ROW_HEIGHT,
    overscan: 14,
    rangeExtractor: renameRange,
    // 路径做键：FSEvents 增删改只动对应行，虚拟列表不会按索引把可见行整表换掉。
    getItemKey: (index) => rows[index]?.path ?? index,
  })

  const visibleItems = virt.getVirtualItems()
  const labelRevision = useMemo(() => ({ entries, kidsVersion }), [entries, kidsVersion])
  const labels = useFileLabels(viewMode === 'list' ? visibleItems.map(item => rows[item.index]).filter(entry => entry && !entry.isPseudo).map(entry => entry.path) : [], labelRevision)

  // Clear the one measured cache entry when the editor changes/ends. measure()
  // resets virtual estimates only; ordinary filenames never get DOM measurements.
  useLayoutEffect(() => { virt.measure() }, [renameKey])
  useLayoutEffect(() => {
    if (renameIndex >= 0) virt.resizeItem(renameIndex, renameHeight)
  }, [renameIndex, renameHeight, renameKey, rows])

  // 重命名输入框聚焦并选中主名（不含扩展名）。新建的文件可能排在视口外，先滚进虚拟列表再等输入框挂上。
  useEffect(() => {
    if (viewMode !== 'list' || !renaming?.path || renaming.tabId !== tab.id) return
    const idx = rows.findIndex((r) => r.path === renaming.path)
    let cancelled = false
    let frames = 0
    let raf = 0
    const focus = () => {
      if (cancelled) return
      const input = renameRef.current
      if (!input) {
        if (idx >= 0 && frames % 4 === 0) {
          try {
            virt.scrollToIndex(idx, { align: 'auto' })
          } catch {}
        }
        if (frames++ < 24) raf = requestAnimationFrame(focus)
        return
      }
      if (document.activeElement === input) return
      if (idx >= 0) {
        try { virt.scrollToIndex(idx, { align: 'auto' }) } catch {}
      }
      input.focus({ preventScroll: true })
      if (renaming.selectAll) {
        input.setSelectionRange(0, input.value.length)
      } else {
        const dot = input.value.lastIndexOf('.')
        input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
      }
    }
    focus()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
    }
    // entries 变化（新建后刷新）时再试一次；不要把 virt 放进依赖，避免输入过程中反复抢焦点
  }, [renaming?.path, renaming?.tabId, renaming?.selectAll, entries, viewMode])

  const rowClick = (e, entry, idx) => {
    if (entry.isPseudo) return
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    setClickFocus(entry.path)
    onFocus(index)
    let next
    if (e.metaKey || e.ctrlKey) {
      next = new Set(selection || [])
      if (next.has(entry.path)) next.delete(entry.path)
      else next.add(entry.path)
      anchorRef.current = idx
    } else if (e.shiftKey && anchorRef.current != null) {
      next = new Set(selection || [])
      const [a, b] = [Math.min(anchorRef.current, idx), Math.max(anchorRef.current, idx)]
      for (let k = a; k <= b; k++) next.add(rows[k].path)
    } else {
      next = new Set([entry.path])
      anchorRef.current = idx
    }
    onSelect(tab.id, next)
  }

  const dragData = (entry) => {
    const cur = selection || new Set()
    const paths = cur.has(entry.path) ? Array.from(cur) : [entry.path]
    return JSON.stringify({ paths })
  }

  const internalDrag = (e) => [...(e.dataTransfer?.types || [])].includes(MIME)

  const handleDrop = (e, destPath) => {
    e.preventDefault()
    e.stopPropagation()
    setDropTarget(null)
    try {
      const { paths } = JSON.parse(e.dataTransfer.getData(MIME))
      if (paths?.length) onDropTransfer(destPath, paths, e.altKey ? 'copy' : 'move')
    } catch {}
  }

  const crumbs = useMemo(() => {
    const parts = tab.path.split('/').filter(Boolean)
    const segs = [{ label: 'Macintosh HD', path: '/' }]
    let acc = ''
    for (const p of parts) {
      acc += '/' + p
      segs.push({ label: basename('/' + p), path: acc })
    }
    return segs
  }, [tab.path])

  // 面包屑滚动到最右（未折叠时）
  useEffect(() => {
    const el = crumbsRef.current
    if (el && collapsedCount === 0) el.scrollLeft = el.scrollWidth
  }, [tab.path, collapsedCount])

  // 溢出自适应：路径变化先归零重测；塞不下就折叠前置层级，有富余则展开（留 8% 余量防振荡）
  const lastPathRef = useRef(tab.path)
  useLayoutEffect(() => {
    const el = crumbsRef.current
    if (!el || editingPath != null || crumbs.length <= 1) return
    if (lastPathRef.current !== tab.path) {
      lastPathRef.current = tab.path
      if (collapsedCount !== 0) {
        setCollapsedCount(0)
        return
      }
    }
    if (el.scrollWidth > el.clientWidth + 1 && collapsedCount < crumbs.length - 1) {
      setCollapsedCount((c) => Math.min(c + 1, crumbs.length - 1))
    } else if (
      collapsedCount > 0 &&
      el.scrollWidth < el.clientWidth * 0.92
    ) {
      setCollapsedCount((c) => c - 1)
    }
  }, [crumbs, collapsedCount, editingPath, tab.path])

  const kbdCurrent = clickFocus && selection?.has(clickFocus)
    ? clickFocus
    : rows.find((r) => !r.isPseudo && selection?.has(r.path))?.path

  const surfaceProps = {
    index, rows, tabId: tab.id, path: tab.path, showHidden: cfg.showHidden,
    loading: entries === null, rootSettled: entries !== null && loadProgress == null, emptyText: filter ? '没有匹配的项目' : '文件夹为空',
    scrollRef, innerRef, paneWidth: paneW, selection, cutSet, focused,
    renaming: renamingHere, renameRef, onRenameChange, onRenameCommit, onRenameCancel,
    onSelect, onFocus, onOpen, onMenu, onDropTransfer,
    onDragStart: (event, entry) => { scrollRef.current?.focus?.({ preventScroll: true }); beginRowDrag(event, entry) },
    onRowsCache: (tid, visibleRows) => { onRowsCache(tid, visibleRows); setColumnRows(visibleRows) },
    onActiveDirectory: (tid, root, directory) => {
      setColumnDirectory(current => current === directory ? current : directory)
      onActiveDirectory?.(tid, root, directory)
    },
    onColumnTrailChange, columnNavigate, sortKey: tab.sortKey, sortDir: tab.sortDir,
    childrenForPath: path => kidsRef.current[path], kidsVersion,
    reveal: visibleReveal, onRevealDone, sortEntries: list => sortEntries(list, tab.sortKey, tab.sortDir),
  }

  const leftSpines = isStacked ? pane.tabs.slice(0, pane.active).map((t, idx) => ({ t, k: idx })) : []
  const rightSpines = isStacked ? pane.tabs.slice(pane.active + 1).map((t, idx) => ({ t, k: pane.active + 1 + idx })) : []
  const renderSpine = ({ t, k }, side) => {
    const label = labelOf(t.path, home)
    return (
      <div
        key={t.id}
        role="tab"
        aria-selected={false}
        aria-label={`切换到文件夹 ${label}`}
        data-dir="1"
        data-path={t.path}
        data-stack-spine={side}
        className={`stack-spine stack-spine-${side}${dropTarget === t.path ? ' drop-target' : ''}`}
        title={t.path}
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            e.stopPropagation()
            onCloseTab(t.id)
          } else if (e.button === 0) {
            e.stopPropagation()
            onFocus(index)
            onSwitchTab(index, k)
          }
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onTabMenu(t.id, e.clientX, e.clientY)
        }}
        onDragOver={(e) => {
          if (internalDrag(e)) {
            e.preventDefault()
            e.stopPropagation()
            e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move'
            if (dropTarget !== t.path) setDropTarget(t.path)
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget) && dropTarget === t.path) setDropTarget(null)
        }}
        onDrop={(e) => handleDrop(e, t.path)}
      >
        <span className="stack-spine-icon"><IconFolder size={13} /></span>
        <span className="stack-spine-label">{label}</span>
        <button
          type="button"
          className="stack-spine-close"
          title={`关闭标签 (${shortcutLabel(cfg.shortcuts, 'file-close-tab')})`}
          aria-label={`关闭 ${label}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            onCloseTab(t.id)
          }}
        >
          ×
        </button>
      </div>
    )
  }

  const paneBody = (
    <>
      <div className="pane-head">
        <div className="navbtns">
          <button title={`后退 (${shortcutLabel(cfg.shortcuts, 'go-back')})`} disabled={tab.hi <= 0} onClick={() => onBack(tab.id)}>
            <IconChevronLeft size={15} />
          </button>
          <button title={`前进 (${shortcutLabel(cfg.shortcuts, 'go-forward')})`} disabled={tab.hi >= tab.history.length - 1} onClick={() => onForward(tab.id)}>
            <IconChevronRight size={15} />
          </button>
        </div>
        {editingPath != null ? (
          <div className={`path-edit${pathError ? ' invalid' : ''}`}>
            <input
              ref={pathInputRef}
              className="path-input"
              value={editingPath}
              title={pathError || '输入路径后回车跳转，Tab 补全，Esc 取消'}
              aria-invalid={pathError ? true : undefined}
              aria-errormessage={pathError ? `path-edit-error-${tab.id}` : undefined}
              aria-autocomplete="list"
              aria-expanded={completions?.matches?.length > 1 ? true : undefined}
              aria-controls={completions?.matches?.length > 1 ? `path-suggest-${tab.id}` : undefined}
              onChange={(e) => {
                cancelPathReveal()
                // 继续输入时作废尚未返回的解析和补全，避免旧结果把窗格带走
                editSeq.current += 1
                completeSeq.current += 1
                setCompletionList(null)
                setEditingPath(e.target.value)
                if (pathError) setPathError(null)
              }}
              onKeyDown={onPathKeyDown}
              onPointerDown={cancelPathReveal}
              onCompositionStart={cancelPathReveal}
              onBlur={(e) => {
                cancelPathReveal()
                if (suggestRef.current?.contains(e.relatedTarget)) return
                commitPathEdit()
              }}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
            />
            {completions?.matches?.length > 1 && (
              <div
                className="path-suggest"
                id={`path-suggest-${tab.id}`}
                ref={suggestRef}
                role="listbox"
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
              >
                {completions.matches.map((m, i) => (
                  <button
                    type="button"
                    key={m.name}
                    role="option"
                    data-active={i === completions.active ? 'true' : undefined}
                    className={i === completions.active ? 'on' : undefined}
                    aria-selected={i === completions.active}
                    title={m.is_dir ? `${m.name}/` : m.name}
                    onClick={() => acceptCompletion(i, true)}
                  >
                    {m.is_dir && <IconFolder size={13} />}
                    <span>
                      {m.name}
                      {m.is_dir ? '/' : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {pathError && !completions && (
              <div
                className="path-error"
                id={`path-edit-error-${tab.id}`}
                role="alert"
                onMouseDown={(e) => e.preventDefault()}
              >
                {pathError}
              </div>
            )}
          </div>
        ) : (
          <div
            className="crumbs"
            ref={crumbsRef}
            title={`点击空白处编辑路径 (${shortcutLabel(cfg.shortcuts, 'go-address')})`}
            onMouseDown={(e) => {
              if (e.target === crumbsRef.current) {
                e.preventDefault()
                beginPathEdit()
              }
            }}
          >
            {collapsedCount > 0 && (
              <span
                className="crumb-more-wrap"
                onMouseEnter={(e) => {
                  clearTimeout(moreTimer.current)
                  const r = e.currentTarget.getBoundingClientRect()
                  setMoreMenu({ x: r.left, y: r.bottom + 6, segs: crumbs.slice(0, collapsedCount) })
                }}
                onMouseLeave={() => {
                  clearTimeout(moreTimer.current)
                  moreTimer.current = setTimeout(() => setMoreMenu(null), 250)
                }}
              >
                <button className="crumb-more" title="显示被折叠的上层目录">»</button>
              </span>
            )}
            {crumbs.slice(collapsedCount).map((c, i) => (
              <span key={c.path} style={{ display: 'flex', alignItems: 'center', flex: 'none' }}>
                {i + collapsedCount > 0 && <span className="crumb-sep">›</span>}
                <button
                  className={`crumb${i + collapsedCount === crumbs.length - 1 ? ' current' : ''}`}
                  onClick={() => onNav(tab.id, c.path)}
                >
                  {c.label}
                </button>
              </span>
            ))}
            {/* 常驻编辑入口：路径溢出铺满时也能点进来 */}
            <span
              className="crumbs-tail"
              title={`点击编辑路径 (${shortcutLabel(cfg.shortcuts, 'go-address')})`}
              onMouseDown={(e) => {
                e.preventDefault()
                beginPathEdit()
              }}
            />
          </div>
        )}
        {editingPath == null && <button
          ref={pathMenuButton}
          type="button"
          className="iconbtn path-more"
          title="路径操作"
          aria-label="路径操作"
          aria-haspopup="menu"
          aria-expanded={pathMenu != null}
          onMouseDown={(e) => {
            // Keep the open menu's outside listener from racing this toggle.
            e.stopPropagation()
            onFocus(index)
          }}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setPathMenu(current => current ? null : { x: r.left, y: r.bottom + 4 })
          }}
        ><span aria-hidden="true">⋯</span></button>}
        {pathMenu && createPortal(<ContextMenu
          keyboard
          menu={{ ...pathMenu, items: [
            { label: '上级目录', shortcut: shortcutLabel(cfg.shortcuts, 'go-parent'), disabled: !parentPath(viewMode === 'columns' ? columnDirectory || tab.path : tab.path), action: () => onParent ? onParent(tab.id) : onNav(tab.id, parentPath(tab.path)) },
            { label: '刷新', shortcut: shortcutLabel(cfg.shortcuts, 'view-refresh'), action: () => onNav(tab.id, tab.path, true) },
            { label: '编辑路径', shortcut: shortcutLabel(cfg.shortcuts, 'go-address'), action: beginPathEdit },
          ] }}
          onClose={(event) => {
            setPathMenu(null)
            if (event?.key === 'Escape' || event?.key === 'Tab' || event?.type === 'pick') pathMenuButton.current?.focus({ preventScroll: true })
          }}
        />, pathMenuButton.current.ownerDocument.body)}
        {editingPath == null && <div className="filterbox">
          <IconSearch size={13} />
          <input
            placeholder="筛选"
            value={filter}
            onChange={(e) => onFilter(tab.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                onFilter(tab.id, '')
                e.target.blur()
                return
              }
              if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
            }}
          />
        </div>}
        {editingPath == null && isStacked && (
          <div className="stack-controls" onWheel={onSpineWheel}>
            {pane.tabs.length > 1 && (
              <div className="stack-pager" role="group" aria-label="切换堆叠文件夹">
                <button
                  type="button"
                  className="stack-pager-btn"
                  title="上一文件夹"
                  aria-label="上一文件夹"
                  disabled={pane.active <= 0}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => stepStackedTab(-1)}
                >
                  <IconChevronLeft size={13} />
                </button>
                <span className="stack-counter" title={`当前第 ${pane.active + 1} 个，共 ${pane.tabs.length} 个文件夹（可滚轮翻页）`}>
                  {pane.active + 1}/{pane.tabs.length}
                </span>
                <button
                  type="button"
                  className="stack-pager-btn"
                  title="下一文件夹"
                  aria-label="下一文件夹"
                  disabled={pane.active >= pane.tabs.length - 1}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => stepStackedTab(1)}
                >
                  <IconChevronRight size={13} />
                </button>
              </div>
            )}
            <button
              type="button"
              className="iconbtn stack-btn"
              title={`新建标签 (${shortcutLabel(cfg.shortcuts, 'file-new-tab')})`}
              aria-label="新建标签"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onNewTab(index)}
            >
              +
            </button>
            {onTabStyleChange && (
              <button
                type="button"
                className="iconbtn stack-btn"
                title="切换为顶部标签栏"
                aria-label="切换为顶部标签栏"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => onTabStyleChange('top')}
              >
                <IconTabTop size={15} />
              </button>
            )}
          </div>
        )}
      </div>

      {viewMode === 'list' && <div className="cols" onContextMenu={(e) => {
        // 右键表头：勾选要显示的列（不要冒泡成窗格空白菜单）
        e.preventDefault()
        e.stopPropagation()
        onColMenu?.(e.clientX, e.clientY)
      }}>
        <div className="cols-inner" ref={colsInnerRef}>
          {[
            ['name', '名称', false],
            ['mtime', '修改日期', false],
            ['btime', '创建日期', false],
            ['size', '大小', true],
            ['kind', '种类', false],
          ]
            .filter(([key]) => key === 'name' || shownCols.includes(key))
            .map(([key, label, right]) => {
              const arrow = tab.sortKey === key && <span className="arrow">{tab.sortDir === 'asc' ? '▲' : '▼'}</span>
              return (
                <div
                  key={key}
                  className={`col-head${right ? ' right' : ''}`}
                  onClick={() => onSort(tab.id, key, tab.sortKey === key && tab.sortDir === 'asc' ? 'desc' : 'asc')}
                >
                  {right && arrow}
                  <span className="col-label">{label}</span>
                  {!right && arrow}
                  <span
                    className="col-resize"
                    title="拖动调整列宽（双击恢复默认；右键选择显示的列）"
                    onMouseDown={(e) => startColResize(e, key)}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation()
                      resetCol(key)
                    }}
                  />
                </div>
              )
            })}
        </div>
      </div>}

      {error && (
        <div className="error" role="alert">
          读取未完成：{error}
          <br />
          <button onClick={() => onNav(tab.id, tab.path, true)}>重试</button>
        </div>
      )}
      {loadProgress?.waiting && (
        <div className="loading" role="status">
          正在等待目录数据…{' '}
          <button onClick={() => onNav(tab.id, tab.path, true)}>重试</button>
        </div>
      )}
      {viewMode === 'icons' ? <IconView key={`${tab.id}:${tab.path}`} {...surfaceProps} /> : viewMode === 'columns' ? <ColumnView key={`${tab.id}:${tab.path}`} {...surfaceProps} /> : <div
        className="rows"
        ref={scrollRef}
        tabIndex={0}
        aria-label="文件列表"
        aria-busy={loadProgress ? 'true' : undefined}
        onFocus={() => onFocus(index)}
        onMouseDown={(e) => {
          if (renamingHere) return // Marquee coordinates assume ordinary, fixed-height rows.
          if (e.target === scrollRef.current || e.target === innerRef.current) {
            scrollRef.current?.focus({ preventScroll: true })
            startMarquee(e)
          }
        }}
      >
        {entries === null ? (
          <div className="loading">载入中…</div>
        ) : rows.length === 0 && !error ? (
          <div className="empty">{filter ? '没有匹配的项目' : '文件夹为空'}</div>
        ) : (
          <div className="rows-inner" ref={innerRef} style={{ height: virt.getTotalSize() }}>
            {visibleItems.map((vi) => {
              const entry = rows[vi.index]
              if (!entry) return null
              const isRenaming = renamingHere?.path === entry.path
              return (
                <div
                  key={vi.key}
                  data-path={entry.isPseudo ? undefined : entry.path}
                  data-label-color={labels[entry.path] || undefined}
                  data-dir={entry.is_dir && !entry.isPseudo ? '1' : undefined}
                  data-spring-folder={entry.is_dir && !entry.isPseudo && !isRenaming && !expandedDirs.has(entry.path) ? entry.path : undefined}
                  className={`row${vi.index % 2 === 1 ? ' even' : ''}${selection?.has(entry.path) ? ' selected' : ''}${focused && kbdCurrent === entry.path ? ' kbd-current' : ''}${cutSet.has(entry.path) ? ' cut' : ''}${draggingPaths.has(entry.path) ? ' dragging' : ''}${
                    dropTarget === entry.path ? ' drop-target' : ''
                  }`}
                  style={{ transform: `translateY(${vi.start}px)`, height: vi.size, ...fileLabelStyle(labels[entry.path]) }}
                  onDragStart={(e) => e.preventDefault()}
                  onMouseDown={(e) => {
                    if (e.button !== 0 || entry.isPseudo || e.target?.closest?.('input, textarea, button')) return
                    scrollRef.current?.focus({ preventScroll: true })
                    beginRowDrag(e, entry)
                  }}
                  onClick={(e) => {
                    if (rowSuppressRef.current) {
                      rowSuppressRef.current = false
                      return
                    }
                    rowClick(e, entry, vi.index)
                  }}
                  onDoubleClick={() => !entry.isPseudo && onOpen(tab.id, entry)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    if (entry.isPseudo) return
                    onFocus(index)
                    if (!selection?.has(entry.path)) onSelect(tab.id, new Set([entry.path]))
                    onMenu(tab.id, entry, e.clientX, e.clientY)
                  }}
                >
                  <div
                    className="row-name"
                  >
                    {entry.is_dir ? (
                      <button
                        className={`disclosure${expandedDirs.has(entry.path) ? ' open' : ''}`}
                        style={entry.depth ? { marginLeft: entry.depth * 18 } : undefined}
                        title={expandedDirs.has(entry.path) ? '折叠' : '展开'}
                        onMouseDown={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        draggable={false}
                        onClick={(e) => toggleExpand(e, entry)}
                      >
                        <IconChevronRight size={12} />
                      </button>
                    ) : null}
                    <span className={`fileicon copy-icon-slot${!isRenaming && !entry.isPseudo ? ' has-copy' : ''}`} style={!entry.is_dir && entry.depth > 0 ? { marginLeft: entry.depth * 18 + 20 } : undefined}>
                      {!entry.isPseudo && (
                        <span className="copy-icon-image">
                          <FileIcon path={entry.path} name={entry.name} isDir={entry.is_dir} ext={entry.ext} />
                        </span>
                      )}
                      {!isRenaming && !entry.isPseudo && (
                        <button
                          className={`row-copy${copiedPath === entry.path ? ' copied' : ''}`}
                          title="复制路径"
                          onMouseDown={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                          draggable={false}
                          onClick={(e) => {
                            e.stopPropagation()
                            copyText(entry.path)
                            showCopyToast(entry.path, e.currentTarget.getBoundingClientRect())
                          }}
                        >
                          {copiedPath === entry.path ? <IconCheck size={12} /> : <IconCopy size={12} />}
                        </button>
                      )}
                    </span>
                    {isRenaming ? (
                      <InlineRename
                        key={`${tab.id}:${entry.path}`}
                        inputRef={renameRef}
                        viewportRef={scrollRef}
                        value={renamingHere.value}
                        onChange={onRenameChange}
                        onCommit={onRenameCommit}
                        onCancel={onRenameCancel}
                        onHeight={onRenameHeight}
                      />
                    ) : (
                      <>
                        {(() => {
                          // 过长时只截断主干、始终露出扩展名（funn….pdf）
                          const [stem, ext] = splitName(entry.name, entry.is_dir)
                          return (
                            <span className="name" title={entry.name}>
                              <span className="name-stem">{stem}</span>
                              {ext && <span className="name-ext">{ext}</span>}
                            </span>
                          )
                        })()}
                      </>
                    )}
                    {!isRenaming && <FileLabelDot value={labels[entry.path]} />}
                  </div>
                  {shownCols.includes('mtime') && <span className="row-date">{fmtDate(entry.mtime_ms)}</span>}
                  {shownCols.includes('btime') && <span className="row-date">{fmtDate(entry.btime_ms)}</span>}
                  {shownCols.includes('size') && <span className="row-size">{entry.is_dir ? '--' : fmtSize(entry.size)}</span>}
                  {shownCols.includes('kind') && <span className="row-kind" title={kindOf(entry)}>{kindOf(entry)}</span>}
                </div>
              )
            })}
          </div>
        )}
      </div>}
    </>
  )

  return (
    <section
      ref={paneElRef}
      style={{ gridArea: area, '--list-row-height': `${LIST_ROW_HEIGHT}px` }}
      data-tab-id={tab.id}
      data-tab-style={isStacked ? 'stacked' : 'top'}
      className={`pane${isStacked ? ' pane-stacked' : ''}${focused ? ' focused' : ''}${flash ? ' flash' : ''}${dropTarget === 'bg' ? ' drop-hover' : ''}`}
      onFocusCapture={() => onFocus(index)}
      onMouseDown={() => onFocus(index)}
      onContextMenu={(e) => {
        e.preventDefault()
        onBlankMenu(tab.id, e.clientX, e.clientY, e.target?.closest?.('[data-column-path]')?.dataset.columnPath)
      }}
      onDragOver={(e) => {
        if (internalDrag(e)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move'
        }
      }}
      onDrop={(e) => handleDrop(e, e.target?.closest?.('[data-column-path]')?.dataset.columnPath || tab.path)}
    >
      {isStacked ? (
        <div className="pane-stack-shell">
          {leftSpines.length > 0 && (
            <div className="stack-spines stack-spines-left" role="tablist" aria-label="左侧已打开文件夹" onWheel={onSpineWheel}>
              {leftSpines.map((item) => renderSpine(item, 'left'))}
            </div>
          )}
          <div
            ref={stackMainRef}
            className={`pane-stack-main${leftSpines.length ? ' has-left-spines' : ''}${rightSpines.length ? ' has-right-spines' : ''}${flipAnim ? ` stack-flip-${flipAnim.dir}` : ''}`}
            onWheel={onStackMainWheel}
            onAnimationEnd={() => setFlipAnim(null)}
          >
            {paneBody}
          </div>
          {rightSpines.length > 0 && (
            <div className="stack-spines stack-spines-right" role="tablist" aria-label="右侧已打开文件夹" onWheel={onSpineWheel}>
              {rightSpines.map((item) => renderSpine(item, 'right'))}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="tabbar">
            {pane.tabs.map((t, k) => (
              <div
                key={t.id}
                className={`tab${k === pane.active ? ' on' : ''}`}
                title={t.path}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    e.stopPropagation()
                    onCloseTab(t.id)
                  } else if (e.button === 0) {
                    onSwitchTab(index, k)
                  }
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  onTabMenu(t.id, e.clientX, e.clientY)
                }}
              >
                <IconFolder size={13} />
                <span className="tab-label">{labelOf(t.path, home)}</span>
                <button
                  className="tab-close"
                  title={`关闭标签 (${shortcutLabel(cfg.shortcuts, 'file-close-tab')})`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onCloseTab(t.id)
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <button className="tab-new" title={`新建标签 (${shortcutLabel(cfg.shortcuts, 'file-new-tab')})`} onClick={() => onNewTab(index)}>
              +
            </button>
            <div className="tab-rest" onDoubleClick={() => onNewTab(index)} />
            {onTabStyleChange && (
              <button
                type="button"
                className="tab-style-btn"
                title="切换为侧边堆叠样式"
                aria-label="切换为侧边堆叠样式"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => onTabStyleChange('stacked')}
              >
                <IconTabStacked size={14} />
              </button>
            )}
          </div>
          {paneBody}
        </>
      )}
      {moreMenu && (
        <div
          className="crumb-more-menu"
          style={{ left: moreMenu.x, top: moreMenu.y }}
          onMouseEnter={() => clearTimeout(moreTimer.current)}
          onMouseLeave={() => {
            clearTimeout(moreTimer.current)
            moreTimer.current = setTimeout(() => setMoreMenu(null), 200)
          }}
        >
          {moreMenu.segs.map((c) => (
            <button
              key={c.path}
              onClick={() => {
                setMoreMenu(null)
                onNav(tab.id, c.path)
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      {copyToast && (
        <div className="pane-feedback">
          <div className="copy-toast" style={{ left: copyToast.x, top: copyToast.y, maxWidth: copyToast.maxWidth }} title={copyToast.path}>
            <IconCheck size={13} />
            <span className="copy-toast-text">已复制：{copyToast.path}</span>
          </div>
        </div>
      )}
      {marqueeRect && (
        <div
          className="marquee"
          style={{ left: marqueeRect.x, top: marqueeRect.y, width: marqueeRect.w, height: marqueeRect.h }}
        />
      )}
    </section>
  )
}
