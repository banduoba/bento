import { api } from './api'

// 侧边栏、列表、搜索共用。按 LRU 上限淘汰并支持按类型键复用，避免无界内存增长。
const MAX_CACHE = 512
const cache = new Map() // key -> { path, icon, template }
const queued = new Map() // key -> representative path
const listeners = new Set()
let flushTimer = 0
const BATCH = 64

function touchCache(key, value) {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

export function getCachedIcon(key) {
  if (!key || !cache.has(key)) return undefined
  const hit = cache.get(key)
  // 维持 LRU 访问顺序
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

export function subscribeSystemIcons(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function requestSystemIcons(items) {
  let added = false
  const list = items && typeof items[Symbol.iterator] === 'function' ? items : []
  for (const item of list) {
    const path = typeof item === 'string' ? item : item?.path
    const key = typeof item === 'string' ? item : item?.key || item?.path
    if (typeof path !== 'string' || !path.startsWith('/') || !key) continue
    if (cache.has(key) || queued.has(key)) continue
    queued.set(key, path)
    added = true
  }
  if (!added || flushTimer) return
  flushTimer = setTimeout(flush, 24)
}

function flush() {
  flushTimer = 0
  const batch = [] // Array<[key, path]>
  for (const entry of queued.entries()) {
    batch.push(entry)
    if (batch.length >= BATCH) break
  }
  for (const [key] of batch) queued.delete(key)
  if (queued.size) flushTimer = setTimeout(flush, 32)
  if (!batch.length) return
  const paths = batch.map(([, path]) => path)
  const keysByPath = new Map()
  for (const [key, path] of batch) {
    const list = keysByPath.get(path)
    if (list) list.push(key)
    else keysByPath.set(path, [key])
  }
  api
    .fileIcons(paths)
    .then((rows) => {
      const got = new Set()
      for (const row of rows || []) {
        if (!row?.path) continue
        const keys = keysByPath.get(row.path) || [row.path]
        for (const key of keys) {
          got.add(key)
          touchCache(key, row)
        }
      }
      for (const [key, path] of batch) {
        if (!got.has(key)) touchCache(key, { path, icon: null, template: false })
      }
      const updated = new Set()
      for (const [key, path] of batch) {
        updated.add(key)
        updated.add(path)
      }
      for (const fn of listeners) fn(updated)
    })
    .catch(() => {
      // 不写入缓存，下次请求还能重试
    })
}
