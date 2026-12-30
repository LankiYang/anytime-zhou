import { phoneGraphics } from '../device.js'
import { mapFiles } from '../sceneFiles.js'

// Use the browser's normal HTTP cache, releasing each decoded chunk immediately.
// No cache API or credentials are required and game loading never waits on us.
const bytes = globalThis.spillwayAssetSizes ?? {}
// Fetch exposes decoded chunks even on a Brotli connection. Weight the
// progress bar by transfer size while validating the exact decoded length.
const transfer = globalThis.spillwayTransferSizes ?? bytes
const names = Object.keys(bytes)
const battle = mapFiles.filter(name => bytes[name] && globalThis.spillwayAssets?.[name])
  .sort((a, b) => transfer[a] - transfer[b])
const sum = list => list.reduce((n, key) => n + transfer[key], 0)
const total = sum(names)
const done = new Set()
let current, active, manual = false, queued = false

// An explicit click always works. Do not speculate on cellular, mobile
// devices, unreported/metered networks or slow links.
export function canWarmMap(nav = globalThis.navigator, phone = phoneGraphics) {
  const c = nav?.connection
  return !phone && nav?.onLine !== false && !!c && !c.saveData && !c.metered &&
    (!c.type || ['ethernet', 'wifi'].includes(c.type)) && c.effectiveType === '4g' &&
    c.downlink >= 3 && (c.rtt == null || c.rtt <= 250)
}

function paint() {
  if (!current) return
  const loaded = done.size === names.length
  current.disabled = loaded
  current.textContent = loaded
    ? '地图已预载'
    : active
      ? '暂停预载　' + Math.min(99, Math.floor(100 * active.progress / active.size)) + '%'
      : !manual && battle.length && battle.every(name => done.has(name))
        ? '地图已预载 · 补载其余资源'
        : (done.size ? '继续预载' : '预载地图') + '　' + Math.ceil((total - sum([...done])) / 1048576) + ' MB'
}

async function start(info, automatic = false) {
  if (active) return
  const list = (automatic ? battle : names).filter(name => !done.has(name))
  if (!list.length) return
  const controller = new AbortController()
  const job = { automatic, controller, size: sum(list), progress: 0 }
  active = job
  let stamp = 0
  async function worker() {
    while (list.length && !controller.signal.aborted) {
      if (automatic && !canWarmMap()) return controller.abort()
      const name = list.shift()
      const response = await fetch(globalThis.spillwayAssets[name], {
        signal: controller.signal, priority: 'low',
      })
      if (!response.ok) throw Error('预载失败')
      // Some embedding hosts explicitly forbid HTTP caching. Don't fetch
      // the rest of the map twice if the first small response says so.
      if (automatic && /\bno-store\b/i.test(response.headers.get('cache-control') || ''))
        return controller.abort()
      const reader = response.body.getReader()
      let received = 0
      while (true) {
        const part = await reader.read()
        if (part.done) break
        job.progress += part.value.length * transfer[name] / bytes[name]
        received += part.value.length
        if (performance.now() - stamp > 180) {
          paint()
          stamp = performance.now()
        }
      }
      if (received !== bytes[name]) throw Error('资源不完整')
      done.add(name)
    }
  }
  paint()
  // One small file at a time while queued. Manual downloads keep two lanes.
  const workers = automatic ? [worker()] : [worker(), worker()]
  try {
    await Promise.all(workers)
    if (!controller.signal.aborted) info?.('地图资源已预载，进入行动时将优先读取缓存')
  } catch {
    if (!controller.signal.aborted) info?.('网络中断，可继续预载地图')
    controller.abort()
    await Promise.allSettled(workers)
  } finally {
    active = null
    paint()
  }
}

// Called on every lobby heartbeat. Never retry failed requests on each poll,
// or restart work after a player has used the manual control.
export function queuePreload(ready) {
  const next = !!ready && !manual && battle.length > 0 && canWarmMap()
  if (queued === next) return
  queued = next
  if (next) return start(null, true)
  if (active?.automatic) active.controller.abort()
}

export function bindPreload(button, info) {
  current = button
  if (!button || !total) return
  button.hidden = false
  button.title = '在大厅预载地图，首次入场更快。排队期间可点此暂停'
  button.onclick = () => {
    manual = true
    return active ? active.controller.abort() : start(info)
  }
  paint()
}
