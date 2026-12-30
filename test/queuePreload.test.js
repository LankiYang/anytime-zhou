import test from 'node:test'
import assert from 'node:assert/strict'
import { canWarmMap } from '../src/online/preload.js'
import { mapFiles } from '../src/sceneFiles.js'

const fast = { type: 'wifi', effectiveType: '4g', downlink: 5, rtt: 50 }

test('仅网络条件明确且良好的桌面设备自动缓存地图', () => {
  const allowed = (connection, extra, mobile = false) => canWarmMap({ connection, ...extra }, mobile)
  assert.equal(allowed(fast), true)
  assert.equal(allowed({ ...fast, type: undefined }), true)
  assert.equal(allowed(fast, {}, true), false)
  assert.equal(allowed(fast, { onLine: false }), false)
  assert.equal(allowed(null), false)
  for (const changes of [{ saveData: true }, { metered: true }, { downlink: 1 }, { effectiveType: '3g' },
      { type: 'cellular' }, { type: 'none' }, { rtt: 300 }])
    assert.equal(allowed({ ...fast, ...changes }), false)
})

let seq = 0
async function setup(t, fetch) {
  const assets = { 'watershed.jpg': 8, 'valley-lod.bin': 5, 'gallery.bin': 12 }
  for (const [key, value] of Object.entries({
    spillwayAssets: Object.fromEntries(Object.keys(assets).map(n => [n, '/' + n])),
    spillwayAssetSizes: assets, spillwayTransferSizes: { ...assets, 'valley-lod.bin': 3 },
    navigator: { connection: { ...fast } }, fetch,
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key])
  }
  const api = await import('../src/online/preload.js?case=' + (++seq))
  const button = {}, notes = []
  api.bindPreload(button, tip => notes.push(tip))
  return { ...api, button, notes }
}

test('等待时单路低优先级只取战场差集，切页和重复心跳不产生额外请求', async t => {
  const calls = []
  const { queuePreload, button, bindPreload } = await setup(t, async (path, opts) => {
    calls.push({ path, priority: opts.priority })
    return new Response(new Uint8Array(spillwayAssetSizes[path.slice(1)]))
  })
  assert.equal(mapFiles.length, new Set(mapFiles).size)
  const pending = queuePreload(true)
  assert.deepEqual(calls, [{ path: '/valley-lod.bin', priority: 'low' }])
  assert.match(button.textContent, /暂停预载/)
  const next = {}
  bindPreload(next, () => {})
  queuePreload(true)
  await pending
  queuePreload(false)
  await queuePreload(true)
  assert.deepEqual(calls.map(c => c.path), ['/valley-lod.bin', '/watershed.jpg'])
  assert.match(next.textContent, /地图已预载/)
  await next.onclick()
  assert.equal(calls.at(-1).path, '/gallery.bin')
  assert.equal(next.disabled, true)
})

test('退队后立即中止，重排只补尚未读完的文件；手动暂停在后续心跳与排队中均有效', async t => {
  const calls = []
  const { queuePreload, button, notes } = await setup(t, async (path, {signal}) => {
    calls.push({path, signal})
    if (calls.length === 1) return new Response(new Uint8Array(5))
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  const pending = queuePreload(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  queuePreload(false)
  assert.ok(calls[1].signal.aborted)
  await pending
  const retry = queuePreload(true)
  assert.equal(calls[2].path, '/watershed.jpg')
  button.onclick()
  assert.ok(calls[2].signal.aborted)
  await retry
  queuePreload(true)
  queuePreload(false)
  queuePreload(true)
  assert.equal(calls.length, 3)
  assert.deepEqual(notes, [])
})

test('不完整的数据不标为已缓存，不随心跳反复下载；手动重试不受退队影响', async t => {
  let broken = true
  const calls = []
  const { queuePreload, button, notes } = await setup(t, async (path, { signal }) => {
    calls.push({ path, signal })
    return new Response(new Uint8Array(broken ? 3 : spillwayAssetSizes[path.slice(1)]))
  })
  await queuePreload(true)
  await queuePreload(true)
  assert.equal(calls.length, 1)
  assert.deepEqual(notes, [])
  broken = false
  const manual = button.onclick()
  queuePreload(false)
  assert.ok(!calls[1].signal.aborted)
  await manual
  assert.equal(calls.length, 4)
  assert.ok(button.disabled)
  assert.equal(notes.length, 1)
})

test('寄宿站点禁止缓存或网络转为蜂窝时不继续自动下载', async t => {
  let calls = 0
  const { queuePreload, button } = await setup(t, async () => {
    calls++
    if (calls === 1) return new Response(new Uint8Array(5), {headers: { 'Cache-Control': 'private, no-store' }})
    navigator.connection.type = 'cellular'
    return new Response(new Uint8Array(5))
  })
  await queuePreload(true)
  assert.equal(calls, 1)
  assert.match(button.textContent, /预载地图/)
  queuePreload(false)
  await queuePreload(true)
  assert.equal(calls, 2)
  assert.match(button.textContent, /继续预载/)
})
