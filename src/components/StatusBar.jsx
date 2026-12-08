import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { basename, fmtSize } from '../format'
import { listCountLabel } from '../dirLoad'
import { IconDrive, IconFolder } from '../icons'

export default function StatusBar({ path, stats, onNavigate }) {
  const [free, setFree] = useState(null)
  const pathRef = useRef(null)

  useEffect(() => {
    let live = true
    api
      .diskSpace(path)
      .then((v) => live && setFree(v))
      .catch(() => live && setFree(null))
    return () => {
      live = false
    }
  }, [path])

  const segments = useMemo(() => {
    const raw = typeof path === 'string' && path.startsWith('/') ? path : '/'
    const parts = raw.split('/').filter(Boolean)
    const list = [{ label: 'Macintosh HD', path: '/', root: true }]
    let acc = ''
    for (const part of parts) {
      acc += '/' + part
      list.push({ label: basename('/' + part), path: acc, root: false })
    }
    return list
  }, [path])

  useEffect(() => {
    const el = pathRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [path])

  const meta = [listCountLabel(stats)]
  if (stats?.selCount > 0) {
    meta.push(`已选 ${stats.selCount} 个${stats.selSize ? `（${fmtSize(stats.selSize)}）` : ''}`)
  }
  if (free != null) {
    meta.push(`可用空间 ${fmtSize(free)}`)
  }

  return (
    <div className="statusbar">
      <nav
        ref={pathRef}
        className="sb-pathbar"
        aria-label="当前文件夹路径"
        title={path || '/'}
      >
        {segments.map((seg, idx) => {
          const isLast = idx === segments.length - 1
          return (
            <span key={seg.path} className="sb-path-seg">
              {idx > 0 && <span className="sb-path-sep" aria-hidden="true">›</span>}
              <button
                type="button"
                className={`sb-path-btn${isLast ? ' current' : ''}`}
                title={seg.path}
                aria-current={isLast ? 'location' : undefined}
                onClick={() => !isLast && onNavigate?.(seg.path)}
              >
                {seg.root ? <IconDrive size={12} /> : <IconFolder size={12} />}
                <span>{seg.label}</span>
              </button>
            </span>
          )
        })}
      </nav>
      <span className="sb-meta">{meta.filter(Boolean).join(' · ')}</span>
    </div>
  )
}
