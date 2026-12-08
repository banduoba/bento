import { useEffect, useState } from 'react'
import { fileSrc, thumbSrc } from '../api'
import { hasThumbnail, isImage } from '../format'
import { IconFile, IconFolder } from '../icons'
import { getCachedIcon, requestSystemIcons, subscribeSystemIcons } from '../systemIcons'

const UNIQUE_FILE_EXTS = new Set([
  'app', 'icns', 'ico', 'exe', 'lnk', 'webloc', 'url', 'alias',
  'dmg', 'pkg', 'mpkg', 'prefpane', 'qlgenerator', 'plugin',
  'bundle', 'framework', 'action', 'workflow', 'scptd',
])

function extOf(name, ext) {
  if (typeof ext === 'string' && ext) return ext.toLowerCase()
  const base = name || ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function iconKeyFor(path, isDir, kind) {
  if (!path) return ''
  if (!isDir && !UNIQUE_FILE_EXTS.has(kind)) return `ext:${kind}`
  return path
}

// 列表与搜索共用：图片走后端 96px 降采样缩略图协议；其余走 NSWorkspace 并按类型复用缓存。
export default function FileIcon({ path, name, isDir, ext }) {
  const [, setTick] = useState(0)
  const [thumbFailed, setThumbFailed] = useState(false)
  const kind = extOf(name, ext)
  const thumb = !isDir && (hasThumbnail ? hasThumbnail(kind) : isImage(kind)) && !!path && !thumbFailed
  const iconKey = iconKeyFor(path, isDir, kind)
  useEffect(() => {
    setThumbFailed(false)
  }, [path])
  useEffect(() => {
    if (thumb || !path) return
    requestSystemIcons([{ path, key: iconKey }])
    return subscribeSystemIcons((updated) => {
      if (!updated || updated.has(iconKey) || updated.has(path)) setTick((n) => n + 1)
    })
  }, [path, iconKey, thumb])

  if (thumb) {
    const src = (thumbSrc || fileSrc)(path)
    if (src) {
      return (
        <img
          className="thumb"
          src={src}
          loading="lazy"
          decoding="async"
          alt=""
          draggable={false}
          onError={() => setThumbFailed(true)}
        />
      )
    }
  }
  const native = iconKey ? getCachedIcon(iconKey) : undefined
  if (native?.icon) {
    const tone = native.template ? 'sb-template-icon' : 'sb-color-icon'
    return (
      <img
        className={`sb-system-icon ${tone}`}
        src={native.icon}
        width={16}
        height={16}
        alt=""
        draggable={false}
      />
    )
  }
  return isDir ? <IconFolder size={16} /> : <IconFile size={16} />
}
