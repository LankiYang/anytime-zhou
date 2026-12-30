import { chromium } from 'playwright-core'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { openWeb } from '../server/web.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
// Build with node tools/build.mjs --stage=raid-recovery --toy-origin=http://127.0.0.1:15543
// Local Chrome + real room. Only the platform identity and cloud are fixtures.
const stage = process.argv[2] || 'raid-recovery'
assert.match(stage, /^[a-z0-9_-]+$/)
const folder = 'output/online-test/' + stage + '/',
  root = folder + 'output/toy/'
assert.ok(readFileSync(root + 'index.html', 'utf8').includes('http://127.0.0.1:15543/api/behavior'))
const mobile = process.argv.includes('--mobile')
// Headless machines can opt into software GL with a separate test-only
// display preference. A recovery run is not a frame-rate benchmark.
const software = process.env.SOFTWARE_GL === '1'
const timed = ms => software ? Math.max(60000, ms * 2) : ms
const quality = Number(process.env.QA_QUALITY)
if (process.env.QA_QUALITY) assert.ok([25, 50, 100].includes(quality))
const graphics = process.argv.includes('--graphics')
const traceInput = process.argv.includes('--trace-input')
const silence = process.argv.includes('--silence')
const shot = folder + (mobile ? 'mobile-' : '')
const origin = 'http://127.0.0.1:15544'
const toy = { id: '12345678', origins: [origin], secret: randomUUID() }
const dataDir = mkdtempSync(join(tmpdir(), 'toy-chrome-'))
const web = await openWeb({ toy, profileAuth: true, port: 15543, dataDir })
const host = createServer((req, res) => {
  const file = new URL(req.url, origin).pathname.replace('/demo/', '')
  if (!/^[a-z0-9_.-]+$|^assets\/[a-z0-9_.-]+$/i.test(file)) {
    res.writeHead(404)
    res.end()
    return
  }
  try {
    const data = readFileSync(root + file)
    res.setHeader(
      'content-type',
      { html: 'text/html', js: 'text/javascript', css: 'text/css', webp: 'image/webp', png: 'image/png' }[
        file.split('.').pop()
      ] || 'application/octet-stream',
    )
    res.end(data)
  } catch {
    res.writeHead(404)
    res.end()
  }
})
host.listen(15544, '127.0.0.1')
await once(host, 'listening')
let browser, page
const errors = []
try {
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
    args: [
      ...(software ? ['--enable-unsafe-swiftshader'] : []),
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--no-proxy-server',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  const matches = []
  let cloud = {}
  async function freshPage() {
    page = await browser.newPage(
      mobile
        ? {
            viewport: { width: 844, height: 390 },
            hasTouch: true,
            isMobile: true,
            deviceScaleFactor: 2,
            userAgent:
              'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
          }
        : { viewport: { width: 1440, height: 810 } },
    )
    if (silence) await page.addInitScript(() => {
      // Suppress application messages on exactly one connection, leaving
      // native ping/pong and any subsequent real connection intact.
      let current, muted, started, dropped = 0
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args)
          current = this
          this.addEventListener('message', e => {
            if (this !== muted) return
            dropped++
            e.stopImmediatePropagation()
          })
        }
      }
      window.silenceRoom = () => {
        if (current?.readyState !== WebSocket.OPEN) throw Error('没有活动房间')
        muted = current
        started = performance.now()
      }
      window.silenceResult = () => current !== muted && current?.readyState === WebSocket.OPEN &&
        { dropped, elapsed: Math.round(performance.now() - started) }
    })
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    )
    page.setDefaultTimeout(timed(18000))
    if (quality) await page.addInitScript(({ origin, quality }) => {
      if (location.origin !== origin) return
      for (const key of ['spillway17.display.v1', 'spillway17.display.v1.touch'])
        localStorage.setItem(key, JSON.stringify({ quality }))
    }, { origin, quality })
    page.on('pageerror', (e) => {
      console.log(e.stack?.slice(0, 480))
      errors.push(e.message)
    })
    page.on('response', (r) => {
      if (r.status() >= 400) console.log('HTTP', r.url().slice(0, 100), r.status())
    })
    page.on('console', (msg) => {
      if (traceInput && msg.text().startsWith('[bag]')) console.log(msg.text())
      if (msg.type() === 'error') console.log(msg.text().slice(0, 200))
      if (msg.type() === 'error' && /shader error|GL_INVALID/i.test(msg.text())) errors.push(msg.text().slice(0, 200))
    })

    page.on('websocket', (ws) => {
      const number = matches.push(new URL(ws.url()).pathname)
      if (traceInput) {
        console.log('[bag] socket opened', number)
        ws.on('close', () => console.log('[bag] socket closed', number))
      }
    })
    await page.exposeFunction('readSave', () => cloud)
    await page.exposeFunction('writeSave', (items) => {
      cloud = { ...cloud, ...items }
    })
    await page.route('https://s1.hdslb.com/**', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `
globalThis.toy={
 async getIdentityToken(){throw {type:'no_permission'}},
 async getUserProfile(){return {nickname:'雨林',toyOpenId:'smoke-test-raid-player'}},
 getCloudStorage:readSave,setCloudStorage:writeSave
}`,
      }),
    )
  }
  await freshPage()
  const home = origin + '/demo/index.html'
  const click = (selector) =>
    page
      .locator(selector + ':visible')
      .first()
      .click({ timeout: timed(12000) })
  await page.goto(home)
  if (graphics) {
    await click('[data-lobby=settings]')
    await click('[data-quality="25"]')
    await page.reload()
    await click('[data-lobby=settings]')
    await page.waitForSelector('[data-quality="25"][aria-pressed=true]')
    await page.screenshot({ path: shot + 'graphics-lobby.png' })
    await click('[data-lobby=back]')
  }
  await click('[data-lobby=kit]')
  await click('[data-fit=acceptKit]')
  await page.waitForTimeout(500)
  if (await page.locator('[data-fit=confirm]').first().isVisible()) await click('[data-fit=confirm]')
  if (graphics || process.env.QA_ENTRY !== undefined) {
    if (process.env.QA_ENTRY !== undefined) assert.match(process.env.QA_ENTRY, /^\d+$/)
    await click('[data-lobby=entries]')
    await click('.ep-list [data-lobby=entryPick][data-index="' + (Number(process.env.QA_ENTRY) || 0) + '"]')
    await click('.ep [data-lobby=confirm]')
  }
  await click('[data-lobby=start]')
  await page.waitForURL('**/*?play#match=*', { timeout: timed(18000) })
  const live = () =>
    page.waitForFunction(
      () =>
        window.ready &&
        !document.querySelector('#hud').hidden &&
        document.querySelector('#weapon').textContent,
      null,
      { timeout: timed(65000) },
    )
  await live()
  console.log('entered', await page.locator('#weapon').textContent())
  if (process.argv.includes('--opening')) {
    // The first snapshot may still be at tick zero. Check the actual HUD
    // after the server publishes nearby boxes, before the initial pin expires.
    await page.waitForFunction(() => /◆.*[0-9]+ m/.test(document.querySelector('#haul')?.textContent))
    const target = page.locator('#haul')
    assert.ok(await target.isVisible())
    assert.ok(await target.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        el.scrollWidth <= el.clientWidth + 1
    }), '首箱名称和距离应在视野内')
    console.log('opening', await target.innerText())
    await page.screenshot({ path: shot + 'opening.png' })
  }
  if (graphics) {
    const cpu = await page.context().newCDPSession(page)
    const rate = Number(process.env.QA_CPU) || 1
    console.log('CPU throttling rate', rate)
    // Count only actual WebGL submissions on the world canvas, never UI draws.
    await page.evaluate(() => {
      const gl = document.querySelector('#world').getContext('webgl2')
      const stats = { calls: 0, triangles: 0 }
      window.frameStats = stats
      for (const name of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
        const draw = gl[name].bind(gl)
        gl[name] = (...args) => {
          stats.calls++
          if (args[0] === gl.TRIANGLES)
            stats.triangles += args[name.startsWith('drawArrays') ? 2 : 1] / 3 * (name.endsWith('Instanced') ? args.at(-1) : 1)
          return draw(...args)
        }
      }
    })
    const results = []
    for (const quality of [25, 50, 100, 50, 25]) {
      await page.keyboard.press('KeyP')
      await click('[data-room-action=settings]')
      if (!results.length) await page.waitForSelector('[data-quality="25"][aria-pressed=true]')
      await click('[data-quality="' + quality + '"]')
      await page.waitForSelector('[data-quality="' + quality + '"][aria-pressed=true]')
      if (quality === 25) await page.screenshot({ path: shot + 'graphics-menu.png' })
      await click('[data-room-action=pause]')
      await click('[data-room-action=play]')
      await live()
      await cpu.send('Emulation.setCPUThrottlingRate', { rate })
      await page.waitForTimeout(1600)
      const result = await page.evaluate(async () => {
        const canvas = document.querySelector('#world')
        const stats = window.frameStats, calls = [], triangles = [], ms = []
        const frame = () => new Promise(requestAnimationFrame)
        const start = await frame()
        let last = start
        do {
          stats.calls = stats.triangles = 0
          const now = await frame()
          if (stats.calls) {
            calls.push(stats.calls)
            triangles.push(stats.triangles)
            ms.push(now - last)
            last = now
          }
          if (now - start > 7000) throw new Error('No active world frames')
        } while (last - start < 1800)
        const percentile = (values, p) => Math.round(values.sort((a, b) => a - b)[Math.floor(values.length * p)] * 10) / 10
        return { width: canvas.width, height: canvas.height, calls: percentile(calls, .5), triangles: percentile(triangles, .5),
          fps: Math.round(ms.length * 1000 / (last - start)), p95: percentile(ms, .95) }
      })
      console.log('graphics', quality, JSON.stringify(result))
      await cpu.send('Emulation.setCPUThrottlingRate', { rate: 1 })
      results.push(result)
      await page.screenshot({ path: shot + 'graphics-' + quality + '.png' })
    }
    const [minimal, low, high, back, again] = results
    if (rate === 1) assert.ok(minimal.width < low.width && again.width < back.width && low.width < high.width)
    assert.ok(minimal.triangles < low.triangles && again.triangles < back.triangles)
    assert.equal(matches.length, 1)
  }
  await page.keyboard.down('KeyC')
  await page.waitForTimeout(500)
  await page.keyboard.press('Tab')
  await page.waitForSelector('[data-mode=bag]')
  await page.keyboard.up('KeyC')
  // A visible panel alone could miss a deferred avatar stage that never
  // actually renders. These thumbnails are populated by stage.draw().
  await page.waitForFunction(() => {
    const icons = document.querySelectorAll('#online-panel canvas[data-mini]')
    return icons.length > 0 && [...icons].every(icon => icon.hasAttribute('data-ready'))
  })
  console.log('PASS inventory thumbnails drawn')
  await page.waitForTimeout(900)
  await page.screenshot({ path: shot + 'bag.png' })
  if (mobile && process.argv.includes('--rotate')) {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(1200)
    await page.screenshot({ path: shot + 'portrait-bag.png' })
    await page.setViewportSize({ width: 844, height: 390 })
    await page.waitForTimeout(900)
    await page.waitForSelector('[data-mode=bag]')
  }
  await page.keyboard.press('Tab')
  await live()
  await page.close()
  await freshPage()
  await page.goto(home)
  await page.getByText('重返对局', { exact: true }).waitFor()
  await page.screenshot({ path: shot + 'resume.png' })
  await page.getByText('重返对局', { exact: true }).click()
  await live()
  assert.equal(matches.length, 2)
  assert.equal(matches[1], matches[0])
  console.log('reopened same room', await page.locator('#weapon').textContent())
  await page.evaluate(() => {
    const gl = document.querySelector('#world').getContext('webgl2')
    window.ext = gl.getExtension('WEBGL_lose_context')
    window.ext.loseContext()
  })
  await page.waitForSelector('[data-mode=pause]')
  await page.waitForTimeout(500)
  await page.evaluate(() => window.ext.restoreContext())
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('画面已恢复'))
  if (mobile) await click('[data-room-action=play]')
  else await page.keyboard.press('Enter')
  await live()
  await page.waitForTimeout(1500)
  await page.screenshot({ path: shot + 'restored.png' })
  assert.equal(matches.length, 2)
  assert.deepEqual(errors, [])
  console.log('PASS context restored without reconnect')
  const session = await page.context().newCDPSession(page)
  if (traceInput) await page.evaluate(() => {
    // Observe only this test's Tab events. Never record names, ticket URLs
    // or inventory contents. A late input and a reclosed panel look alike
    // to waitForSelector(), so record both delivery and synchronous effects.
    const panel = document.getElementById('online-panel')
    const hud = document.getElementById('hud')
    const mode = () => panel.dataset.mode || (hud.hidden ? 'hidden' : 'play')
    const now = () => Math.round(performance.now())
    const log = (...args) => console.log('[bag]', now(), ...args)
    let before, arrival, count = 0
    window.addEventListener('keydown', e => {
      if (e.code !== 'Tab') return
      arrival = performance.now()
      before = mode()
    }, true)
    window.addEventListener('keydown', e => {
      if (e.code !== 'Tab') return
      const end = performance.now()
      const id = ++count
      // Both stamps use the document time origin. A listener in capture
      // runs before the game's document handler, the bubble listener after.
      // The next callback is not a GPU-complete or screen-paint timestamp.
      log('key', id, before, mode(), e.defaultPrevented, e.repeat,
        e.target.tagName, 'latency', Math.round(end - e.timeStamp),
        'queued', Math.round(arrival - e.timeStamp), 'handler', Math.round((end - arrival) * 10) / 10)
      requestAnimationFrame(() => log('next-callback', id, Math.round(performance.now() - end)))
    })
    const events = new MutationObserver(() => log('mode', mode()))
    events.observe(panel, { attributes: true, attributeFilter: ['data-mode'] })
    document.addEventListener('pointerlockchange', () => log('pointer', !!document.pointerLockElement, mode()))
  })
  for (let pass = 0; pass < 3; pass++) {
    for (let cycle = 0; cycle < 8; cycle++) {
      await page.keyboard.press('Tab')
      await page.waitForSelector('[data-mode=bag]', { timeout: timed(3000) })
      await page.waitForTimeout(155)
      await page.keyboard.press('Tab')
      await live()
      await page.waitForTimeout(150)
    }
    await session.send('HeapProfiler.collectGarbage')
    const heap = await session.send('Runtime.getHeapUsage')
    console.log(
      'bag cycles',
      8 * (pass + 1),
      'heap MB',
      Math.round(heap.usedSize / 1048576),
      'array buffers MB',
      Math.round(heap.backingStorageSize / 1048576),
    )
  }
  assert.equal(matches.length, 2)
  assert.deepEqual(errors, [])
  if (silence) {
    console.log('Testing silent socket')
    await page.evaluate(() => window.silenceRoom())
    await page.waitForFunction(() => window.silenceResult(), null, { timeout: timed(20000) })
    await live()
    const result = await page.evaluate(() => window.silenceResult())
    assert.ok(result.dropped > 0)
    assert.equal(matches.length, 3)
    assert.equal(matches[2], matches[0])
    assert.deepEqual(errors, [])
    console.log('PASS silent socket rejoined same room once', JSON.stringify(result))
  }
} catch (e) {
  if (!page?.isClosed()) await page?.screenshot({ path: shot + 'failure.png' }).catch(() => {})
  if (!page?.isClosed())
    console.log(
      (
        await page
          ?.locator('body')
          .innerText()
          .catch(() => '')
      )?.slice(-450),
    )
  throw e
} finally {
  await browser?.close()
  host.closeAllConnections()
  host.close()
  await web.close()
  rmSync(dataDir, { recursive: true, force: true })
}
