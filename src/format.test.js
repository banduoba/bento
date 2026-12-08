import test from 'node:test'
import assert from 'node:assert/strict'
import { childAlongPath, fmtDate, hasThumbnail, parentPath } from './format.js'

test('childAlongPath returns the immediate child when navigating to a parent or ancestor directory', () => {
  assert.equal(
    childAlongPath('/Users/meng/Documents/04_tools/Fspace', '/Users/meng/Documents/04_tools'),
    '/Users/meng/Documents/04_tools/Fspace',
  )
  assert.equal(
    childAlongPath('/Users/meng/Documents/04_tools/Fspace', '/Users/meng/Documents'),
    '/Users/meng/Documents/04_tools',
  )
  assert.equal(childAlongPath('/Users/meng/Documents/04_tools/Fspace', '/'), '/Users')
  assert.equal(childAlongPath('/Users', '/'), '/Users')
  assert.equal(
    childAlongPath('/Users/meng/Documents/04_tools/Fspace/', '/Users/meng/Documents/04_tools/'),
    '/Users/meng/Documents/04_tools/Fspace',
  )
})

test('childAlongPath ignores same path, descendants, siblings, and prefix collisions', () => {
  assert.equal(childAlongPath('/Users/meng/Documents', '/Users/meng/Documents'), null)
  assert.equal(childAlongPath('/Users/meng/Documents', '/Users/meng/Documents/04_tools'), null)
  assert.equal(childAlongPath('/Users/meng/Documents/04_tools', '/Users/meng/Documents/04'), null)
  assert.equal(childAlongPath('/work', '/home'), null)
  assert.equal(childAlongPath('/', '/'), null)
  assert.equal(childAlongPath('', '/'), null)
  assert.equal(childAlongPath(null, '/'), null)
  assert.equal(parentPath('/Users/meng/Documents/04_tools/Fspace'), '/Users/meng/Documents/04_tools')
})

test('hasThumbnail covers images, PDF, videos, PSD, and RAW formats', () => {
  for (const ext of ['png', 'jpg', 'heic', 'pdf', 'mp4', 'mov', 'mkv', 'psd', 'ai', 'dng']) {
    assert.equal(hasThumbnail(ext), true, `expected ${ext} to have thumbnail`)
  }
  for (const ext of ['txt', 'js', 'rs', 'zip', 'dmg', '']) {
    assert.equal(hasThumbnail(ext), false, `expected ${ext} not to have thumbnail`)
  }
})

test('fmtDate formats today, yesterday, and older dates consistently', () => {
  const now = Date.now()
  assert.match(fmtDate(now), /^今天 \d{2}:\d{2}$/)
  assert.match(fmtDate(now - 86400000), /^昨天 \d{2}:\d{2}$/)
  assert.equal(fmtDate(new Date(2024, 0, 5, 9, 7).getTime()), '2024/1/5 09:07')
  assert.equal(fmtDate(0), '--')
})
