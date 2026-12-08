import { applyFileLabel, fileLabelMenuItem } from './fileLabels'
import useFileLabels from './useFileLabels'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { invoke } from '@tauri-apps/api/core'
import { confirm } from '@tauri-apps/plugin-dialog'
import { blankTab, blankPane, freshId, navigateTab, restoreSession, sessionForDisk, preferencesForDisk } from './session'
import { createSerialSaver } from './persistence'
import useUsageAnalytics from './useUsageAnalytics'
import { createSettingsBackup, parseSettingsBackup } from './settingsBackup'
import { createSessionClose } from './sessionClose'
import { createTextEditing, isTextEditingElement } from './textEditing'
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager'
import { api, hasTauri } from './api'
import { bumpManualRefreshTick, directoryKey, invalidateDirectories, rootRefreshKey } from './paneFeedback'
import { createQuickLookNavigation } from './quickLookNavigation'
import { clearCut, getClip, retainCut, setClip, subscribeClip } from './clipboard'
import { basename, parentPath, childAlongPath, labelOf, copyText, folderTitle, makeMatcher } from './format'
import { dragState, isInternalDrag } from './nativeDrag'
import { createSpringLoader } from './springFolders'
import { normalizeBindings, validateBindings, resolveShortcut, shortcutLabel, viewAccelerators } from './keyBindings'
import { normalizeCols, normalizeVis, COL_LABELS } from './columns'
import {
  applyToAllFolders,
  canonicalPathKey,
  clearFolderOverride,
  hasFolderOverride,
  normalizeViewSettings,
  rekeyOverride,
  resolveViewKey,
  seedViewSettings,
  syncPaneViews,
  viewForPath,
  withFolderPatch,
} from './viewSettings'
import Sidebar from './components/Sidebar'
import SidebarLayout from './components/SidebarLayout'
import { normalizeSidebarWidth } from './sidebarWidth'
import Pane from './components/Pane'
import StatusBar from './components/StatusBar'
import TitlebarNavigation from './components/TitlebarNavigation'
import ContextMenu from './components/ContextMenu'
import BatchRenameDialog from './components/BatchRenameDialog'
import useExtractionFeedback from './useExtractionFeedback'
import ExtractionFeedback from './components/ExtractionFeedback'
import ZipDialog, { normalizeZipPrefs, levelOf } from './components/ZipDialog'
import SettingsDialog from './components/SettingsDialog'
import SearchOverlay from './components/SearchOverlay'
import { IconEye, IconEyeOff, IconSearch, IconChevronDown, IconSettings, IconPin, IconSidebar } from './icons'
import {
  listIndexAfterKey,
  normalizeEnterAction,
  otherPaneIndex,
  pageStride,
  paneIndexAfterKey,
  resolveListKey,
  resolvePaneKey,
} from './shortcuts'

const MIME = 'application/x-bento'
// 没有选中项时各窗格共用同一只空 Set。每次渲染 new Set() 会让统计 effect 的依赖一直变，
// 分批加载时每一批都会把更新深度打满。
const EMPTY_SELECTION = new Set()
const EXTRACTABLE_EXTENSIONS = new Set(['zip', 'tar', 'tgz', 'gz', 'tbz', 'tbz2', 'bz2', 'txz', 'xz', 'cpio'])

// 调试埋点：写进 dev 日志（stderr）
const trace = (m) => {
  if (!import.meta.env.DEV) return
  invoke('append_trace_log', { msg: m }).catch(() => {})
  invoke('log_debug', { msg: m }).catch(() => {})
}

const freshWsId = () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

// ---------- 布局预设（grid-template-areas 定义） ----------
export const LAYOUT_PRESETS = [
  { id: '1', panes: 1, cols: '1fr', rows: '1fr', areas: '"a"', names: ['全屏'] },
  { id: '2c', panes: 2, cols: '1fr 1fr', rows: '1fr', areas: '"a b"', names: ['左', '右'] },
  { id: '2r', panes: 2, cols: '1fr', rows: '1fr 1fr', areas: '"a" "b"', names: ['上', '下'] },
  { id: '4', panes: 4, cols: '1fr 1fr', rows: '1fr 1fr', areas: '"a b" "c d"', names: ['左上', '右上', '左下', '右下'] },
  { id: '3l1r', panes: 3, cols: '1.4fr 1fr', rows: '1fr 1fr', areas: '"a b" "a c"', names: ['左', '右上', '右下'] },
  { id: '3l2r', panes: 3, cols: '1.4fr 1fr', rows: '1fr 1fr', areas: '"a b" "c b"', names: ['左', '右', '左下'] },
  { id: '3t2b', panes: 3, cols: '1fr 1fr', rows: '1.4fr 1fr', areas: '"a a" "b c"', names: ['上', '左下', '右下'] },
  { id: '3t1b2', panes: 3, cols: '1fr 1fr', rows: '1fr 1.4fr', areas: '"a b" "c c"', names: ['左上', '右上', '下'] },
  { id: '3c', panes: 3, cols: '1fr 1fr 1fr', rows: '1fr', areas: '"a b c"', names: ['左', '中', '右'] },
  { id: '3r', panes: 3, cols: '1fr', rows: '1fr 1fr 1fr', areas: '"a" "b" "c"', names: ['上', '中', '下'] },
]
const AREA_LETTERS = ['a', 'b', 'c', 'd']
const getPreset = (id) => LAYOUT_PRESETS.find((p) => p.id === id) || LAYOUT_PRESETS[1]
const paneCount = (layoutId) => getPreset(layoutId).panes
const paneName = (layoutId, i) => getPreset(layoutId).names?.[i] || `窗格 ${i + 1}`
const normalizeLayout = l => {
  if (typeof l === 'string' && LAYOUT_PRESETS.some(p => p.id === l)) return l
  return typeof l === 'number' ? ({ 1: '1', 2: '2c', 4: '4' }[l] || '2c') : '2c'
}

const defaultFavorites = home => ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures'].map(name => ({
  name,
  path: `${home}/${name}`,
}))

function sanitizeConfig(saved, home) {
  saved = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  return {
    showHidden: !!saved.showHidden,
    showSidebar: saved.showSidebar !== false,
    sidebarWidth: normalizeSidebarWidth(saved.sidebarWidth),
    tabStyle: saved.tabStyle === 'top' ? 'top' : 'stacked',
    autoRefresh: saved.autoRefresh !== false,
    alwaysOnTop: saved.alwaysOnTop === true,
    enterAction: normalizeEnterAction(saved.enterAction),
    shortcuts: normalizeBindings(saved.shortcuts),
    zipPrefs: normalizeZipPrefs(saved.zipPrefs),
    searchPrefs: {
      scope: ['pane', 'home', 'global'].includes(saved.searchPrefs?.scope) ? saved.searchPrefs.scope : 'global',
      sort: ['btime', 'mtime', 'size', 'name', 'score'].includes(saved.searchPrefs?.sort) ? saved.searchPrefs.sort : 'btime',
      mode: ['name', 'content'].includes(saved.searchPrefs?.mode) ? saved.searchPrefs.mode : 'name',
    },
    searchPaths: Array.isArray(saved.searchPaths)
      ? saved.searchPaths.filter((p) => typeof p === 'string' && p.startsWith('/'))
      : [],
    favorites: Array.isArray(saved.favorites) ? saved.favorites : defaultFavorites(home),
  }
}

function MiniGrid({ preset }) {
  return (
    <span
      className="mini-grid"
      style={{
        gridTemplateColumns: preset.cols,
        gridTemplateRows: preset.rows,
        gridTemplateAreas: preset.areas,
      }}
    >
      {Array.from({ length: preset.panes }, (_, i) => (
        <span key={i} style={{ gridArea: AREA_LETTERS[i] }} />
      ))}
    </span>
  )
}

export default function App() {
  const [analyticsEnabled, onAnalyticsEnabledChange, analyticsPersistenceError] = useUsageAnalytics()
  const [cfg, setCfg] = useState(null)
  const [home, setHome] = useState('/')
  const [recoveryNotice, setRecoveryNotice] = useState(null)
  const [saveError, setSaveError] = useState(null)
  const [focused, setFocused] = useState(0)
  const [sel, setSel] = useState({}) // tabId -> Set(paths)
  const [filters, setFilters] = useState({}) // tabId -> string
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const [clip, setClipState] = useState(getClip) // { mode: 'copy' | 'cut', paths }
  const [menu, setMenu] = useState(null) // { x, y, items, kind? }
  const menuLabels = useFileLabels(menu?.kind === 'file' ? menu.labelPaths : [], menu?.request)
  const renderedMenu = useMemo(() => {
    if (menu?.kind !== 'file') return menu
    const labels = menu.labelPaths.map(path => ({ path, color: menuLabels[path] }))
    return { ...menu, items: menu.items.map(item => item.colors
      ? fileLabelMenuItem(menu.labelPaths, labels, color => item.colors.find(choice => choice.value === color)?.action())
      : item) }
  }, [menu, menuLabels])

  const [templates, setTemplates] = useState([]) // 应用支持目录 templates/ 里的文件
  const [renaming, setRenaming] = useState(null) // { tabId, path, value }
  const [batchRename, setBatchRename] = useState(null) // { tabId, items }
  const [zipDlg, setZipDlg] = useState(null) // { id, paths, dir, name } 「创建归档」对话框
  const [searchOpen, setSearchOpen] = useState(false)
  const [pathEditTick, setPathEditTick] = useState(0) // ⌘⇧G 让聚焦窗格进入路径编辑
  const [flashPane, setFlashPane] = useState(-1)
  const [wsRenaming, setWsRenaming] = useState(null) // { id, value }
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsImportApplied, setSettingsImportApplied] = useState(null)
  const [revealReq, setRevealReqState] = useState(null) // { tabId, path, nonce } 搜索定位后选中文件
  const revealReqRef = useRef(null)
  revealReqRef.current = revealReq
  // Pending and ready history reveals belong to each tab, including inactive tabs.
  const [historyRequests, setHistoryRequests] = useState({})
  const historyRequestsRef = useRef({})
  const setHistoryRequest = (tabId, request) => {
    if (!request && !historyRequestsRef.current[tabId]) return
    const next = { ...historyRequestsRef.current }
    if (request) next[tabId] = request
    else delete next[tabId]
    // Invalidate synchronously so an already queued listing callback cannot win.
    historyRequestsRef.current = next
    setHistoryRequests(next)
  }
  const setRevealReq = request => {
    if (request && typeof request !== 'function') setHistoryRequest(request.tabId, null)
    setRevealReqState(request)
  }
  const cancelHistoryPaths = paths => {
    for (const [tabId, request] of Object.entries(historyRequestsRef.current)) {
      const remaining = request.selectionPaths.filter(path => !paths.has(path))
      if (remaining.length !== request.selectionPaths.length) {
        setHistoryRequest(tabId, remaining.length ? { ...request, path: remaining[0], selectionPaths: remaining,
          nonce: `history-${++transferRevealSequence.current}` } : null)
      }
    }
  }
  const transferRevealSequence = useRef(0)
  const [springOpen, setSpringOpen] = useState(null)
  const [springHover, setSpringHover] = useState(null)
  const [hoverTip, setHoverTip] = useState(null) // { x, y, text } 原生拖拽目标提示
  const undoStackRef = useRef([]) // identified inverse callbacks, kept in memory only
  const [undoRevision, setUndoRevision] = useState(0)
  const [menuFocusRevision, setMenuFocusRevision] = useState(0)
  const fileOperationsPending = useRef(0)
  const beginFileOperation = () => {
    fileOperationsPending.current++
    setUndoRevision(revision => revision + 1)
  }
  const finishFileOperation = () => {
    fileOperationsPending.current--
    setUndoRevision(revision => revision + 1)
  }
  const failedFileClipboard = useRef(null) // { changeCount: number | null, error }
  const consumedCutClipboard = useRef(null) // one completed Bento Cut transaction
  const flashTimer = useRef(null)
  // 活动窗格，以及上一次离开的窗格。多于两个窗格时，F5/F6 送到刚离开的那个。
  // now 在按键时同步更新，长按 Tab 不用等下一次渲染才能继续切。
  const focusTrail = useRef({ now: 0, other: 1 })

  // 闪烁提示：让用户一眼看到导航发生在哪个窗格
  const triggerFlash = (idx) => {
    clearTimeout(flashTimer.current)
    setFlashPane(-1)
    requestAnimationFrame(() => {
      setFlashPane(idx)
      flashTimer.current = setTimeout(() => setFlashPane(-1), 900)
    })
  }
  const [stats, setStats] = useState({}) // tabId -> { count, selCount, selSize }
  const [tick, setTick] = useState(0)
  const [manualRefreshTicks, setManualRefreshTicks] = useState({})
  const [directoryVersions, setDirectoryVersions] = useState({})

  const rowsCache = useRef({}) // tabId -> 当前排序后的条目数组
  const columnDirectories = useRef({}) // tabId -> { root, directory }; only valid while that tab uses columns
  const tabLocationRevisions = useRef({})
  const tabSelectionRevisions = useRef({})
  const previousTabModes = useRef({})
  const columnNavSequence = useRef(0)
  const [columnNavigate, setColumnNavigate] = useState({})
  const cfgRef = useRef(null)
  cfgRef.current = cfg
  useEffect(() => subscribeClip(setClipState), [])
  // 窗口置顶：配置变化（含启动恢复）时同步给原生窗口
  useEffect(() => {
    if (!hasTauri || !cfg) return
    getCurrentWindow().setAlwaysOnTop(!!cfg.alwaysOnTop).catch((e) => trace(`setAlwaysOnTop failed: ${e}`))
  }, [cfg?.alwaysOnTop])

  // The close hook is installed immediately; flushing waits until disk hydration finishes.
  const hydration = useRef(null)
  if (!hydration.current) {
    let resolve
    const promise = new Promise(done => { resolve = done })
    hydration.current = { promise, resolve, error: null }
  }
  const savers = useRef(null)
  const settingsImport = useRef(null)
  if (!savers.current) {
    const onError = error => setSaveError(String(error))
    savers.current = {
      session: createSerialSaver(api.saveSession, { delay: 300, onError }),
      // Commit the migrated session before stripping its legacy fields from config.
      config: createSerialSaver(async prefs => {
        await savers.current.session.flush()
        await api.saveConfig(prefs)
      }, { delay: 300, onError }),
      views: createSerialSaver(api.saveViewSettings, { delay: 0, onError }),
    }
  }
  const queuePersistence = c => {
    if (!c) return
    savers.current.session.update(sessionForDisk(c))
    const importing = settingsImport.current
    if (!importing || importing.persisted) {
      // Before React applies the import, project its successfully saved preferences
      // over the latest live config. Close can then flush newer unrelated settings.
      savers.current.config.update({ ...preferencesForDisk(c), ...(importing?.preferences || {}) })
    }
    if (c.viewSettings) savers.current.views.update(c.viewSettings)
  }
  const flushPersistence = async () => {
    await api.stopExtraction?.()

    await hydration.current.promise
    if (hydration.current.error) throw hydration.current.error
    // Native close must not exit while a manually imported configuration is writing.
    if (settingsImport.current) await settingsImport.current.promise
    // Re-read the live ref after awaiting writes in case navigation happened during IO.
    let before
    do {
      before = cfgRef.current
      queuePersistence(before)
      const results = await Promise.allSettled(Object.values(savers.current).map(saver => saver.flush()))
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    } while (before !== cfgRef.current)
    setSaveError(null)
  }

  const importSettings = async text => {
    const preferences = parseSettingsBackup(text)
    if (settingsImport.current) throw new Error('正在导入设置，请稍候。')
    const operation = { preferences }
    settingsImport.current = operation
    operation.promise = (async () => {
      try {
        // Drain the existing writer before snapshotting unrelated live preferences.
        await savers.current.config.flush()
        await savers.current.config.commit({ ...preferencesForDisk(cfgRef.current), ...preferences })
        operation.persisted = true
        const resumeAutoRefresh = preferences.autoRefresh && cfgRef.current.autoRefresh === false
        // Functional merge preserves any tab, workspace or folder-view changes made during IO.
        setCfg(current => ({ ...current, ...preferences }))
        setSettingsImportApplied(operation)
        if (resumeAutoRefresh) refresh()
        setSaveError(null)
      } catch (error) {
        settingsImport.current = null
        // commit() leaves its previous snapshot intact, so this cannot retry the failed import.
        queuePersistence(cfgRef.current)
        throw error
      }
    })()
    return operation.promise
  }

  // ---------- 启动 ----------
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const h = await api.homeDir()
        const [saved, storedViews, loaded] = await Promise.all([
          api.loadConfig().catch(() => null),
          api.loadViewSettings().catch(() => null),
          api.loadSession().then(value => ({ value }), error => ({ error })),
        ])
        if (!live) return
        const { session, warning } = restoreSession(loaded.value, saved, h)
        const c = { ...sanitizeConfig(saved, h), ...session }
        const focus = c.focusedIdx
        const viewSettings = storedViews && typeof storedViews === 'object'
          ? normalizeViewSettings(storedViews) : seedViewSettings(c.panes, focus)
        const initial = { ...c, viewSettings }
        cfgRef.current = initial
        setHome(h)
        setCfg(initial)
        setFocused(focus)
        if (loaded.error || warning) setRecoveryNotice(warning || `会话读取失败，已从旧配置恢复：${loaded.error}。请检查并重试保存。`)
        hydration.current.resolve()
        trace(`boot: focusedIdx=${focus} layout=${c.layout} panes=${c.panes.length} ws=${c.workspaces.length}`)
      } catch (error) {
        if (!live) return
        hydration.current.error = error
        hydration.current.resolve()
        setRecoveryNotice(`启动恢复失败：${error}`)
      }
    })()
    return () => { live = false }
  }, [])

  // 启动时扫描模板目录；打开空白菜单时会再扫一次，放下新模板不用重启
  useEffect(() => {
    let live = true
    api
      .listTemplates()
      .then((list) => {
        if (live && Array.isArray(list)) setTemplates(list)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  // Compare document snapshots: stats, refresh and preference changes do not write session.json.
  useEffect(() => {
    // Keep stale effects from overwriting the imported disk snapshot before React commits it.
    if (settingsImport.current === settingsImportApplied) settingsImport.current = null
    if (cfg) queuePersistence(cfg)
  }, [cfg, settingsImportApplied])
  useEffect(() => () => { Object.values(savers.current).forEach(saver => saver.dispose()) }, [])

  useEffect(() => {
    if (!hasTauri) return
    const win = getCurrentWindow()
    const coordinator = createSessionClose({
      flush: flushPersistence,
      // destroy bypasses closeRequested, so the flushed close cannot re-enter this hook.
      close: () => win.destroy(),
      reply: (requestId, allowExit) => api.sessionExitReply(requestId, allowExit),
      confirmDiscard: error => confirm(`保存失败：${error}\n仍要退出吗？未保存的更改将丢失。`, {
        title: '无法保存会话', kind: 'warning', okLabel: '仍退出', cancelLabel: '取消退出',
      }),
    })
    const report = error => setSaveError(String(error))
    const registrations = [
      win.onCloseRequested(event => {
        event.preventDefault()
        return coordinator.requestClose().catch(report)
      }),
      listen('bento-session-exit-requested', event => coordinator.requestExit(event.payload?.requestId).catch(report)),
    ]
    return () => { registrations.forEach(registration => registration.then(unlisten => unlisten()).catch(report)) }
  }, [])

  // 路径 → canonicalize 后的键。解析失败时记下词法键，查找缺覆盖就用默认，不把错误抛到界面。
  const keyCache = useRef(new Map())
  const [keyEpoch, setKeyEpoch] = useState(0)
  const keyFor = (path) => {
    const lex = canonicalPathKey(path)
    if (!lex) return null
    return keyCache.current.get(lex) || lex
  }
  const viewPathSig = cfg
    ? cfg.panes.map((p) => `${p.active}\t${p.tabs.map((t) => t.path).join('\t')}`).join('\n')
    : ''
  useEffect(() => {
    if (!viewPathSig) return
    const paths = []
    const seen = new Set()
    for (const pane of cfgRef.current?.panes || []) {
      for (const tab of pane.tabs || []) {
        const lex = canonicalPathKey(tab.path)
        if (!lex || seen.has(lex) || keyCache.current.has(lex)) continue
        seen.add(lex)
        paths.push(tab.path)
      }
    }
    if (!paths.length) return
    let cancelled = false
    ;(async () => {
      let changed = false
      for (const path of paths) {
        const lex = canonicalPathKey(path)
        if (!lex || cancelled) return
        let key = lex
        try {
          key = (await resolveViewKey(path, api.resolvePath)) || lex
        } catch {
          key = lex
        }
        if (cancelled) return
        if (keyCache.current.get(lex) !== key) {
          if (keyCache.current.has(lex)) keyCache.current.delete(lex)
          else if (keyCache.current.size >= 512) {
            const oldest = keyCache.current.keys().next().value
            if (oldest !== undefined) keyCache.current.delete(oldest)
          }
          keyCache.current.set(lex, key)
          if (key !== lex) changed = true
        }
      }
      if (changed && !cancelled) setKeyEpoch((n) => n + 1)
    })()
    return () => {
      cancelled = true
    }
  }, [viewPathSig])

  // 导航、换标签、改排序/列之后，把有效视图写回窗格。缺覆盖时用默认，不报错。
  useLayoutEffect(() => {
    setCfg((c) => {
      if (!c?.viewSettings) return c
      let store = c.viewSettings
      for (const [lex, canon] of keyCache.current) {
        const next = rekeyOverride(store, lex, canon)
        if (next !== store) store = next
      }
      const panes = syncPaneViews(c.panes, store, keyFor)
      if (store === c.viewSettings && panes === c.panes) return c
      return { ...c, viewSettings: store, panes }
    })
  }, [viewPathSig, cfg?.viewSettings, keyEpoch])

  // A view override can change through the context menu as well as Cmd+1/2/3.
  // Keep selection limited to rows the resulting root view can actually show.
  useLayoutEffect(() => {
    if (!cfg?.viewSettings) return
    const leavingColumns = []
    const nextModes = {}
    for (const pane of cfg.panes) {
      for (const tab of pane.tabs) {
        const mode = viewForPath(cfg.viewSettings, keyFor(tab.path)).mode
        const before = previousTabModes.current[tab.id]
        if (before?.root === tab.path && before.mode === 'columns' && mode !== 'columns') leavingColumns.push(tab)
        nextModes[tab.id] = { root: tab.path, mode }
        const column = columnDirectories.current[tab.id]
        if (mode !== 'columns' || column?.root !== tab.path) delete columnDirectories.current[tab.id]
      }
    }
    previousTabModes.current = nextModes
    if (!leavingColumns.length) return
    setSel(previous => {
      let changed = false
      const next = { ...previous }
      for (const tab of leavingColumns) {
        const old = previous[tab.id]
        if (!old) continue
        const visible = new Set([...old].filter(path => parentPath(path) === tab.path))
        if (visible.size !== old.size) { next[tab.id] = visible; changed = true }
      }
      return changed ? next : previous
    })
  }, [viewPathSig, cfg?.viewSettings, keyEpoch])

  // 聚焦窗格变化时持久化
  useEffect(() => {
    if (!cfg) return
    setCfg((c) => {
      const clamped = Math.min(focused, paneCount(c.layout) - 1)
      if (c.focusedIdx === clamped) return c
      return { ...c, focusedIdx: clamped }
    })
  }, [focused])

  // ---------- 拦截外部文件拖放（WebView 默认行为会导航离开） ----------
  useEffect(() => {
    const stop = (e) => {
      const types = [...(e.dataTransfer?.types || [])]
      if (!types.includes(MIME)) e.preventDefault()
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [])

  const visibleCount = cfg ? paneCount(cfg.layout) : 1
  const focusIdx = cfg ? Math.min(focused, visibleCount - 1) : 0
  if (focusTrail.current.now !== focusIdx) {
    focusTrail.current = { now: focusIdx, other: focusTrail.current.now }
  }
  const refresh = () => setTick((t) => t + 1)
  const refreshTab = (tabId) => setManualRefreshTicks((ticks) => bumpManualRefreshTick(ticks, tabId))
  const directoryKeyFor = (path) => directoryKey(path, keyCache.current)
  const refreshDirectories = (paths) => {
    const valid = [...new Set(paths.filter(Boolean))]
    if (!valid.length) return
    // Invalidate lexical and known alias keys immediately, then resolve unknown aliases without scanning.
    setDirectoryVersions(v => invalidateDirectories(v, valid.flatMap(path => [path, directoryKeyFor(path)])))
    Promise.all(valid.map(path => api.resolvePath(path.endsWith('/') ? path : path + '/').catch(() => path))).then(resolved => {
      const extra = resolved.filter((path, i) => directoryKey(path) !== directoryKeyFor(valid[i]))
      if (extra.length) setDirectoryVersions(v => invalidateDirectories(v, extra))
    })
  }

  const archiveOrigins = useRef(new Map())
  const [archiveCompleted, setArchiveCompleted] = useState(null)
  const extraction = useExtractionFeedback(job => {
    refreshDirectories(job.results.flatMap(result => [parentPath(result.source), result.output && parentPath(result.output)]))
    const origin = archiveOrigins.current.get(job.id)
    archiveOrigins.current.delete(job.id)
    setArchiveCompleted({ job, origin })
  }, (job, context) => archiveOrigins.current.set(job.id, context?.tabId || null))
  useEffect(() => {
    if (!cfg || !archiveCompleted) return
    const { job, origin } = archiveCompleted
    const outputs = job.results.filter(r => r.state === 'completed' && r.output).map(r => r.output)
    const tabs = cfg.panes.flatMap(p => p.tabs)
    const tab = origin !== undefined ? tabs.find(t => t.id === origin) : tabs.find(t => t.path === parentPath(job.results[0]?.source || job.source || '/'))
    if (tab && outputs.length) {
      const parent = parentPath(outputs[0]), selected = outputs.filter(path => parentPath(path) === parent)
      nav(tab.id, parent)
      setFilters(filters => ({ ...filters, [tab.id]: '' }))
      setSel(previous => ({ ...previous, [tab.id]: new Set(selected) }))
      setRevealReq({ tabId: tab.id, path: selected[0], selectionPaths: selected, nonce: Date.now() })
    }
    setArchiveCompleted(null)
  }, [cfg, archiveCompleted])

  // ---------- 窗口拖动（标题栏空白处按下即拖，双击最大化） ----------
  const titlebarMouseDown = (e) => {
    if (e.button !== 0) return
    if (e.target.closest('button, input, .seg')) return
    const win = getCurrentWindow()
    if (e.detail >= 2) win.toggleMaximize().catch(() => {})
    else win.startDragging().catch(() => {})
  }

  // ---------- 配置/标签操作 ----------
  const activeTabOf = (pi) => {
    const p = cfg?.panes[pi]
    if (!p) return null
    return p.tabs[p.active] || p.tabs[0]
  }

  // 聚焦窗格当前路径的文件夹名；切换窗格或导航时更新
  const windowTitle = folderTitle(activeTabOf(focusIdx)?.path, home)
  useEffect(() => {
    if (!hasTauri || !cfg) return
    getCurrentWindow().setTitle(windowTitle).catch((e) => trace(`setTitle failed: ${e}`))
  }, [cfg, windowTitle])

  const updateTab = (tabId, fn) =>
    setCfg((c) => ({
      ...c,
      panes: c.panes.map((p) => {
        const ti = p.tabs.findIndex((t) => t.id === tabId)
        if (ti === -1) return p
        return { ...p, tabs: p.tabs.map((t, k) => (k === ti ? fn(t) : t)) }
      }),
    }))

  const locateTab = (tabId) => {
    for (const p of cfg.panes) {
      const t = p.tabs.find((x) => x.id === tabId)
      if (t) return t
    }
    return null
  }
  const workingDirectory = tabId => {
    const current = cfgRef.current
    const tab = current?.panes.flatMap(pane => pane.tabs).find(tab => tab.id === tabId)
    if (!tab) return null
    const column = columnDirectories.current[tabId]
    return column?.directory && column.root === tab.path && viewForPath(current.viewSettings, keyFor(tab.path)).mode === 'columns'
      ? column.directory : tab.path
  }

  const paneIndexOf = (tabId) => cfg.panes.findIndex((p) => p.tabs.some((t) => t.id === tabId))
  const locationChanged = (tabId, preserveHistory = false) => {
    if (!tabId) return
    tabLocationRevisions.current[tabId] = (tabLocationRevisions.current[tabId] || 0) + 1
    if (!preserveHistory) setHistoryRequest(tabId, null)
    setRevealReq(request => request?.tabId === tabId ? null : request)
  }

  const selectionForNavigation = tabId => {
    const pending = historyRequestsRef.current[tabId]
    return pending?.kind === 'history'
      ? pending.selectionPaths : sel[tabId] || EMPTY_SELECTION
  }

  const nav = (tabId, path, isRefresh) => {
    if (isRefresh || !path) {
      refreshTab(tabId)
      return
    }
    const current = locateTab(tabId)
    if (!current || navigateTab(current, { path }) === current) return
    const selection = selectionForNavigation(tabId)
    const returnedChild = childAlongPath(current.path, path)
    trace(`nav tab=${tabId} -> ${path}`)
    locationChanged(tabId)
    updateTab(tabId, t => navigateTab(t, { path, selection }))
    setSel(s => ({ ...s, [tabId]: new Set() }))
    if (returnedChild) {
      setHistoryRequest(tabId, {
        tabId,
        root: path,
        kind: 'history',
        path: returnedChild,
        selectionPaths: [returnedChild],
        nonce: `history-${++transferRevealSequence.current}`,
      })
    }
  }

  const travel = (tabId, step) => {
    const current = locateTab(tabId)
    if (!current) return
    const selection = selectionForNavigation(tabId)
    const next = navigateTab(current, { step, selection })
    if (next === current) return
    locationChanged(tabId)
    updateTab(tabId, t => navigateTab(t, { step, selection }))
    setSel(s => ({ ...s, [tabId]: new Set() }))
    const saved = next.historySelections[next.hi]
    const fallback = !saved?.length ? childAlongPath(current.path, next.path) : null
    const paths = saved?.length ? saved : fallback ? [fallback] : null
    if (paths?.length) setHistoryRequest(tabId, { tabId, root: next.path, kind: 'history', path: paths[0], selectionPaths: paths, nonce: `history-${++transferRevealSequence.current}` })
  }
  const historyReady = (request, paths) => {
    const pending = historyRequestsRef.current[request.tabId]
    if (pending?.nonce !== request.nonce || pending.kind !== 'history') return
    const tab = cfgRef.current?.panes.flatMap(pane => pane.tabs).find(tab => tab.id === request.tabId)
    if (tab?.path !== request.root) return
    const existing = new Set(paths)
    const selected = request.selectionPaths.filter(path => existing.has(path))
    setSel(s => ({ ...s, [request.tabId]: new Set(selected) }))
    setHistoryRequest(request.tabId, selected.length ? { ...request, kind: 'history-ready', path: selected[0], selectionPaths: selected } : null)
  }
  const navBack = tabId => travel(tabId, -1)
  const navForward = tabId => travel(tabId, 1)
  const navParent = tabId => {
    const tab = locateTab(tabId)
    if (!tab) return
    const directory = workingDirectory(tabId)
    if (directory && directory !== tab.path) {
      setColumnNavigate(requests => ({ ...requests, [tabId]: { target: parentPath(directory), select: directory, nonce: ++columnNavSequence.current } }))
    } else {
      nav(tabId, parentPath(tab.path))
    }
  }

  const openEntry = (tabId, entry) => {
    if (entry.is_dir) nav(tabId, entry.path)
    else api.openPath(entry.path).catch((e) => alert(`无法打开: ${e}`))
  }

  const newTab = (pi) =>
    setCfg((c) => ({
      ...c,
      panes: c.panes.map((p, i) => {
        if (i !== pi) return p
        const cur = p.tabs[p.active] || p.tabs[0]
        const tabs = [...p.tabs, blankTab(workingDirectory(cur.id) || cur.path)]
        return { ...p, tabs, active: tabs.length - 1 }
      }),
    }))

  const switchTab = (pi, ti) => {
    const pane = cfgRef.current?.panes[pi]
    if (pane && pane.active !== ti) {
      locationChanged(pane.tabs[pane.active]?.id, true)
      locationChanged(pane.tabs[ti]?.id, true)
    }
    setCfg((c) => ({
      ...c,
      panes: c.panes.map((p, i) => (i === pi ? { ...p, active: ti } : p)),
    }))
  }

  const liveTabIdSig = cfg
    ? [
        ...cfg.panes.flatMap(p => p.tabs.map(t => t.id)),
        ...(cfg.workspaces || []).flatMap(w => (w.panes || []).flatMap(p => (p.tabs || []).map(t => t.id))),
      ].join('\0')
    : ''
  useEffect(() => {
    if (!cfg) return
    const live = new Set(liveTabIdSig ? liveTabIdSig.split('\0') : [])
    for (const map of [
      rowsCache.current,
      columnDirectories.current,
      tabLocationRevisions.current,
      tabSelectionRevisions.current,
      previousTabModes.current,
    ]) {
      for (const id of Object.keys(map)) {
        if (!live.has(id)) delete map[id]
      }
    }
    for (const id of Object.keys(historyRequestsRef.current)) {
      if (!live.has(id)) setHistoryRequest(id, null)
    }
    const prune = (setter) => setter(prev => {
      const keys = Object.keys(prev)
      if (!keys.some(id => !live.has(id))) return prev
      const next = {}
      for (const id of keys) if (live.has(id)) next[id] = prev[id]
      return next
    })
    prune(setSel)
    prune(setStats)
    prune(setFilters)
    prune(setColumnNavigate)
  }, [liveTabIdSig])

  const closeTabOf = (tabId) =>
    setCfg((c) => {
      const pi = c.panes.findIndex((p) => p.tabs.some((t) => t.id === tabId))
      if (pi === -1) return c
      const pane = c.panes[pi]
      const ti = pane.tabs.findIndex((t) => t.id === tabId)
      if (pane.tabs.length > 1) {
        const tabs = pane.tabs.filter((_, k) => k !== ti)
        const active = Math.max(0, Math.min(pane.active > ti ? pane.active - 1 : pane.active, tabs.length - 1))
        return { ...c, panes: c.panes.map((p, i) => (i === pi ? { ...p, tabs, active } : p)) }
      }
      // 该窗格只剩一个标签：多窗格时移除整个窗格
      if (c.panes.length <= 1) return c
      const panes = c.panes.filter((_, i) => i !== pi)
      const layout = panes.length >= 4 ? 4 : panes.length >= 2 ? 2 : 1
      return { ...c, panes, layout }
    })

  const closeOtherTabs = (tabId) =>
    setCfg((c) => ({
      ...c,
      panes: c.panes.map((p) => {
        const keep = p.tabs.find((t) => t.id === tabId)
        if (!keep) return p
        return { ...p, tabs: [keep], active: 0 }
      }),
    }))

  const setLayout = (presetId) => {
    const preset = getPreset(presetId)
    setCfg((c) => {
      const panes = [...c.panes]
      while (panes.length < preset.panes) panes.push(blankPane(panes[0]?.tabs[0]?.path || home))
      return { ...c, layout: presetId, panes }
    })
    setLayoutPickerOpen(false)
  }

  const [layoutPickerOpen, setLayoutPickerOpen] = useState(false)
  const layoutPreset = getPreset(cfg?.layout)

  // 原生拖拽：接收来自其他软件/本应用（搜索结果、文件行）的拖放
  useEffect(() => {
    if (!hasTauri) return
    let highlightedRow = null
    let live = true
    const doneTimers = new Map()
    const spring = createSpringLoader()
    const cancelSpring = () => { spring.cancel(); setSpringOpen(null); setSpringHover(null) }
    const cancelKey = e => { if (e.key === 'Escape') cancelSpring() }
    window.addEventListener('keydown', cancelKey, true)
    window.addEventListener('blur', cancelSpring)
    const paneDestination = (el) => {
      const paneEl = el.closest('.pane')
      if (!paneEl) return null
      const idx = [...document.querySelectorAll('.panes > .pane')].indexOf(paneEl)
      const pane = cfgRef.current?.panes[idx]
      const tab = pane?.tabs[pane.active]
      return tab ? workingDirectory(tab.id) : null
    }
    const transferMode = (dest, paths) => {
      const volOf = (p) => p.match(/^\/Volumes\/[^/]+/)?.[0] || '/'
      return paths.every((p) => volOf(p) === volOf(dest)) ? 'move' : 'copy'
    }
    const flashDone = (row) => {
      if (!live || !row?.isConnected) return
      clearTimeout(doneTimers.get(row))
      row.classList.remove('drop-done')
      // 连续投放到同一行时，重新开始确认动画。
      void row.offsetWidth
      row.classList.add('drop-done')
      doneTimers.set(row, setTimeout(() => {
        row.classList.remove('drop-done')
        doneTimers.delete(row)
      }, 300))
    }
    const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/'
    const descOf = (el) => (el ? `${el.tagName}.${String(el.className).slice(0, 40)}` : 'null')
    // 命中计划：侧边栏书签 / 文件夹行 / 窗格空白（= 当前目录）。
    // 坐标：macOS 上 wry 的 draggingLocation 是窗口内的逻辑点（= CSS px），Tauri 虽把它标成
    // PhysicalPosition，但不会再乘缩放比（实测 ratio=2 时 drop 坐标与鼠标 CSS 位置 1:1，
    // innerWidth=2056 内可达 2056）。所以直接 elementFromPoint，不要再乘/除 devicePixelRatio。
    const planDrop = (position, paths) => {
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null
      const hit = document.elementFromPoint(position.x, position.y)
      if (!hit) return null
      const sb = hit.closest('.sb-item:not(.ws-item)')
      if (sb) {
        const name = sb.querySelector('span')?.textContent || sb.textContent
        return { kind: 'bookmark', el: sb, text: `添加到「${name}」`, hit }
      }
      const paneEl = hit.closest('.panes > .pane')
      if (!paneEl) return null
      const base = paneDestination(paneEl)
      if (!base) return null
      const row = hit.closest('.row[data-dir], .icon-item[data-dir], .column-item[data-dir], .stack-spine[data-dir]')
      const column = hit.closest('[data-column-path]')
      const dest = row ? row.dataset.path : column?.dataset.columnPath || base
      const label = row ? row.querySelector('.name, .view-file-name, .stack-spine-label')?.textContent || basename(dest) : basename(dest) || dest
      if (paths?.length) {
        // 不能拖进自己/自己的子目录；全部本来就在目标目录里则无事可做
        if (paths.some((p) => dest === p || dest.startsWith(p + '/'))) return null
        if (paths.every((p) => dirOf(p) === dest)) return null
      }
      const mode = !isInternalDrag(paths) ? 'copy' : transferMode(dest, paths)
      const verb = mode === 'move' ? '移动' : '复制'
      return {
        kind: row ? 'folder' : 'pane',
        tabId: paneEl.dataset.tabId,
        root: base,
        el: row || paneEl,
        dest,
        mode,
        text: `${verb}到「${label}」`,
        hit,
      }
    }
    const highlightRow = (el, text) => {
      if (el === highlightedRow) return
      highlightedRow?.classList.remove('native-drop-target')
      highlightedRow = el
      highlightedRow?.classList.add('native-drop-target')
      if (el) {
        const rect = el.getBoundingClientRect()
        const isPane = el.classList.contains('pane')
        setHoverTip({
          x: rect.left + rect.width / 2,
          y: isPane ? rect.top + 40 : rect.top - 8,
          text,
        })
      } else {
        setHoverTip(null)
      }
    }
    let dragPaths = []
    let lastDrop = { sig: '', t: 0 }
    const un = getCurrentWindow().onDragDropEvent(async (ev) => {
      if (!live) return
      const { type, position, paths } = ev.payload
      if (type !== 'over') {
        const plan = position ? planDrop(position, paths?.length ? paths : dragPaths) : null
        trace(
          `dde ${type} pos=${position ? `${Math.round(position.x)}x${Math.round(position.y)}` : '-'} ratio=${window.devicePixelRatio} inner=${window.innerWidth}x${window.innerHeight} internal=${dragState.internal} paths=${paths?.length ?? '-'} first=${paths?.[0] ?? '-'} hit=${descOf(plan?.hit)} plan=${plan ? `${plan.kind}:${plan.mode || ''}:${plan.dest || plan.text}` : 'none'}`
        )
      }
      if (type === 'leave' || type === 'cancelled') {
        cancelSpring()
        highlightRow(null)
        return
      }
      if (type === 'enter') dragPaths = paths || []
      if (type === 'enter' || type === 'over') {
        const plan = planDrop(position, dragPaths)
        highlightRow(plan?.el || null, plan?.text)
        // Track any list row, including files, so entering an expanded subtree
        // keeps its parents open even when the actual drop target is the pane.
        const hit = position && Number.isFinite(position.x) && Number.isFinite(position.y)
          ? document.elementFromPoint(position.x, position.y) : null
        const row = hit?.closest('.row[data-path]')
        const pane = hit?.closest('.panes > .pane')
        const hover = dragPaths.length && pane
          ? { tabId: pane.dataset.tabId, root: paneDestination(pane), path: row?.dataset.path || null }
          : { tabId: null, root: null, path: null }
        setSpringHover(current => current?.tabId === hover.tabId && current?.root === hover.root && current?.path === hover.path ? current : hover)
        const canSpring = dragPaths.length && plan?.kind === 'folder' && plan.el.dataset.springFolder === plan.dest
        spring.hover(canSpring ? `${plan.tabId}\0${plan.dest}` : null, () => {
          if (!live || !plan.el.isConnected) return false
          const current = planDrop(position, dragPaths)
          return current?.el === plan.el && current.tabId === plan.tabId && current.root === plan.root
            && current.dest === plan.dest && current.el.dataset.springFolder === plan.dest
        }, () => setSpringOpen({ tabId: plan.tabId, path: plan.dest, root: plan.root, element: plan.el }))
        return
      }
      if (type !== 'drop') return
      const dropPlan = planDrop(position, paths?.length ? paths : dragPaths)
      cancelSpring()
      highlightRow(null)
      const dropped = paths?.length ? paths : dragPaths
      dragPaths = []
      if (!dropped.length) return
      // wry 偶尔把同一事件投递两次，2 次 transfer 会产生重复副本
      const sig = `${dropped.join('|')}@${Math.round(position.x)}x${Math.round(position.y)}`
      const now = Date.now()
      if (sig === lastDrop.sig && now - lastDrop.t < 800) return
      lastDrop = { sig, t: now }
      const plan = dropPlan
      if (!plan) return
      // 命中侧边栏条目 → 添加书签
      if (plan.kind === 'bookmark') {
        setCfg((c) => {
          if (c.favorites.some((f) => f.path === dropped[0])) return c
          return { ...c, favorites: [...c.favorites, { name: basename(dropped[0]), path: dropped[0] }] }
        })
        flashDone(plan.el)
        return
      }
      // 命中窗格/文件夹行 → 传入。本应用内拖拽：同卷移动、跨卷复制；外部（Finder/微信）一律复制，不动对方的源文件
      const target = plan.kind === 'folder' ? plan.el : null
      transferInto(plan.dest, dropped, plan.mode, () => {
        if (target?.isConnected) flashDone(target)
      }, plan.tabId)
    })
    return () => {
      live = false
      spring.cancel()
      window.removeEventListener('keydown', cancelKey, true)
      window.removeEventListener('blur', cancelSpring)
      highlightRow(null)
      for (const [row, timer] of doneTimers) {
        clearTimeout(timer)
        row.classList.remove('drop-done')
      }
      doneTimers.clear()
      un.then((f) => f()).catch(() => {})
    }
  }, [])

  // 窗口大小/位置变化后防抖保存（配合 window-state 插件，重启原样恢复）
  useEffect(() => {
    if (!hasTauri) return
    const win = getCurrentWindow()
    let t = null
    const save = () => {
      clearTimeout(t)
      t = setTimeout(() => invoke('save_window_state').catch(() => {}), 400)
    }
    const un1 = win.onResized(save)
    const un2 = win.onMoved(save)
    return () => {
      clearTimeout(t)
      un1.then((f) => f()).catch(() => {})
      un2.then((f) => f()).catch(() => {})
    }
  }, [])

  // ---------- 工作区 ----------
  const resetTransientState = () => {
    historyRequestsRef.current = {}
    setHistoryRequests({})
    setSel({})
    setFilters({})
    rowsCache.current = {}
    setRenaming(null)
  }

  // 载入某个工作区快照到实时状态（tab 全部重新分配 id，避免与现存 tab 冲突）
  const loadWorkspaceState = (ws) => {
    const clamped = Math.min(ws.focusedIdx || 0, paneCount(ws.layout) - 1)
    setCfg((c) => ({
      ...c,
      // 离开前把实时状态镜像进原活动工作区
      workspaces: c.workspaces.map((w) =>
        w.id === c.activeWorkspace
          ? { ...w, panes: c.panes, layout: c.layout, focusedIdx: c.focusedIdx }
          : w
      ),
      activeWorkspace: ws.id,
      panes: ws.panes.map((p) => ({ ...p, tabs: p.tabs.map((t) => ({ ...t, id: freshId() })) })),
      layout: ws.layout,
      focusedIdx: clamped,
    }))
    setFocused(clamped)
    resetTransientState()
  }

  const switchWorkspace = (id) => {
    if (!cfg || id === cfg.activeWorkspace) return
    const target = cfg.workspaces.find((w) => w.id === id)
    if (!target) return
    trace(`ws-switch -> ${target.name} (${target.panes.length} panes)`)
    loadWorkspaceState(target)
  }

  const createWorkspace = () => {
    if (!cfg) return
    const cur = cfg.panes[0]?.tabs[0]?.path || home
    const ws = {
      id: freshWsId(),
      name: `工作区 ${cfg.workspaces.length + 1}`,
      panes: [blankPane(cur), blankPane(cur)],
      layout: 2,
      focusedIdx: 0,
    }
    setCfg((c) => ({
      ...c,
      workspaces: [
        ...c.workspaces.map((w) =>
          w.id === c.activeWorkspace
            ? { ...w, panes: c.panes, layout: c.layout, focusedIdx: c.focusedIdx }
            : w
        ),
        ws,
      ],
      activeWorkspace: ws.id,
      panes: ws.panes,
      layout: ws.layout,
      focusedIdx: 0,
    }))
    setFocused(0)
    resetTransientState()
    trace(`ws-create ${ws.name}`)
  }

  const deleteWorkspace = (id) => {
    if (!cfg || cfg.workspaces.length <= 1) return
    if (id === cfg.activeWorkspace) {
      const next = cfg.workspaces.find((w) => w.id !== id)
      loadWorkspaceState(next)
    }
    setCfg((c) => ({ ...c, workspaces: c.workspaces.filter((w) => w.id !== id) }))
    trace(`ws-delete ${id}`)
  }

  const renameWorkspace = (id, name) => {
    const v = (name || '').trim()
    if (!v) return
    setCfg((c) => ({ ...c, workspaces: c.workspaces.map((w) => (w.id === id ? { ...w, name: v } : w)) }))
  }

  const workspaceMenu = (x, y, id, name) =>
    setMenu({
      x,
      y,
      items: [
        { label: '重命名', action: () => setWsRenaming({ id, value: name }) },
        {
          label: '删除',
          danger: true,
          disabled: cfg.workspaces.length <= 1,
          action: () => deleteWorkspace(id),
        },
      ],
    })

  // ---------- 选择 ----------
  const onSelect = (tabId, next) => {
    setHistoryRequest(tabId, null)
    tabSelectionRevisions.current[tabId] = (tabSelectionRevisions.current[tabId] || 0) + 1
    setRevealReq(request => request?.tabId === tabId && request.selectionPaths ? null : request)
    setSel((s) => ({ ...s, [tabId]: next }))
    if (next.size === 1) previewNavigation.current?.selectionChanged(tabId, [...next][0])
  }
  const selArr = (tabId) => Array.from(sel[tabId] || [])

  const previewDeps = useRef(null)
  previewDeps.current = {
    getRows: (tabId, directory) => {
      const owner = cfgRef.current?.panes.slice(0, visibleCount).find(p => (p.tabs[p.active] || p.tabs[0])?.id === tabId)
      const tab = owner && (owner.tabs[owner.active] || owner.tabs[0])
      return tab?.path === directory ? rowsCache.current[tabId] || [] : []
    },
    select: (tabId, path) => onSelect(tabId, new Set([path])),
    reveal: (tabId, path) => setRevealReq({ tabId, path, nonce: Date.now() }),
    present: (path, paths, session) => api.quickLook(path, paths, session).catch(error => {
      alert(`无法预览：${error}`)
      throw error
    }),
    update: (path, paths, session, revision) => api.updateQuickLook(path, paths, session, revision),
  }
  const previewNavigation = useRef(null)
  if (!previewNavigation.current) previewNavigation.current = createQuickLookNavigation({
    getRows: (...args) => previewDeps.current.getRows(...args),
    select: (...args) => previewDeps.current.select(...args),
    reveal: (...args) => previewDeps.current.reveal(...args),
    present: (...args) => previewDeps.current.present(...args),
    update: (...args) => previewDeps.current.update(...args),
  })
  useEffect(() => {
    if (!hasTauri) return
    let live = true
    const unsubs = [
      listen('bento-quick-look-navigate', e => live && previewNavigation.current.navigate(e.payload)),
      listen('bento-quick-look-closed', e => live && previewNavigation.current.closed(e.payload)),
    ]
    return () => { live = false; unsubs.forEach(p => p.then(unlisten => unlisten())) }
  }, [])

  // ---------- 文件操作 ----------
  const reportErrors = (items) => {
    const bad = (items || []).filter((x) => !x.ok && !x.cancelled && x.error)
    if (bad.length) alert(bad.map((b) => `${basename(b.source)}: ${b.error}`).join('\n'))
  }

  // 多选时按当前列表顺序输出，避免 Set 插入序和肉眼看到的行序不一致。
  const orderedPaths = (tabId, paths) => {
    const list = paths?.length ? paths : selArr(tabId)
    if (list.length < 2) return list
    const rows = rowsCache.current[tabId] || []
    const order = new Map(rows.map((r, i) => [r.path, i]))
    return [...list].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9))
  }

  const copyPlainPaths = (tabId, paths) => {
    const list = (paths || []).filter((p) => typeof p === 'string' && p)
    if (!list.length) return
    const text = list.join('\n')
    writeText(text).catch(() => copyText(text)).catch(e => alert(String(e)))
  }

  // Plain-text names are an explicit command, separate from native file-copy references.
  const copyPlainNames = (tabId, paths) => {
    const list = orderedPaths(tabId, paths).filter(path => typeof path === 'string' && path)
    if (!list.length) return
    const text = list.map(basename).join('\n')
    return writeText(text).catch(() => copyText(text)).catch(error => alert(String(error)))
  }

  // Receipts stay in memory only. An inverse must identify the actual native result.
  const identified = r => typeof r.dest === 'string' && r.dest.startsWith('/')
    && typeof r.identity?.dev === 'string' && /^\d+$/.test(r.identity.dev)
    && typeof r.identity?.ino === 'string' && /^\d+$/.test(r.identity.ino)
  const undoError = (message, cancelled = false) => Object.assign(new Error(message), { cancelled })
  const restoreUndo = (moves) => {
    let pending = [...moves].reverse().filter(m => m.dest !== m.source)
      .map(m => ({ source: m.dest, dest: m.source, identity: m.identity }))
    return async () => {
      if (!pending.length) return
      const results = await api.restoreMoves(pending)
      const completed = (results || []).filter(r => r.ok && pending.some(m => r.source === m.source && r.dest === m.dest))
      releasePaths(completed.map(r => r.source))
      pending = pending.filter(m => !completed.some(r => r.source === m.source && r.dest === m.dest))
      if (pending.length) {
        const errors = (results || []).filter(r => !r.ok && !r.cancelled && r.error)
        throw undoError(errors.map(r => `${basename(r.source)}: ${r.error}`).join('\n') || '部分项目未恢复',
          !errors.length && results?.some(r => r.cancelled))
      }
    }
  }

  const trashUndo = (copies) => {
    let pending = [...copies].reverse()
    return async () => {
      if (!pending.length) return
      const result = await api.trash(pending.map(r => r.dest), pending.map(r => ({ path: r.dest, ...r.identity })))
      const completed = new Set((result?.entries || []).map(e => e.original))
      releasePaths(pending.filter(r => completed.has(r.dest)).map(r => r.dest))
      pending = pending.filter(r => !completed.has(r.dest))
      if (result?.error || pending.length) throw undoError(result?.error || '部分项目未移到废纸篓', !!result?.cancelled)
    }
  }

  const releasePaths = paths => {
    const gone = new Set(paths)
    if (gone.size) {
      cancelHistoryPaths(gone)
      setSel(s => Object.fromEntries(Object.entries(s).map(([id, paths]) => [id, new Set([...paths].filter(p => !gone.has(p)))])))
      setRevealReq(request => gone.has(request?.path) ? null : request)
      window.dispatchEvent(new CustomEvent('bento-moved', { detail: { paths: [...gone] } }))
    }
  }

  const releaseMoved = (completed, originalClip) => {
    releasePaths(completed.filter(r => r.dest !== r.source).map(r => r.source))
    // Do not consume a clipboard replaced while the native operation was running.
    if (originalClip?.mode === 'cut' && getClip() === originalClip) {
      const done = new Set(completed.map(r => r.source))
      const remaining = originalClip.paths.filter(p => !done.has(p))
      if (!remaining.length && originalClip.ownerToken) {
        consumedCutClipboard.current = {
          changeCount: originalClip.changeCount,
          ownerToken: originalClip.ownerToken,
          paths: originalClip.clipboardPaths,
        }
      }
      retainCut(remaining)
    }
  }

  // A transfer may finish after the user has changed tabs or directories. Only
  // reveal results in the visible destination that initiated the operation.
  const transferTarget = (dest, tabId) => {
    if (!tabId || workingDirectory(tabId) !== dest) return null
    const current = cfgRef.current
    const visible = current?.panes.slice(0, paneCount(current.layout))
    const pane = visible?.find(p => p.tabs[p.active]?.id === tabId)
    return pane ? { tabId, tab: pane.tabs[pane.active], dest,
      locationRevision: tabLocationRevisions.current[tabId] || 0,
      selectionRevision: tabSelectionRevisions.current[tabId] || 0 } : null
  }

  const revealTransfer = (receipts, target) => {
    if (!target || !receipts.length) return
    const current = cfgRef.current
    const visible = current?.panes.slice(0, paneCount(current.layout))
    const pane = visible?.find(p => p.tabs[p.active]?.id === target.tabId)
    if (pane?.tabs[pane.active] !== target.tab || workingDirectory(target.tabId) !== target.dest
      || (tabLocationRevisions.current[target.tabId] || 0) !== target.locationRevision
      || (tabSelectionRevisions.current[target.tabId] || 0) !== target.selectionRevision) return
    const match = makeMatcher(filtersRef.current[target.tabId])
    const paths = [...new Set(receipts.map(r => r.dest).filter(path => parentPath(path) === target.dest
      && (current.showHidden || !basename(path).startsWith('.')) && (!match || match(basename(path)))))]
    if (!paths.length) return // folder-row drops and paths outside this listing keep their existing feedback
    setHistoryRequest(target.tabId, null)
    setSel(s => ({ ...s, [target.tabId]: new Set(paths) }))
    // Column child directories use their row selection; list and icon views can
    // scroll to a receipt through Pane's existing reveal request.
    if (viewForPath(current.viewSettings, keyFor(target.tab.path)).mode === 'columns') return
    setRevealReq({ tabId: target.tabId, path: paths[0], selectionPaths: paths,
      nonce: ++transferRevealSequence.current })
  }

  const undoBoundary = () => new Set(undoStackRef.current)
  const invalidateUndo = boundary => {
    const next = undoStackRef.current.filter(item => !boundary.has(item))
    if (next.length !== undoStackRef.current.length) {
      undoStackRef.current = next
      setUndoRevision(revision => revision + 1)
    }
  }

  const completeTransfer = (results, dest, paths, mode, originalClip, onSuccess, boundary, target) => {
    const items = results || []
    // Only the native path can confirm that cancellation preceded all changes.
    // Keep the last Undo and listing untouched for that explicit no-op.
    if (items.length === paths.length && items.every(r => !r.ok && r.cancelled && r.unchanged)) return
    const ok = items.filter(r => r.ok)
    const known = ok.filter(identified)
    // A native failure can have unreported effects. Never expose an older,
    // unrelated inverse after an operation whose actual result is unknown.
    if (items.length !== paths.length || items.some(r => !r.ok && !(r.cancelled && r.unchanged))
      || known.length !== ok.length) invalidateUndo(boundary)
    refreshDirectories([...new Set([
      ...items.flatMap(r => r.affectedDirectories || []),
      dest,
      ...(mode === 'move' ? paths.map(parentPath) : []),
      ...ok.filter(r => r.dest).map(r => parentPath(r.dest)),
    ])])
    const changed = known.filter(r => r.dest !== r.source)
    if (changed.length) pushUndo(mode === 'move' ? restoreUndo(changed) : trashUndo(changed),
      [...new Set([dest, ...changed.flatMap(r => mode === 'move' ? [parentPath(r.source), parentPath(r.dest)] : [parentPath(r.dest)])])])
    if (mode === 'move') releaseMoved(ok, originalClip)
    revealTransfer(known, target)
    if (ok.length === paths.length) onSuccess?.()
    reportErrors(items)
  }

  const transferInto = async (dest, paths, mode, onSuccess, targetTabId, startedTarget) => {
    if (!paths?.length) return
    const target = startedTarget === undefined ? transferTarget(dest, targetTabId) : startedTarget
    const originalClip = getClip()
    const boundary = undoBoundary()
    beginFileOperation()
    try {
      const results = await api.transfer(paths, dest, mode)
      completeTransfer(results, dest, paths, mode, originalClip, onSuccess, boundary, target)
    } catch (e) {
      invalidateUndo(boundary)
      refreshDirectories([dest, ...(mode === 'move' ? paths.map(parentPath) : [])])
      alert(`操作失败: ${e}`)
    } finally { finishFileOperation() }
  }

  const moveInto = async (dest, paths, targetTabId, startedTarget) => {
    if (!paths?.length) return
    const target = startedTarget === undefined ? transferTarget(dest, targetTabId) : startedTarget
    const originalClip = getClip()
    const boundary = undoBoundary()
    beginFileOperation()
    try {
      const results = await api.moveItems(paths, dest)
      completeTransfer(results, dest, paths, 'move', originalClip, undefined, boundary, target)
    } catch (e) {
      invalidateUndo(boundary)
      refreshDirectories([dest, ...paths.map(parentPath)])
      alert(`移动失败: ${e}`)
    } finally { finishFileOperation() }
  }

  const pushUndo = (undo, directories = []) => {
    undoStackRef.current.push({ undo, directories })
    if (undoStackRef.current.length > 30) undoStackRef.current.shift()
    setUndoRevision(revision => revision + 1)
  }

  const undoLast = async () => {
    const op = undoStackRef.current.at(-1)
    if (!op || fileOperationsPending.current || undoStackRef.current.some(item => item.busy)) return
    op.busy = true
    beginFileOperation()
    try {
      await op.undo()
      const index = undoStackRef.current.indexOf(op)
      if (index >= 0) undoStackRef.current.splice(index, 1)
    } catch (e) {
      const index = undoStackRef.current.indexOf(op)
      if (index > 0) undoStackRef.current.splice(0, index)
      if (!e.cancelled) alert(`撤销失败: ${e}`)
    } finally {
      refreshDirectories(op.directories)
      op.busy = false
      finishFileOperation()
    }
  }

  const doTrash = async (tabId, paths) => {
    const list = paths?.length ? paths : selArr(tabId)
    if (!list.length) return
    const boundary = undoBoundary()
    beginFileOperation()
    try {
      const result = await api.trash(list)
      const entries = result?.entries || []
      const receipts = entries.map(e => ({ source: e.original, dest: e.trashed, identity: e.identity }))
      const known = receipts.filter(identified)
      if (result?.error || result?.cancelled || entries.length !== list.length || known.length !== entries.length) invalidateUndo(boundary)
      refreshDirectories([...list.map(parentPath), ...entries.filter(e => e.trashed).map(e => parentPath(e.trashed))])
      const gone = new Set(entries.map(e => e.original))
      cancelHistoryPaths(gone)
      setSel(s => ({ ...s, [tabId]: new Set([...(s[tabId] || [])].filter(p => !gone.has(p))) }))
      if (known.length) pushUndo(restoreUndo(known), [...new Set(known.flatMap(r => [parentPath(r.source), parentPath(r.dest)]))])
      if (result?.error && !result.cancelled) alert(result.error)
    } catch (e) {
      invalidateUndo(boundary)
      refreshDirectories(list.map(parentPath))
      alert(String(e))
    } finally { finishFileOperation() }
  }

  const doCopyCut = (tabId, mode, explicitPaths) => {
    const paths = explicitPaths ?? selArr(tabId)
    const cut = mode === 'cut' || mode === 'move'
    if (!paths.length) {
      // ⌘C 没有选中项时取消剪切；已有拷贝则保持，避免把拷贝剪贴板清掉。
      if (!cut) clearCut()
      return
    }
    consumedCutClipboard.current = null
    const next = { mode: cut ? 'cut' : 'copy', paths: [...paths],
      clipboardPaths: [...paths] }
    setClip(next)
    // Both gestures publish file-copy references atomically. Only Bento moves
    // a Cut whose native ownership token and exact file list are still current.
    const fail = (error, changeCount = null) => {
      next.clipboardError = error
      if (getClip() === next) failedFileClipboard.current = { changeCount, error }
      trace(`clipboard FAILED ${error}`)
    }
    next.pending = api.copyFilesToClipboard(paths).then(result => {
      if (!result?.ok || !Number.isSafeInteger(result.changeCount) || !result.ownerToken) {
        fail(result?.error || '文件剪贴板写入未确认',
          Number.isSafeInteger(result?.changeCount) ? result.changeCount : null)
        return
      }
      next.changeCount = result.changeCount
      next.ownerToken = result.ownerToken
      if (getClip() === next) failedFileClipboard.current = null
    }, error => fail(error))
  }

  const doPaste = async (tabId, directory) => {
    const dest = directory || workingDirectory(tabId)
    if (!dest) return
    const target = transferTarget(dest, tabId)
    const current = getClip()
    await current?.pending
    if (current && getClip() !== current) return
    try {
      const snapshot = await api.readFileClipboard()
      if (current && getClip() !== current) return
      const consumed = consumedCutClipboard.current
      if (consumed) {
        if (consumed.changeCount === snapshot.changeCount
          && consumed.ownerToken === snapshot.ownerToken
          && consumed.paths?.length === snapshot.paths?.length
          && consumed.paths.every((path, index) => path === snapshot.paths[index])) return
        consumedCutClipboard.current = null
      }
      const failed = failedFileClipboard.current
      if (failed) {
        if (failed.changeCount === null || failed.changeCount === snapshot.changeCount) {
          alert(`无法写入文件剪贴板: ${failed.error}`)
          if (current && getClip() === current) setClip(null)
          if (failed.changeCount === null) failedFileClipboard.current = null
          return
        }
        failedFileClipboard.current = null
      }
      if (current?.mode === 'cut' && current.ownerToken
        && current.ownerToken === snapshot.ownerToken
        && current.changeCount === snapshot.changeCount
        && current.clipboardPaths?.length === snapshot.paths?.length
        && current.clipboardPaths.every((path, index) => path === snapshot.paths[index])) {
        if (current.paths.length) await moveInto(dest, current.paths, tabId, target)
      } else if (snapshot.paths?.length) {
        await transferInto(dest, snapshot.paths, 'copy', undefined, tabId, target)
      } else {
        const boundary = undoBoundary()
        beginFileOperation()
        try {
          const receipt = await api.pasteImageFromClipboard(dest, snapshot.changeCount)
          if (!receipt) return // ordinary text clipboard
          const item = { dest: receipt.path, identity: receipt.identity }
          if (identified(item)) pushUndo(trashUndo([item]), [dest])
          else invalidateUndo(boundary)
          refreshDirectories([dest])
          if (identified(item)) revealTransfer([item], target)
        } catch (error) {
          invalidateUndo(boundary)
          refreshDirectories([dest])
          alert(`粘贴图片失败: ${error}`)
        } finally {
          finishFileOperation()
        }
      }
    } catch (error) {
      alert(`无法读取文件剪贴板: ${error}`)
    }
  }

  // 收藏常用目录（书签）：去重
  const addFavorite = (path) => {
    if (!path) return
    setCfg((c) => {
      if (c.favorites.some((f) => f.path === path)) return c
      return { ...c, favorites: [...c.favorites, { name: basename(path), path }] }
    })
  }

  // ---------- 压缩（QSpace 风格「创建归档」）----------
  const runZip = async (paths, dir, o, tabId) => {
    const boundary = undoBoundary()
    beginFileOperation()
    try {
      const result = await extraction.compress(paths, dir, {
        name: o.name, level: o.level, password: o.password || undefined, separate: o.separate,
      }, { tabId })
      if (!result) return
      const entries = result?.entries || []
      const known = entries.map(r => ({ dest: r.path, identity: r.identity })).filter(identified)
      if (!Array.isArray(result?.entries) || result?.error || known.length !== entries.length) invalidateUndo(boundary)
      if (known.length) pushUndo(trashUndo(known), [dir])
    } catch (e) {
      invalidateUndo(boundary)
      alert(String(e))
    } finally {
      refreshDirectories([dir])
      finishFileOperation()
    }
  }
  // 默认文件名：单个项目 = 该项目名.zip；多个项目 = 当前文件夹名.zip
  const zipDefaultName = (paths, dir) =>
    paths.length === 1 ? `${basename(paths[0])}.zip` : `${basename(dir) || '归档'}.zip`
  const zipMenuItems = (paths, dir, entry, tabId) => {
    const p = normalizeZipPrefs(cfg.zipPrefs)
    const name = zipDefaultName(paths, dir)
    const openDlg = () => setZipDlg({ id: Date.now(), paths, dir, name, tabId })
    const what = paths.length > 1 ? ` ${paths.length} 个项目` : ''
    const title = paths.length > 1 ? `压缩 ${paths.length} 个项目` : `压缩「${entry.name}」`
    if (!p.oneClick) return [{ label: `压缩${what}…`, title, action: openDlg }]
    return [
      {
        label: `压缩${what}`,
        title,
        action: () =>
          runZip(paths, dir, { name, level: levelOf(p), password: p.password, separate: p.separate && paths.length > 1 }, tabId),
      },
      { label: '压缩选项…', action: openDlg },
    ]
  }

  const doDuplicate = (tabId, paths) => {
    const list = paths?.length ? paths : selArr(tabId)
    const sourceParent = list.length ? parentPath(list[0]) : null
    const dest = sourceParent && list.every(path => parentPath(path) === sourceParent)
      ? sourceParent : workingDirectory(tabId)
    if (list.length && dest) transferInto(dest, list, 'copy', undefined, tabId)
  }

  // Create and its optional inline rename are two explicit Undo entries.
  // Completion identity is supplied by the same backend mutation, never inferred from a listing.
  const createItem = async (tabId, method, args, selectAll = false) => {
    const boundary = undoBoundary()
    beginFileOperation()
    try {
      const receipt = await api[method](...args)
      const item = { dest: receipt?.path, identity: receipt?.identity }
      if (identified(item)) pushUndo(trashUndo([item]), [parentPath(item.dest)])
      else invalidateUndo(boundary)
      if (receipt?.path) {
        setHistoryRequest(tabId, null)
        setSel(s => ({ ...s, [tabId]: new Set([receipt.path]) }))
        setRenaming({ tabId, path: receipt.path, value: basename(receipt.path), selectAll })
      }
    } catch (e) {
      invalidateUndo(boundary)
      alert(String(e))
    } finally {
      refreshDirectories([args[0]])
      finishFileOperation()
    }
  }
  const newFolder = async (tabId, directory, explicitPaths) => {
    const raw = explicitPaths !== undefined ? explicitPaths : orderedPaths(tabId)
    const sourceParent = raw.length ? parentPath(raw[0]) : null
    const dest = directory
      || (raw.length >= 2 && sourceParent && raw.every(p => parentPath(p) === sourceParent)
        ? sourceParent
        : workingDirectory(tabId))
    if (!dest) return
    const candidates = raw.filter(p => typeof p === 'string' && p && p !== dest && !dest.startsWith(`${p}/`))
    if (candidates.length < 2) {
      createItem(tabId, 'makeDirWithReceipt', [dest], true)
      return
    }
    const boundary = undoBoundary()
    beginFileOperation()
    const affected = new Set([dest, ...candidates.map(parentPath)])
    try {
      const receipt = await api.makeDirWithReceipt(dest)
      if (!receipt?.path) {
        invalidateUndo(boundary)
        return
      }
      affected.add(receipt.path)
      const dirItem = { dest: receipt.path, identity: receipt.identity }
      const moveResults = await api.moveItems(candidates, receipt.path)
      const items = moveResults || []
      const ok = items.filter(r => r.ok)
      const knownMoves = ok.filter(identified)
      for (const r of items) {
        for (const d of r.affectedDirectories || []) affected.add(d)
        if (r.dest) affected.add(parentPath(r.dest))
      }
      const movedSources = ok.filter(r => r.dest !== r.source).map(r => r.source)
      if (movedSources.length) releasePaths(movedSources)
      const allMoved = items.length === candidates.length
        && !items.some(r => !r.ok && !(r.cancelled && r.unchanged))
        && knownMoves.length === ok.length
      if (identified(dirItem) && allMoved) {
        const undoMoves = knownMoves.length ? restoreUndo(knownMoves) : null
        const undoDir = trashUndo([dirItem])
        pushUndo(async () => {
          if (undoMoves) await undoMoves()
          await undoDir()
        }, [...affected])
      } else {
        invalidateUndo(boundary)
        if (knownMoves.length) pushUndo(restoreUndo(knownMoves), [...affected])
      }
      reportErrors(items)
      setHistoryRequest(tabId, null)
      setSel(s => ({ ...s, [tabId]: new Set([receipt.path]) }))
      setRenaming({ tabId, path: receipt.path, value: basename(receipt.path), selectAll: true })
    } catch (e) {
      invalidateUndo(boundary)
      alert(String(e))
    } finally {
      refreshDirectories([...affected])
      finishFileOperation()
    }
  }
  const newFile = (tabId, kind, directory) => {
    const dest = directory || workingDirectory(tabId)
    if (dest) createItem(tabId, 'createFileWithReceipt', [dest, kind])
  }
  const newFromTemplate = (tabId, template, directory) => {
    const dest = directory || workingDirectory(tabId)
    if (dest && template?.path) createItem(tabId, 'copyTemplateWithReceipt', [dest, template.path])
  }

  const openSearchResult = (item) => {
    const tab = activeTabOf(focusIdx) || cfg?.panes[0]?.tabs[0]
    if (item.is_dir && tab) {
      nav(tab.id, item.path)
      setFocused(focusIdx)
    } else {
      api.openPath(item.path).catch((e) => alert(`无法打开: ${e}`))
    }
  }

  const startRename = (tabId, path, name) => setRenaming({ tabId, path, value: name })

  // 多选批量重命名：按当前列表排序取条目
  const openBatchRename = (tabId, paths) => {
    const inSel = new Set(paths)
    const items = (rowsCache.current[tabId] || []).filter((r) => inSel.has(r.path))
    if (items.length > 1) setBatchRename({ tabId, items })
  }

  const renameItems = async items => {
    const boundary = undoBoundary(), completed = [], errors = []
    beginFileOperation()
    try {
      for (const item of items) {
        if (item.newName === basename(item.path)) continue
        try {
          const receipt = await api.renameWithReceipt(item.path, item.newName)
          const moved = { source: item.path, dest: receipt?.path, identity: receipt?.identity }
          if (identified(moved)) completed.push(moved)
          else invalidateUndo(boundary)
        } catch (e) {
          invalidateUndo(boundary)
          errors.push(`${basename(item.path)} → ${item.newName}: ${e}`)
        }
      }
      if (completed.length) pushUndo(restoreUndo(completed), [...new Set(completed.flatMap(r => [parentPath(r.source), parentPath(r.dest)]))])
      return errors
    } finally {
      refreshDirectories(items.map(item => parentPath(item.path)))
      finishFileOperation()
    }
  }
  const commitRename = () => {
    if (!renaming) return
    const { tabId, path, value } = renaming
    setRenaming(null)
    if (!value || value.trim() === basename(path)) return
    renameItems([{ path, newName: value }]).then(errors => {
      if (errors.length) alert(errors.join('\n'))
      setHistoryRequest(tabId, null)
      setSel(s => ({ ...s, [tabId]: new Set() }))
    })
  }

  // ---------- 右键菜单 ----------
  const nativeMenuAction = async action => {
    try { await action() } catch (error) { alert(String(error)) }
  }
  const openWithItems = (paths, discovered, error) => {
    const applications = Array.isArray(discovered?.apps) ? discovered.apps : []
    const seen = new Set()
    const choices = applications.filter(app => {
      if (!app?.path || !app.name || seen.has(app.path)) return false
      seen.add(app.path)
      return true
    }).sort((a, b) => Number(b.path === discovered.defaultApp) - Number(a.path === discovered.defaultApp))
    return [
      paths.length > 1 ? { label: `应用于所选全部 ${paths.length} 个项目`, disabled: true } : null,
      ...choices.map(app => ({
        label: `${app.name}${app.path === discovered.defaultApp ? '（默认）' : ''}`,
        title: [app.name, app.version, app.path].filter(Boolean).join(' · '),
        iconPath: app.path,
        action: () => nativeMenuAction(() => api.openWith(paths, app.path)),
      })),
      !discovered ? { label: error ? `无法读取应用：${error}` : '正在读取应用…', disabled: true } : null,
      choices.length ? { sep: true } : null,
      { label: '其他…', iconSpace: choices.length > 0, action: () => nativeMenuAction(() => api.chooseApplicationAndOpen(paths)) },
    ].filter(Boolean)
  }
  const fileMenu = (tabId, entry, x, y) => {
    const paths = orderedPaths(tabId, sel[tabId]?.has(entry.path) && sel[tabId].size > 1 ? selArr(tabId) : [entry.path])
    const pi = paneIndexOf(tabId)
    const parentDir = parentPath(entry.path)
    const termDir = entry.is_dir ? entry.path : parentDir
    const rows = rowsCache.current[tabId] || []
    const entries = new Map(rows.map(row => [row.path, row]))
    entries.set(entry.path, entry)
    const filesOnly = paths.every(path => entries.has(path) && !entries.get(path).is_dir)
    const canExtract = filesOnly && paths.every(path => EXTRACTABLE_EXTENSIONS.has(basename(path).split('.').pop().toLowerCase()))
    const previewPath = !entry.is_dir ? entry.path : paths.find(path => entries.has(path) && !entries.get(path).is_dir)
    const previewDir = locateTab(tabId)?.path || parentDir
    const otherPanes = cfg.panes.slice(0, visibleCount)
      .map((pane, j) => ({ pane, j, tab: pane.tabs[pane.active] || pane.tabs[0] }))
      .filter(({ j, tab }) => j !== pi && tab)
    const paneOpenItems = entry.is_dir && paths.length === 1
      ? otherPanes.map(({ j, tab }) => ({
          label: `${paneName(cfg.layout, j)}窗格`,
          action: () => {
            nav(tab.id, entry.path)
            setFocused(j)
            triggerFlash(j)
          },
        }))
      : []
    const validPaneDest = (targetDir) =>
      !!targetDir && !paths.some(p => p === targetDir || targetDir.startsWith(`${p}/`))
    const paneMoveItems = otherPanes.flatMap(({ j, tab }) => {
      const targetDir = workingDirectory(tab.id) || tab.path
      if (!validPaneDest(targetDir) || paths.every(p => parentPath(p) === targetDir)) return []
      return [{
        label: `${paneName(cfg.layout, j)}窗格 (${labelOf(targetDir, home)})`,
        title: targetDir,
        action: () => {
          triggerFlash(j)
          moveInto(targetDir, paths, tab.id)
        },
      }]
    })
    const paneCopyItems = otherPanes.flatMap(({ j, tab }) => {
      const targetDir = workingDirectory(tab.id) || tab.path
      if (!validPaneDest(targetDir)) return []
      return [{
        label: `${paneName(cfg.layout, j)}窗格 (${labelOf(targetDir, home)})`,
        title: targetDir,
        action: () => {
          triggerFlash(j)
          transferInto(targetDir, paths, 'copy', undefined, tab.id)
        },
      }]
    })
    const buildItems = (discovered, list, appsError) => [
      { label: '打开', shortcut: shortcutLabel(cfg.shortcuts, 'file-open'), action: () => paths.length === 1 ? openEntry(tabId, entry)
        : nativeMenuAction(() => Promise.all(paths.map(path => api.openPath(path)))) },
      filesOnly ? { label: '打开方式', children: openWithItems(paths, discovered, appsError) } : null,
      paneOpenItems.length ? { label: '在其他窗格打开', children: paneOpenItems } : null,
      canExtract ? { label: '解压缩', action: () => extraction.start(paths, { tabId }) } : null,
      previewPath ? { label: '快速查看', shortcut: shortcutLabel(cfg.shortcuts, 'quick-look'), action: () => previewNavigation.current.open(tabId, previewDir, previewPath, paths) } : null,
      { label: '显示简介', shortcut: '⌘I', action: () => nativeMenuAction(() => api.showGetInfo(paths)) },
      { sep: true },
      { label: '拷贝', shortcut: '⌘C', action: () => doCopyCut(tabId, 'copy', paths) },
      { label: '剪切', shortcut: '⌘X', action: () => doCopyCut(tabId, 'move', paths) },
      { label: '粘贴项目', shortcut: '⌘V', action: () => doPaste(tabId, parentDir) },
      paneMoveItems.length ? { label: '移动到其他窗格', children: paneMoveItems } : null,
      paneCopyItems.length ? { label: '复制到其他窗格', children: paneCopyItems } : null,
      { sep: true },
      { label: paths.length > 1 ? `重新命名 ${paths.length} 个项目…` : '重新命名',
        shortcut: normalizeEnterAction(cfg?.enterAction) === 'open' ? shortcutLabel(cfg.shortcuts, 'file-rename') : '↩ / ' + shortcutLabel(cfg.shortcuts, 'file-rename'),
        action: () => paths.length > 1 ? openBatchRename(tabId, paths) : startRename(tabId, entry.path, entry.name) },
      { label: '拷贝副本', shortcut: shortcutLabel(cfg.shortcuts, 'file-duplicate'), action: () => doDuplicate(tabId, paths) },
      ...zipMenuItems(paths, parentDir, entry, tabId),
      { label: '移到废纸篓', danger: true, shortcut: shortcutLabel(cfg.shortcuts, 'file-trash'), action: () => doTrash(tabId, paths) },
      { sep: true },
      { label: paths.length > 1 ? `用所选项目新建文件夹 (${paths.length})` : '新建文件夹', shortcut: shortcutLabel(cfg.shortcuts, 'file-new-folder'), action: () => newFolder(tabId, parentDir, paths) },
      { label: '新建', children: newFileItems(tabId, list, parentDir) },
      ...folderDisplayItems(parentDir),
      { sep: true },
      fileLabelMenuItem(paths, null, color => nativeMenuAction(() => applyFileLabel(paths, color))),
      { sep: true },
      { label: entry.is_dir ? '添加到书签' : '将所在文件夹添加到书签', action: () => addFavorite(entry.is_dir ? entry.path : parentDir) },
      { label: '在终端打开', action: () => nativeMenuAction(() => api.openTerminal(termDir)) },
      { label: '复制名称', shortcut: shortcutLabel(cfg.shortcuts, 'edit-copy-names'), action: () => copyPlainNames(tabId, paths) },
      { label: '拷贝路径', shortcut: shortcutLabel(cfg.shortcuts, 'edit-copy-paths'), action: () => copyPlainPaths(tabId, paths) },
      { label: '在访达中显示', action: () => nativeMenuAction(() => Promise.all(paths.map(path => api.reveal(path)))) },
    ].filter(Boolean)
    const request = Symbol('file-menu')
    const update = patch => setMenu(current => {
      if (current?.request !== request) return current
      const next = { ...current, ...patch }
      return { ...next, items: buildItems(next.apps, next.fileTemplates, next.appsError) }
    })
    setMenu({ kind: 'file', request, tabId, labelPaths: paths, x, y, apps: null, fileTemplates: templates, items: buildItems(null, templates) })
    if (filesOnly) Promise.resolve().then(() => api.listOpenWith(entry.path))
      .then(apps => update({ apps })).catch(error => update({ appsError: String(error) }))
    Promise.resolve().then(() => api.listTemplates()).then(list => {
      if (!Array.isArray(list)) return
      setTemplates(list)
      update({ fileTemplates: list })
    }).catch(() => {})
  }

  // 排序和列按文件夹记住：改当前目录只写它的覆盖，其他目录仍用默认或自己的覆盖。
  const commitFolderView = (path, patch) => {
    const lex = canonicalPathKey(path)
    if (!lex) return
    const key = keyCache.current.get(lex) || lex
    setCfg((c) => {
      const store = withFolderPatch(c.viewSettings, key, patch)
      if (store === c.viewSettings) return c
      return { ...c, viewSettings: store }
    })
  }
  const clearFolderView = (path) => {
    const lex = canonicalPathKey(path)
    if (!lex) return
    setCfg((c) => {
      let store = clearFolderOverride(c.viewSettings, lex)
      const canon = keyCache.current.get(lex)
      if (canon && canon !== lex) store = clearFolderOverride(store, canon)
      if (store === c.viewSettings) return c
      return { ...c, viewSettings: store }
    })
  }
  const applyViewToAll = (path) => {
    const key = keyFor(path)
    if (!key) return
    setCfg((c) => {
      const store = applyToAllFolders(c.viewSettings, viewForPath(c.viewSettings, key))
      if (store === c.viewSettings) return c
      return { ...c, viewSettings: store }
    })
  }
  const setFolderViewMode = (path, mode) => {
    if (path) {
      const key = keyFor(path)
      if (viewForPath(cfg.viewSettings, key).mode !== mode) {
        const affected = cfg.panes.flatMap(pane => pane.tabs).filter(item => keyFor(item.path) === key)
        for (const item of affected) delete columnDirectories.current[item.id]
        setSel(previous => {
          let changed = false
          const next = { ...previous }
          for (const item of affected) {
            const old = previous[item.id]
            if (!old) continue
            const visible = new Set([...old].filter(path => parentPath(path) === item.path))
            if (visible.size !== old.size) { next[item.id] = visible; changed = true }
          }
          return changed ? next : previous
        })
      }
      commitFolderView(path, { mode })
    }
  }
  const setViewMode = mode => setFolderViewMode(activeTabOf(focusIdx)?.path, mode)
  const folderOverridden = (path) => {
    const lex = canonicalPathKey(path)
    if (!lex || !cfg?.viewSettings) return false
    if (hasFolderOverride(cfg.viewSettings, lex)) return true
    const canon = keyCache.current.get(lex)
    return !!(canon && canon !== lex && hasFolderOverride(cfg.viewSettings, canon))
  }
  const folderViewMenu = (path) => [
    {
      label: '此文件夹使用默认视图',
      disabled: !path || !folderOverridden(path),
      action: () => path && clearFolderView(path),
    },
    {
      label: '应用到所有文件夹',
      disabled: !path,
      action: () => path && applyViewToAll(path),
    },
  ]
  const columnItems = path => {
    const current = viewForPath(cfg.viewSettings, keyFor(path))
    const vis = current.columns.visible
    return [
      ...COL_LABELS.map(([key, label]) => ({ label, checked: !!vis[key], action: () => path && commitFolderView(path, {
        columns: { widths: current.columns.widths, visible: { ...vis, [key]: !vis[key] } },
      }) })),
      { sep: true },
      ...folderViewMenu(path),
    ]
  }
  const folderDisplayItems = path => {
    const current = viewForPath(cfg.viewSettings, keyFor(path))
    return [
      { label: '显示方式', children: [['list', '列表'], ['icons', '图标'], ['columns', '分栏']].map(([mode, label]) => ({
        label, checked: current.mode === mode, action: () => setFolderViewMode(path, mode),
      })) },
      { label: '排序方式', children: [
        ...[['name', '名称'], ...COL_LABELS].map(([key, label]) => ({ label, checked: current.sort.key === key,
          action: () => commitFolderView(path, { sort: { key, dir: current.sort.dir } }) })),
        { sep: true },
        ...[['asc', '升序'], ['desc', '降序']].map(([dir, label]) => ({ label, checked: current.sort.dir === dir,
          action: () => commitFolderView(path, { sort: { key: current.sort.key, dir } }) })),
      ] },
      { label: '显示列', children: columnItems(path) },
    ]
  }
  const colMenu = (i, x, y) => {
    const pane = cfg.panes[i]
    setMenu({ x, y, items: columnItems(pane?.tabs[pane.active]?.path) })
  }

  const newFileItems = (tabId, list, directory) => {
    const items = [
      { label: '文本文件', action: () => newFile(tabId, 'text', directory) },
      { label: 'Markdown', action: () => newFile(tabId, 'markdown', directory) },
    ]
    if (list?.length) {
      items.push({ sep: true })
      for (const t of list) items.push({ label: t.name, action: () => newFromTemplate(tabId, t, directory) })
    }
    return items
  }

  const blankItems = (tabId, list, directory) => {
    const path = directory || workingDirectory(tabId)
    return [
      { label: '新建文件夹', shortcut: shortcutLabel(cfg.shortcuts, 'file-new-folder'), action: () => newFolder(tabId, path, []) },
      { label: '新建', children: newFileItems(tabId, list, path) },
      {
        label: '将当前文件夹添加到书签',
        action: () => addFavorite(path),
      },
      { label: '粘贴项目', shortcut: '⌘V', action: () => doPaste(tabId, path) },
      { sep: true },
      {
        label: cfg.showHidden ? '隐藏隐藏文件' : '显示隐藏文件',
        shortcut: shortcutLabel(cfg.shortcuts, 'view-show-hidden'),
        action: () => setCfg((c) => ({ ...c, showHidden: !c.showHidden })),
      },
      { label: '刷新', shortcut: shortcutLabel(cfg.shortcuts, 'view-refresh'), action: () => refreshTab(tabId) },
      { sep: true },
      ...folderDisplayItems(path),
      ...folderViewMenu(path),
      { label: '在访达中显示', action: () => api.reveal(path || '/').catch(() => {}) },
    ]
  }

  const blankMenu = (tabId, x, y, directory) => {
    const request = Symbol('blank-menu')
    setMenu({ kind: 'blank', request, tabId, directory, x, y, items: blankItems(tabId, templates, directory) })
    api
      .listTemplates()
      .then((list) => {
        if (!Array.isArray(list)) return
        setTemplates(list)
        setMenu((m) => {
          if (m?.request !== request) return m
          return { ...m, items: blankItems(tabId, list, directory) }
        })
      })
      .catch(() => {})
  }

  const tabMenu = (tabId, x, y) =>
    setMenu({
      x,
      y,
      items: [
        { label: '新建标签', shortcut: shortcutLabel(cfg.shortcuts, 'file-new-tab'), action: () => newTab(paneIndexOf(tabId)) },
        { label: '关闭标签', shortcut: shortcutLabel(cfg.shortcuts, 'file-close-tab'), action: () => closeTabOf(tabId) },
        { label: '关闭其他标签', action: () => closeOtherTabs(tabId) },
        { sep: true },
        {
          label: cfg.tabStyle === 'top' ? '切换为侧边堆叠样式' : '切换为顶部标签栏',
          action: () => setCfg((c) => ({ ...c, tabStyle: c.tabStyle === 'top' ? 'stacked' : 'top' })),
        },
      ],
    })

  const sidebarMenu = (x, y, label, path, removable) =>
    setMenu({
      x,
      y,
      items: [
        ...cfg.panes.slice(0, visibleCount).map((p, i) => ({
          label: `在${paneName(cfg.layout, i)}窗格打开`,
          action: () => {
            const t = p.tabs[p.active] || p.tabs[0]
            if (!t) return
            setFocused(i)
            nav(t.id, path)
            triggerFlash(i)
          },
        })),
        { sep: true },
        removable && {
          label: '移除收藏',
          danger: true,
          action: () => setCfg((c) => ({ ...c, favorites: c.favorites.filter((f) => f.path !== path) })),
        },
        { label: '在访达中显示', action: () => api.reveal(path).catch(() => {}) },
      ].filter(Boolean),
    })

  const pinFavorite = (e) => {
    try {
      const { paths } = JSON.parse(e.dataTransfer.getData(MIME))
      const p = paths?.[0]
      if (!p) return
      setCfg((c) => {
        if (c.favorites.some((f) => f.path === p)) return c
        return { ...c, favorites: [...c.favorites, { name: basename(p), path: p }] }
      })
    } catch {}
  }

  // ---------- 全局快捷键 ----------
  const keyRef = useRef(null)
  const menuCommandRef = useRef(null)
  const textEditing = useRef(null)
  useEffect(() => {
    const update = () => setMenuFocusRevision(revision => revision + 1)
    window.addEventListener('focusin', update)
    window.addEventListener('focusout', update)
    return () => { window.removeEventListener('focusin', update); window.removeEventListener('focusout', update) }
  }, [])
  useEffect(() => {
    if (!hasTauri) return
    const registrations = [
      listen('bento-edit-undo', () => menuCommandRef.current?.('edit-undo')),
      listen('bento-menu-command', event => menuCommandRef.current?.(event.payload)),
    ]
    return () => { registrations.forEach(registration => registration.then(unlisten => unlisten()).catch(() => {})) }
  }, [])
  menuCommandRef.current = id => {
    if (!cfg || typeof id !== 'string') return
    const blocked = searchOpen || settingsOpen || batchRename || menu || zipDlg || layoutPickerOpen || renaming || !!document.activeElement?.closest?.('[data-extraction-feedback]')
    const editing = isTextEditingElement(document.activeElement)
    const tab = activeTabOf(focusIdx)
    if (id === 'app-settings') {
      setMenu(null); setLayoutPickerOpen(false); setSettingsOpen(true)
      return
    }
    if (!tab) return
    const tid = tab.id
    if (id.startsWith('edit-')) {
      const kind = id.slice(5)
      if (editing) {
        const key = { undo: 'z', copy: 'c', cut: 'x', paste: 'v', 'select-all': 'a' }[kind]
        if (key) textEditing.current?.handleKeyDown({ metaKey: true, key, preventDefault() {} })
        return
      }
      if (blocked) return
      if (kind === 'undo') undoLast()
      else if (kind === 'copy') doCopyCut(tid, 'copy')
      else if (kind === 'copy-names') return copyPlainNames(tid)
      else if (kind === 'cut') doCopyCut(tid, 'move')
      else if (kind === 'paste') doPaste(tid)
      else if (kind === 'select-all') onSelect(tid, new Set((rowsCache.current[tid] || []).map(row => row.path)))
      return
    }
    if (blocked) return
    if (editing && (id.startsWith('file-') || id.startsWith('view-'))) return
    switch (id) {
      case 'file-new-tab': newTab(focusIdx); break
      case 'file-close-tab': closeTabOf(tid); break
      case 'file-new-folder': newFolder(tid); break
      case 'file-rename': {
        const paths = selArr(tid)
        if (paths.length > 1) openBatchRename(tid, paths)
        else if (paths.length === 1) startRename(tid, paths[0], basename(paths[0]))
        break
      }
      case 'file-duplicate': doDuplicate(tid); break
      case 'file-trash': doTrash(tid); break
      case 'view-icons': setViewMode('icons'); break
      case 'view-list': setViewMode('list'); break
      case 'view-columns': setViewMode('columns'); break
      case 'view-refresh': refreshTab(tid); break
      case 'view-show-hidden': setCfg(c => ({ ...c, showHidden: !c.showHidden })); break
      case 'view-layout-one': setLayout('1'); break
      case 'view-layout-two': setLayout('2c'); break
      case 'view-layout-four': setLayout('4'); break
      case 'go-back': navBack(tid); break
      case 'go-forward': navForward(tid); break
      case 'go-parent': navParent(tid); break
      case 'go-home': nav(tid, home); break
      case 'go-downloads': nav(tid, `${home}/Downloads`); break
      case 'go-address': setPathEditTick(t => t + 1); break
      case 'help-project': api.openPath('https://github.com/banduoba/bento').catch(error => alert(String(error))); break
      case 'help-downloads': api.openPath('https://github.com/banduoba/bento/releases').catch(error => alert(String(error))); break
      default: break
    }
  }
  useEffect(() => {
    if (!hasTauri || !cfg) return
    const tab = activeTabOf(focusIdx)
    if (!tab) return
    invoke('sync_menu_state', {
      mode: viewForPath(cfg.viewSettings, keyFor(tab.path)).mode,
      showHidden: !!cfg.showHidden,
      hasSelection: !!sel[tab.id]?.size,
      viewShortcuts: settingsOpen ? { 'view-icons': null, 'view-list': null, 'view-columns': null } : viewAccelerators(cfg.shortcuts),
      canBack: tab.hi > 0,
      canForward: tab.hi < (tab.history?.length || 0) - 1,
      canUndo: isTextEditingElement(document.activeElement) || (undoStackRef.current.length > 0 && !fileOperationsPending.current && !undoStackRef.current.some(item => item.busy)),
    }).catch(() => {})
  }, [cfg, focusIdx, sel, keyEpoch, undoRevision, menuFocusRevision, settingsOpen])
  keyRef.current = (e) => {
    if (e.isComposing || e.keyCode === 229 || ['Dead', 'Process'].includes(e.key)) return
    // ⌘,：输入框聚焦时也可打开设置
    if (e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && e.key === ',') {
      e.preventDefault()
      setSearchOpen(false)
      setMenu(null)
      setLayoutPickerOpen(false)
      setSettingsOpen(true)
      return
    }
    // Text Undo/Redo belongs to WebKit, including document history across editors.
    if (e.metaKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === 'z') {
      if (isTextEditingElement(document.activeElement)) textEditing.current?.handleKeyDown(e)
      else if (!e.shiftKey) { e.preventDefault(); undoLast() }
      return
    }
    const action = resolveShortcut(e, cfg?.shortcuts)
    const blocked = searchOpen || settingsOpen || batchRename || menu || zipDlg || layoutPickerOpen || renaming || !!document.activeElement?.closest?.('[data-extraction-feedback]')
    const editing = isTextEditingElement(document.activeElement)
    if (action) {
      if (blocked || (editing && !['search-open', 'go-address', 'edit-copy-paths', 'view-refresh'].includes(action))) return
      const tab = activeTabOf(focusIdx)
      if (!tab) return
      e.preventDefault()
      if (e.repeat) return
      const tid = tab.id, paths = selArr(tid), rows = rowsCache.current[tid] || []
      switch (action) {
        case 'search-open': setSearchOpen(true); break
        case 'filter-focus': document.querySelector(`.panes .pane:nth-child(${focusIdx + 1}) .filterbox input`)?.focus(); break
        case 'go-address': setPathEditTick(t => t + 1); break
        case 'edit-copy-paths': copyPlainPaths(tid, orderedPaths(tid)); break
        case 'view-refresh': refreshTab(tid); break
        case 'view-sidebar': setCfg(c => ({ ...c, showSidebar: !c.showSidebar })); break
        case 'window-pin': setCfg(c => ({ ...c, alwaysOnTop: !c.alwaysOnTop })); break
        case 'file-open': {
          const entry = rows.find(row => row.path === paths[0])
          if (entry && !entry.isPseudo) openEntry(tid, entry)
          break
        }
        case 'quick-look': {
          const first = rows.find(row => row.path === paths[0])
          const primary = first && !first.is_dir && !first.isPseudo ? first.path
            : rows.find(row => paths.includes(row.path) && !row.is_dir && !row.isPseudo)?.path
          if (primary) previewNavigation.current.open(tid, tab.path, primary, paths)
          break
        }
        default: menuCommandRef.current(action); break
      }
      return
    }
    // A replaced or disabled default must not fall through to legacy navigation.
    if (resolveShortcut(e, {})) { if (!editing && !blocked) e.preventDefault(); return }
    if (isTextEditingElement(document.activeElement)) {
      textEditing.current?.handleKeyDown(e)
      return
    }
    const meta = e.metaKey
    const tab = activeTabOf(focusIdx)
    if (!tab) return
    const tid = tab.id
    const paths = selArr(tid)
    const paneRows = rowsCache.current[tid] || []
    const firstEntry = () => paneRows.find((x) => x.path === paths[0])

    const listBlocked = searchOpen || settingsOpen || batchRename || menu || zipDlg || layoutPickerOpen
    if (meta && !e.altKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'i' && !listBlocked && !renaming && paths.length) {
      e.preventDefault()
      nativeMenuAction(() => api.showGetInfo(orderedPaths(tid, paths)))
      return
    }
    // 重命名输入框还没挂上时也不要把 Tab/F5/F6 当成窗格命令。
    const paneAction = listBlocked || renaming ? null : resolvePaneKey(e)
    if (paneAction === 'focusNext' || paneAction === 'focusPrev') {
      // 单窗格：不拦截 Tab，地址栏以外的焦点移动保持原样。
      if (visibleCount < 2) return
      e.preventDefault()
      const current = focusTrail.current.now
      const next = paneIndexAfterKey(paneAction, current, visibleCount)
      if (next < 0 || next === current) return
      focusTrail.current = { now: next, other: current }
      setFocused(next)
      triggerFlash(next)
      // 把 DOM 焦点跟到新窗格的列表上，避免高亮在这边、键盘焦点还留在那边。
      requestAnimationFrame(() => {
        document.querySelectorAll('.panes > .pane')[next]?.querySelector('.rows')?.focus({ preventScroll: true })
      })
      return
    }
    if (paneAction === 'copyToOther' || paneAction === 'moveToOther') {
      e.preventDefault()
      if (e.repeat || visibleCount < 2) return
      const destIdx = otherPaneIndex(focusIdx, visibleCount, focusTrail.current.other)
      const destTab = destIdx >= 0 ? activeTabOf(destIdx) : null
      const dest = destTab ? workingDirectory(destTab.id) : null
      const moving = orderedPaths(tid)
      if (!dest || !moving.length) return
      triggerFlash(destIdx)
      if (paneAction === 'moveToOther') moveInto(dest, moving, destTab.id)
      else transferInto(dest, moving, 'copy', undefined, activeTabOf(destIdx)?.id)
      return
    }
    const listAction = listBlocked ? null : resolveListKey(e, cfg?.enterAction)
    if (listAction) {
      e.preventDefault()
      if (listAction === 'open') {
        const entry = firstEntry()
        if (entry && !entry.isPseudo) openEntry(tid, entry)
        return
      }
      if (listAction === 'enterDir') {
        const entry = firstEntry()
        if (entry?.is_dir && !entry.isPseudo) openEntry(tid, entry)
        return
      }
      if (listAction === 'parent') {
        navParent(tid)
        return
      }
      if (listAction === 'rename') {
        if (paths.length > 1) openBatchRename(tid, paths)
        else if (paths.length === 1 && paneRows.some((r) => r.path === paths[0])) {
          startRename(tid, paths[0], basename(paths[0]))
        }
        return
      }
      const rows = paneRows.filter((r) => !r.isPseudo)
      if (!rows.length) return
      const scroller = document.querySelectorAll('.panes > .pane')[focusIdx]?.querySelector('.rows')
      const nextIdx = listIndexAfterKey(
        listAction,
        rows.findIndex((r) => r.path === paths[0]),
        rows.length,
        pageStride(scroller?.clientHeight),
      )
      if (nextIdx < 0) return
      const path = rows[nextIdx].path
      onSelect(tid, new Set([path]))
      requestAnimationFrame(() => {
        const pane = document.querySelectorAll('.panes > .pane')[focusIdx]
        const row = pane?.querySelector('.row.selected')
        if (row) row.scrollIntoView({ block: 'nearest' })
        else if (scroller) setRevealReq({ tabId: tid, path, nonce: Date.now(), scrollTop: scroller.scrollTop })
      })
      return
    }

    if (meta && !e.altKey && !e.shiftKey && e.key === 'c') { e.preventDefault(); doCopyCut(tid, 'copy'); return }
    if (meta && !e.shiftKey && e.key === 'x') { e.preventDefault(); doCopyCut(tid, 'move'); return }
    if (meta && !e.shiftKey && e.key === 'v') { e.preventDefault(); doPaste(tid); return }
    if (meta && !e.shiftKey && e.key === 'a') {
      e.preventDefault()
      onSelect(tid, new Set(paneRows.map((r) => r.path)))
      return
    }
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault()
      const pane = cfg.panes[focusIdx]
      const n = pane.tabs.length
      switchTab(focusIdx, (pane.active + (e.shiftKey ? n - 1 : 1)) % n)
      return
    }
    if (e.key === 'Backspace') { e.preventDefault(); navParent(tid); return }
    if (e.key === 'Escape') {
      clearCut()
      onSelect(tid, new Set())
      return
    }
  }

  useEffect(() => {
    const editor = createTextEditing({ doc: document, readText, writeText, writeFallback: text => navigator.clipboard.writeText(text) })
    textEditing.current = editor
    const h = e => keyRef.current?.(e)
    window.addEventListener('keydown', h)
    return () => { window.removeEventListener('keydown', h); editor.dispose(); textEditing.current = null }
  }, [])

  const cutSet = useMemo(() => new Set(clip?.mode === 'cut' ? clip.paths : []), [clip])

  if (!cfg) return <div className="boot">{recoveryNotice || 'Bento 启动中…'}</div>

  const focusedTab = activeTabOf(focusIdx)

  return (
    <div className="app">
      {recoveryNotice && <div role="alert">{recoveryNotice} <button onClick={() => setRecoveryNotice(null)}>知道了</button></div>}
      {saveError && <div role="alert">保存失败：{saveError} <button onClick={() => flushPersistence().catch(error => setSaveError(String(error)))}>重试保存</button></div>}
      <div className="titlebar" onMouseDown={titlebarMouseDown}>
        <button
          type="button"
          className={`iconbtn tb-sidebar-btn${cfg.showSidebar ? ' on' : ''}`}
          aria-label={cfg.showSidebar ? '隐藏侧边栏' : '显示侧边栏'}
          aria-pressed={!!cfg.showSidebar}
          title={`${cfg.showSidebar ? '隐藏侧边栏' : '显示侧边栏'} (${shortcutLabel(cfg.shortcuts, 'view-sidebar')})`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setCfg((c) => ({ ...c, showSidebar: !c.showSidebar }))}
        >
          <IconSidebar size={18} open={!!cfg.showSidebar} />
        </button>
        <TitlebarNavigation tab={focusedTab} shortcuts={cfg.shortcuts} onBack={navBack} onForward={navForward} />
        <div className="tb-title" title={focusedTab?.path}>{windowTitle}</div>
        <div className="tb-right">
          <div className="layout-pick-wrap">
            <button
              type="button"
              className={`layout-btn${layoutPickerOpen ? ' on' : ''}`}
              title="窗口布局"
              aria-label="窗口布局"
              aria-expanded={layoutPickerOpen}
              onClick={() => setLayoutPickerOpen((o) => !o)}
            >
              <MiniGrid preset={layoutPreset} />
              <IconChevronDown size={11} />
            </button>
            {layoutPickerOpen && (
              <>
                <div className="popover-backdrop" onMouseDown={() => setLayoutPickerOpen(false)} />
                <div className="layout-popover">
                  {LAYOUT_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      className={`lp-item${cfg.layout === p.id ? ' on' : ''}`}
                      title={`${p.panes} 窗格`}
                      onClick={() => setLayout(p.id)}
                    >
                      <MiniGrid preset={p} />
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <span className="tb-sep" aria-hidden="true" />
          <button
            className={`iconbtn${cfg.alwaysOnTop ? ' on' : ''}`}
            title={`${cfg.alwaysOnTop ? '取消窗口置顶' : '窗口置顶'} (${shortcutLabel(cfg.shortcuts, 'window-pin')})`}
            aria-pressed={!!cfg.alwaysOnTop}
            onClick={() => setCfg((c) => ({ ...c, alwaysOnTop: !c.alwaysOnTop }))}
          >
            <IconPin size={18} filled={!!cfg.alwaysOnTop} />
          </button>
          <button
            className="iconbtn"
            title={`聚焦搜索 (${shortcutLabel(cfg.shortcuts, 'search-open')})`}
            onClick={() => setSearchOpen(true)}
          >
            <IconSearch size={18} />
          </button>
          <button
            className="iconbtn"
            title={`${cfg.showHidden ? '隐藏隐藏文件' : '显示隐藏文件'} (${shortcutLabel(cfg.shortcuts, 'view-show-hidden')})`}
            onClick={() => setCfg((c) => ({ ...c, showHidden: !c.showHidden }))}
          >
            {cfg.showHidden ? <IconEye size={18} /> : <IconEyeOff size={18} />}
          </button>
          <button
            className="iconbtn"
            title="设置"
            onClick={() => setSettingsOpen(true)}
          >
            <IconSettings size={18} />
          </button>
        </div>
      </div>

      <div className="main">
        {cfg.showSidebar && (
          <SidebarLayout width={cfg.sidebarWidth} onWidthCommit={sidebarWidth => setCfg(c => ({ ...c, sidebarWidth }))}>
            <Sidebar
              home={home}
              favorites={cfg.favorites}
              focusedPath={focusedTab?.path}
              paneTabs={cfg.panes[focusIdx]?.tabs || []}
              activeTabId={focusedTab?.id}
              onActivateTab={(tabId) => setCfg((c) => {
                const pane = c.panes[focusIdx]
                const active = pane?.tabs.findIndex(tab => tab.id === tabId)
                if (active == null || active < 0 || active === pane.active) return c
                return { ...c, panes: c.panes.map((p, i) => i === focusIdx ? { ...p, active } : p) }
              })}
              tick={tick}
              showHidden={cfg.showHidden}
              autoRefresh={cfg.autoRefresh !== false}
              workspaces={cfg.workspaces}
              activeWorkspace={cfg.activeWorkspace}
              wsRenaming={wsRenaming}
              onSwitchWorkspace={switchWorkspace}
              onCreateWorkspace={createWorkspace}
              onWorkspaceMenu={workspaceMenu}
              onWsRenameChange={(v) => setWsRenaming((r) => (r ? { ...r, value: v } : r))}
              onWsRenameCommit={() => {
                if (wsRenaming) renameWorkspace(wsRenaming.id, wsRenaming.value)
                setWsRenaming(null)
              }}
              onWsRenameCancel={() => setWsRenaming(null)}
              onOpen={(path) => {
                // 聚焦窗格的当前标签；异常时回退到第一个窗格第一个标签
                const t = activeTabOf(focusIdx) || cfg.panes[0]?.tabs[0]
                if (!t) return
                trace(
                  `sb-open focusIdx=${focusIdx} tab=${t.id} -> ${path} | actives=[${cfg.panes
                    .map((p) => p.tabs[p.active]?.path || '?')
                    .join(' | ')}]`
                )
                setFocused(focusIdx)
                nav(t.id, path)
                triggerFlash(focusIdx)
              }}
              onMenu={sidebarMenu}
              onDropPin={pinFavorite}
            />
          </SidebarLayout>
        )}
        <div
          className="panes"
          style={{
            gridTemplateColumns: layoutPreset.cols,
            gridTemplateRows: layoutPreset.rows,
            gridTemplateAreas: layoutPreset.areas,
          }}
        >
          {cfg.panes.slice(0, visibleCount).map((p, i) => (
            <Pane
              key={i}
              index={i}
              area={AREA_LETTERS[i]}
              pane={p}
              viewMode={viewForPath(cfg.viewSettings, keyFor(p.tabs[p.active]?.path)).mode}
              home={home}
              cfg={cfg}
              tabStyle={cfg.tabStyle === 'top' ? 'top' : 'stacked'}
              onTabStyleChange={(tabStyle) => setCfg((c) => ({ ...c, tabStyle }))}
              focused={i === focusIdx}
              selection={sel[p.tabs[p.active]?.id] || EMPTY_SELECTION}
              filter={filters[p.tabs[p.active]?.id] || ''}
              renaming={renaming}
              springOpen={springOpen?.tabId === p.tabs[p.active]?.id ? springOpen : null}
              springHover={springHover?.tabId === p.tabs[p.active]?.id ? springHover : null}
              tick={rootRefreshKey(tick, directoryVersions, directoryKeyFor(p.tabs[p.active]?.path), manualRefreshTicks[p.tabs[p.active]?.id] || 0)}
              directoryVersions={directoryVersions}
              directoryKeyFor={directoryKeyFor}
              onColWidths={(w) => {
                const path = p.tabs[p.active]?.path
                if (!path) return
                const current = viewForPath(cfg.viewSettings, keyFor(path))
                commitFolderView(path, { columns: { widths: normalizeCols(w), visible: current.columns.visible } })
              }}
              onColMenu={(x, y) => colMenu(i, x, y)}
              cutSet={cutSet}
              editPathSignal={i === focusIdx ? pathEditTick : 0}
              flash={i === flashPane}
              reveal={historyRequests[p.tabs[p.active]?.id] || (revealReq?.tabId === p.tabs[p.active]?.id ? revealReq : null)}
              onHistoryReady={historyReady}
              onRevealDone={() => {
                const tabId = p.tabs[p.active]?.id
                const history = historyRequests[tabId]
                if (history) {
                  if (historyRequestsRef.current[tabId]?.nonce === history.nonce) setHistoryRequest(tabId, null)
                  return
                }
                if (revealReqRef.current?.nonce !== revealReq?.nonce) return
                // 虚拟行先由 Pane 挂载，再从原滚动位置按 nearest 对齐。
                if (revealReq?.scrollTop != null) {
                  const scrollTop = revealReq.scrollTop
                  requestAnimationFrame(() => {
                    const scroller = document.querySelectorAll('.panes > .pane')[i]?.querySelector('.rows')
                    const row = scroller?.querySelector('.row.selected')
                    if (row) {
                      scroller.scrollTop = scrollTop
                      row.scrollIntoView({ block: 'nearest' })
                    }
                  })
                }
                setRevealReq(current => current?.nonce === revealReq?.nonce ? null : current)
              }}
              onFocus={setFocused}
              onNav={nav}
              onBack={navBack}
              onForward={navForward}
              onParent={navParent}
              columnNavigate={columnNavigate[p.tabs[p.active]?.id] || null}
              onOpen={openEntry}
              onSelect={onSelect}
              onMenu={fileMenu}
              onBlankMenu={blankMenu}
              onTabMenu={tabMenu}
              onNewTab={newTab}
              onCloseTab={closeTabOf}
              onSwitchTab={switchTab}
              onDropTransfer={(dest, paths, mode, onSuccess) => transferInto(dest, paths, mode, onSuccess, p.tabs[p.active]?.id)}
              onFilter={(tid, v) => {
                setHistoryRequest(tid, null)
                setRevealReq(request => request?.tabId === tid && request.selectionPaths ? null : request)
                setFilters((f) => ({ ...f, [tid]: v }))
              }}
              onSort={(tid, key, dir) => {
                const path = locateTab(tid)?.path
                if (path) commitFolderView(path, { sort: { key, dir } })
              }}
              onStats={(tid, st) =>
                setStats((s) => {
                  const prev = s[tid]
                  if (
                    prev &&
                    prev.count === st.count &&
                    prev.total === st.total &&
                    prev.listing === st.listing &&
                    prev.listingLive === st.listingLive &&
                    prev.incomplete === st.incomplete &&
                    prev.selCount === st.selCount &&
                    prev.selSize === st.selSize
                  ) {
                    return s
                  }
                  return { ...s, [tid]: st }
                })
              }
              onRowsCache={(tid, rows) => {
                rowsCache.current[tid] = rows
              }}
              onActiveDirectory={(tid, root, directory) => {
                const current = cfgRef.current
                const tab = current?.panes.flatMap(pane => pane.tabs).find(tab => tab.id === tid)
                const before = workingDirectory(tid)
                if (!directory) {
                  if (columnDirectories.current[tid]?.root === root) delete columnDirectories.current[tid]
                } else if (tab?.path === root && viewForPath(current.viewSettings, keyFor(root)).mode === 'columns') {
                  columnDirectories.current[tid] = { root, directory }
                }
                if (workingDirectory(tid) !== before) locationChanged(tid)
              }}
              onRenameChange={(v) => setRenaming((r) => (r ? { ...r, value: v } : r))}
              onRenameCommit={commitRename}
              onRenameCancel={() => setRenaming(null)}
            />
          ))}
        </div>
      </div>

      <StatusBar
        path={focusedTab?.path || '/'}
        stats={stats[focusedTab?.id]}
        onNavigate={(targetPath) => focusedTab && nav(focusedTab.id, targetPath)}
      />
      <ExtractionFeedback {...extraction} onCancel={extraction.cancel} onDismiss={extraction.dismiss}
        onSystemExtract={paths => nativeMenuAction(() => api.extractArchive(paths))}
        onLocate={path => {
          const tab = activeTabOf(focusIdx)
          if (!tab) return
          nav(tab.id, parentPath(path))
          setRevealReq({ tabId: tab.id, path, nonce: Date.now() })
        }} />
      {menu && <ContextMenu menu={renderedMenu} onClose={() => setMenu(null)} />}
      {hoverTip && (
        <div className="drag-tip" style={{ left: hoverTip.x, top: hoverTip.y }}>
          {hoverTip.text}
        </div>
      )}
      <SearchOverlay
        open={searchOpen}
        root={focusedTab?.path || home}
        showHidden={cfg.showHidden}
        useLocalIndex={cfg.useLocalIndex !== false}
        useContentIndex={!!cfg.useContentIndex}
        includeSystemFiles={!!cfg.includeSystemFiles}
        onIncludeSystemFilesChange={(v) => setCfg((c) => ({ ...c, includeSystemFiles: v }))}
          scope={cfg.searchPrefs?.scope || 'global'}
          sortBy={cfg.searchPrefs?.sort || 'btime'}
          mode={cfg.searchPrefs?.mode || 'name'}
          onModeChange={(v) => setCfg((c) => ({ ...c, searchPrefs: { ...c.searchPrefs, mode: v } }))}
          searchPaths={cfg.searchPaths || []}
          onScopeChange={(v) => setCfg((c) => ({ ...c, searchPrefs: { ...c.searchPrefs, scope: v } }))}
          onSortChange={(v) => setCfg((c) => ({ ...c, searchPrefs: { ...c.searchPrefs, sort: v } }))}
          onClose={() => setSearchOpen(false)}
        onOpenEntry={openSearchResult}
        onLocate={(dir, file) => {
          const t = activeTabOf(focusIdx) || cfg.panes[0]?.tabs[0]
          if (!t) return
          setFocused(focusIdx)
          nav(t.id, dir)
          if (file) {
            setRevealReq({ tabId: t.id, path: file, nonce: Date.now() })
          } else {
            setRevealReq(null)
          }
        }}
        onReveal={(p) => api.reveal(p).catch(() => {})}
      />
      <SettingsDialog
        open={settingsOpen}
        useLocalIndex={cfg.useLocalIndex !== false}
        onUseLocalIndexChange={(v) => setCfg((c) => ({ ...c, useLocalIndex: v }))}
        useContentIndex={!!cfg.useContentIndex}
        onUseContentIndexChange={(v) => {
          setCfg((c) => ({ ...c, useContentIndex: v }))
          api.setContentIndexEnabled?.(v)?.catch?.(() => {})
        }}
        includeSystemFiles={!!cfg.includeSystemFiles}
        onIncludeSystemFilesChange={(v) => setCfg((c) => ({ ...c, includeSystemFiles: v }))}
        analyticsEnabled={analyticsEnabled}
        analyticsPersistenceError={analyticsPersistenceError}
        onAnalyticsEnabledChange={onAnalyticsEnabledChange}
        onExportSettings={() => createSettingsBackup(cfgRef.current)}
        onImportSettings={importSettings}
        onRebuildIndex={async () => {
          const task = await api.extractionStatus()
          if (task?.state === 'running' || task?.state === 'cancelling') {
            throw new Error('请等压缩或解压完成后再重启。')
          }
          await flushPersistence()
          await api.rebuildSearchIndex()
        }}
        shortcuts={cfg.shortcuts}
        onShortcutsChange={value => { const shortcuts = validateBindings(value); setCfg(c => ({ ...c, shortcuts })) }}
        searchPaths={cfg.searchPaths}
        onChange={(paths) => setCfg((c) => ({ ...c, searchPaths: paths }))}
        showHidden={cfg.showHidden}
        onShowHiddenChange={(showHidden) => setCfg((c) => ({ ...c, showHidden }))}
        showSidebar={cfg.showSidebar}
        onShowSidebarChange={(showSidebar) => setCfg((c) => ({ ...c, showSidebar }))}
        tabStyle={cfg.tabStyle === 'top' ? 'top' : 'stacked'}
        onTabStyleChange={(tabStyle) => setCfg((c) => ({ ...c, tabStyle }))}
        autoRefresh={cfg.autoRefresh !== false}
        onAutoRefreshChange={(autoRefresh) => {
          setCfg((c) => ({ ...c, autoRefresh }))
          if (autoRefresh) refresh() // 重新打开时立刻同步一次关闭期间错过的变化
        }}
        layout={normalizeLayout(cfg.layout)}
        onLayoutChange={setLayout}
        enterAction={normalizeEnterAction(cfg.enterAction)}
        onEnterActionChange={(enterAction) => setCfg((c) => ({ ...c, enterAction: normalizeEnterAction(enterAction) }))}
        onClose={() => setSettingsOpen(false)}
      />
      {zipDlg && (
        <ZipDialog
          key={zipDlg.id}
          count={zipDlg.paths.length}
          dir={zipDlg.dir}
          defaultName={zipDlg.name}
          prefs={normalizeZipPrefs(cfg.zipPrefs)}
          onCancel={() => setZipDlg(null)}
          onSubmit={(o, saved) => {
            const d = zipDlg
            setZipDlg(null)
            setCfg((c) => ({ ...c, zipPrefs: saved })) // 记住上次的压缩设置
            runZip(d.paths, o.dir, o, d.tabId)
          }}
        />
      )}
      {batchRename && (
        <BatchRenameDialog
          items={batchRename.items}
          onCancel={() => setBatchRename(null)}
          onApply={async (items) => {
            const errors = await renameItems(items)
            const tid = batchRename.tabId
            setHistoryRequest(tid, null)
            setBatchRename(null)
            setSel((s) => ({ ...s, [tid]: new Set() }))
            refreshDirectories(batchRename.items.map(item => parentPath(item.path)))
            if (errors.length) alert(`部分重命名失败：\n${errors.join('\n')}`)
          }}
        />
      )}
    </div>
  )
}
