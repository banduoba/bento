import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react-test-renderer'
import { mountApp, key } from './test/AppHarness.js'
import { mountPane } from './test/PaneHarness.js'

const menuNode = h => h.root.findAll(n => n.props.menu?.items && typeof n.props.onClose === 'function')[0]
const menu = h => menuNode(h)?.props.menu
const find = (items, label) => items.find(item => item.label === label)
const pick = async (h, item) => h.run(async () => { menuNode(h).props.onClose(); await item.action() })
const sidebarToggle = h => h.root.findAll(n => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.includes('tb-sidebar-btn'))[0]
const hasSidebar = h => h.root.findAll(n => typeof n.props.onSwitchWorkspace === 'function').length > 0

test('Cmd+Shift+N moves 2+ selected items into the new folder and registers guarded Undo, while 0 or 1 selected item is never moved', async t => {
  const created = []
  const moved = []
  const restored = []
  const trashed = []
  let seq = 1
  const h = await mountApp(t, {
    makeDirWithReceipt: async (dir) => {
      const path = `${dir}/未命名文件夹${seq}`
      created.push(dir)
      return { path, identity: { dev: '1', ino: String(100 + seq++) } }
    },
    moveItems: async (paths, dest) => {
      moved.push({ paths, dest })
      return paths.map((source, idx) => ({
        ok: true,
        source,
        dest: `${dest}/${source.split('/').pop()}`,
        identity: { dev: '1', ino: String(200 + idx) },
      }))
    },
    restoreMoves: async (items) => {
      restored.push(items)
      return items.map(m => ({ ok: true, source: m.source, dest: m.dest }))
    },
    trash: async (paths, expected) => {
      trashed.push({ paths, expected })
      return { entries: paths.map(original => ({ original, trashed: `/Trash/${original.split('/').pop()}` })) }
    },
  })

  const pane = h.panes[0].props
  const tabId = pane.pane.tabs[0].id
  const rows = [
    { name: 'alpha.txt', path: '/home/alpha.txt', is_dir: false },
    { name: 'beta.txt', path: '/home/beta.txt', is_dir: false },
    { name: 'gamma', path: '/home/gamma', is_dir: true },
  ]
  await h.run(() => pane.onRowsCache(tabId, rows))

  // 1 selected item -> must NOT move the single selected item
  await h.run(() => pane.onSelect(tabId, new Set(['/home/alpha.txt'])))
  await key(h, 'N', { code: 'KeyN', metaKey: true, shiftKey: true })
  assert.equal(created.length, 1)
  assert.equal(moved.length, 0)
  assert.equal(h.panes[0].props.renaming?.path, '/home/未命名文件夹1')
  // cancel rename so next Cmd+Shift+N is not blocked by active inline rename
  await h.run(() => h.panes[0].props.onRenameCancel())

  // 2+ selected items -> auto-create folder and move all selected items into it
  await h.run(() => h.panes[0].props.onSelect(tabId, new Set(['/home/beta.txt', '/home/alpha.txt'])))
  await key(h, 'N', { code: 'KeyN', metaKey: true, shiftKey: true })
  assert.equal(created.length, 2)
  assert.equal(moved.length, 1)
  assert.deepEqual(moved[0], {
    paths: ['/home/alpha.txt', '/home/beta.txt'],
    dest: '/home/未命名文件夹2',
  })
  assert.deepEqual([...h.panes[0].props.selection], ['/home/未命名文件夹2'])
  assert.equal(h.panes[0].props.renaming?.path, '/home/未命名文件夹2')

  // Cancel rename, then Cmd+Z should restore moved items and trash the created folder
  await h.run(() => h.panes[0].props.onRenameCancel())
  await key(h, 'z', { code: 'KeyZ', metaKey: true })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].length, 2)
  assert.equal(trashed.length, 1)
  assert.deepEqual(trashed[0].paths, ['/home/未命名文件夹2'])
})

test('file context menu lets users move or copy selected items to other open panes', async t => {
  const moves = []
  const copies = []
  const h = await mountApp(t, {
    moveItems: async (paths, dest) => {
      moves.push({ paths, dest })
      return paths.map((source, i) => ({ ok: true, source, dest: `${dest}/${source.split('/').pop()}`, identity: { dev: '1', ino: String(300 + i) } }))
    },
    transfer: async (paths, dest, mode) => {
      copies.push({ paths, dest, mode })
      return paths.map((source, i) => ({ ok: true, source, dest: `${dest}/${source.split('/').pop()}`, identity: { dev: '1', ino: String(400 + i) } }))
    },
  })

  const tab0 = h.panes[0].props.pane.tabs[0].id
  const tab1 = h.panes[1].props.pane.tabs[0].id
  await h.run(() => h.panes[0].props.onNav(tab0, '/home/Source'))
  await h.run(() => h.panes[1].props.onNav(tab1, '/home/Dest'))
  const file = { name: 'report.pdf', path: '/home/Source/report.pdf', is_dir: false }
  await h.run(() => {
    h.panes[0].props.onRowsCache(tab0, [file])
    h.panes[0].props.onSelect(tab0, new Set([file.path]))
    h.panes[0].props.onMenu(tab0, file, 10, 10)
  })

  const moveSub = find(menu(h).items, '移动到其他窗格')
  const copySub = find(menu(h).items, '复制到其他窗格')
  assert.ok(moveSub && moveSub.children.length === 1)
  assert.equal(moveSub.children[0].label, '右窗格 (Dest)')
  assert.ok(copySub && copySub.children.length === 1)
  assert.equal(copySub.children[0].label, '右窗格 (Dest)')

  await pick(h, moveSub.children[0])
  assert.deepEqual(moves, [{ paths: ['/home/Source/report.pdf'], dest: '/home/Dest' }])

  await h.run(() => h.panes[0].props.onMenu(tab0, file, 10, 10))
  await pick(h, find(menu(h).items, '复制到其他窗格').children[0])
  assert.deepEqual(copies, [{ paths: ['/home/Source/report.pdf'], dest: '/home/Dest', mode: 'copy' }])
})

test('sidebar toggles from the leftmost titlebar button and via Cmd+S and Option+Cmd+S', async t => {
  const h = await mountApp(t)
  assert.equal(hasSidebar(h), true)
  assert.equal(sidebarToggle(h).props['aria-pressed'], true)

  // Click leftmost toggle button to hide sidebar
  await h.run(() => sidebarToggle(h).props.onClick())
  assert.equal(hasSidebar(h), false)
  assert.equal(sidebarToggle(h).props['aria-pressed'], false)

  // Press Cmd+S to bring sidebar back (Dia / Arc style)
  await key(h, 's', { code: 'KeyS', metaKey: true })
  assert.equal(hasSidebar(h), true)
  assert.equal(sidebarToggle(h).props['aria-pressed'], true)

  // Press Cmd+S again to hide
  await key(h, 's', { code: 'KeyS', metaKey: true })
  assert.equal(hasSidebar(h), false)

  // Option+Cmd+S alias still works
  await key(h, 's', { code: 'KeyS', metaKey: true, altKey: true })
  assert.equal(hasSidebar(h), true)
})

test('Pane defaults to Andy Matuschak stacked spines with full folder names and toggles to classic top tabbar', async t => {
  const switched = []
  const styleChanges = []
  const tabs = [
    { id: 't1', path: '/Users/me/ProjectAlphaLongName', history: ['/Users/me/ProjectAlphaLongName'], hi: 0, sortKey: 'name', sortDir: 'asc' },
    { id: 't2', path: '/Users/me/CurrentFolder', history: ['/Users/me/CurrentFolder'], hi: 0, sortKey: 'name', sortDir: 'asc' },
    { id: 't3', path: '/Users/me/ArchiveBackup2026', history: ['/Users/me/ArchiveBackup2026'], hi: 0, sortKey: 'name', sortDir: 'asc' },
  ]
  const pane = { tabs, active: 1, colWidths: {}, colVisible: {} }
  const h = await mountPane(t)
  await h.update({
    pane,
    home: '/Users/me',
    onSwitchTab: (idx, k) => switched.push([idx, k]),
    onTabStyleChange: (next) => styleChanges.push(next),
  })

  // Stacked mode is default: no top .tabbar, left & right spines display full folder names
  assert.equal(h.root.findAllByProps({ className: 'tabbar' }).length, 0)
  const leftSpines = h.root.findAllByProps({ 'data-stack-spine': 'left' })
  const rightSpines = h.root.findAllByProps({ 'data-stack-spine': 'right' })
  assert.equal(leftSpines.length, 1)
  assert.equal(rightSpines.length, 1)
  assert.equal(leftSpines[0].findByProps({ className: 'stack-spine-label' }).children.join(''), 'ProjectAlphaLongName')
  assert.equal(rightSpines[0].findByProps({ className: 'stack-spine-label' }).children.join(''), 'ArchiveBackup2026')
  assert.equal(h.root.findByProps({ className: 'stack-counter' }).children.join(''), '2/3')

  // Clicking left spine switches to tab 0
  await act(async () => leftSpines[0].props.onMouseDown({ button: 0, stopPropagation() {} }))
  assert.deepEqual(switched[0], [0, 0])

  // Clicking next pager button advances to tab 2
  const nextBtn = h.root.findByProps({ 'aria-label': '下一文件夹' })
  await act(async () => nextBtn.props.onClick())
  assert.deepEqual(switched[1], [0, 2])

  // Toggle button switches to classic top tabbar
  const toTop = h.root.findByProps({ 'aria-label': '切换为顶部标签栏' })
  await act(async () => toTop.props.onClick())
  assert.deepEqual(styleChanges, ['top'])

  // When rendered with tabStyle='top', classic .tabbar is shown with toggle back to stacked
  await h.update({ pane, home: '/Users/me', tabStyle: 'top', onTabStyleChange: (next) => styleChanges.push(next) })
  assert.equal(h.root.findAllByProps({ className: 'tabbar' }).length, 1)
  assert.equal(h.root.findAllByProps({ 'data-stack-spine': 'left' }).length, 0)
  const toStacked = h.root.findByProps({ 'aria-label': '切换为侧边堆叠样式' })
  await act(async () => toStacked.props.onClick())
  assert.deepEqual(styleChanges, ['top', 'stacked'])
})

test('bottom statusbar shows full clickable path of the focused pane and navigates to ancestor folders on click', async t => {
  const h = await mountApp(t)
  const tab0 = h.panes[0].props.pane.tabs[0].id
  const tab1 = h.panes[1].props.pane.tabs[0].id
  await h.run(() => h.panes[0].props.onNav(tab0, '/home/Documents/Projects/Bento'))
  await h.run(() => h.panes[1].props.onNav(tab1, '/home/Downloads'))

  const pathBar = () => h.root.findByProps({ 'aria-label': '当前文件夹路径' })
  const segButtons = () => pathBar().findAll(n => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.includes('sb-path-btn'))

  // Pane 0 focused -> full path segments
  assert.deepEqual(segButtons().map(b => b.props.title), ['/', '/home', '/home/Documents', '/home/Documents/Projects', '/home/Documents/Projects/Bento'])

  // Switching focus to pane 1 updates bottom path bar immediately
  await h.run(() => h.panes[1].props.onFocus(1))
  assert.deepEqual(segButtons().map(b => b.props.title), ['/', '/home', '/home/Downloads'])

  // Focus pane 0 again and click /home/Documents in the bottom path bar
  await h.run(() => h.panes[0].props.onFocus(0))
  const docsBtn = segButtons().find(b => b.props.title === '/home/Documents')
  await h.run(() => docsBtn.props.onClick())
  assert.equal(h.panes[0].props.pane.tabs[0].path, '/home/Documents')
  assert.deepEqual(segButtons().map(b => b.props.title), ['/', '/home', '/home/Documents'])
})

