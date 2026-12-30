// UI integration with real, stepped local rooms. Inline the same template,
// styles and panels as the game, leaving out the 3D scene and external I/O.
// Use raid-recovery-browser for the combined WebGL and WebSocket test.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { loadProfile } from '../src/application/profile.js'
import { outfit } from '../src/kit.js'
import { buyQuote } from '../src/exchange.js'
import { metrics } from '../src/fitting/data.js'
import { briefing, briefingFooter } from '../src/fitting/briefing.js'
import { shortRaid, visible } from '../test/fixtures/raidLoop.js'
import { EXIT_SECONDS, TICK_HZ } from '../src/simulation/timing.js'

const out = 'output/online-test/raid-loop'
await mkdir(out, { recursive: true })
const template = await readFile('index.html', 'utf8')
const styles = [...template.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1])
const css = (await Promise.all(styles.map(p => readFile(p, 'utf8')))).join('\n')
const body = template.slice(0, template.indexOf('<div id="loading">'))
  .replace(/<link rel="stylesheet"[^>]+>/g, '') + '<script src="/panels.js"></script></body></html>'
const bundle = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import { createPanels } from './src/online/panels.js'
    import { applyDevice } from './src/online/controls.js'
    document.getElementById('hud').hidden = true
    window.events = []
    window.activate = applyDevice
    let seq = 0
    const panel = createPanels(document.getElementById('online-panel'), {
      returnToExit(id) { window.exitHint = id },
      send(type, fields) { window.events.push({type, fields}); return ++seq },
    })
    window.actionMenu = frame => panel.show('pause', frame, {
      count: 1, frames: { count: 180, p95: 27, longest: 819, queued: 3 },
      latency: { rtt: 46, jitter: 12 },
    })
    window.present = (frame, device) => {
      applyDevice(device)
      seq = frame.received
      panel.show(frame.finished ? 'result' : 'bag', frame,
        { persistent: true, playerName: '峡谷测试员' })
    }
  ` },
  bundle: true, write: false, format: 'iife',
})
const errors = []
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' })
try {
  const screens = [[1440, 810, 'desktop'], [844, 390, 'mobile'], [390, 844, 'mobile']]
  if (process.argv.includes('--small'))
    screens.push([667, 375, 'mobile'], [360, 740, 'mobile'], [320, 568, 'mobile'], [568, 320, 'mobile'])
  for (const [width, height, device] of screens) {
    const touch = device === 'mobile'
    const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch })
    page.setDefaultTimeout(30000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      if (path === '/panels.js')
        return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: bundle.outputFiles[0].text })
      if (/^\/assets\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp)$/.test(path))
        return route.fulfill({ path: '.' + path })
      return route.abort()
    })
    await page.goto('http://room.test/', { waitUntil: 'domcontentloaded' })
    await page.addStyleTag({ content: css })
    const show = async frame => page.evaluate(([s, mode]) => window.present(s, mode), [frame, device])
    const shot = label => page.screenshot({ path: out + '/' + width + '-' + label + '.png', animations: 'disabled' })
    const visibleControl = async selector => {
      const el = page.locator(selector).first()
      await el.waitFor({ state: 'visible' })
      const rect = await el.boundingBox()
      assert.ok(rect.x >= -1 && rect.y >= -1 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= height + 1,
        width + ' ' + selector + ' ' + JSON.stringify(rect))
      return el
    }
    // Playwright scrolls a clipped control into view before a tap. Check the
    // actual hit area first so the second action isn't below the fold.
    const readyToTap = async control => {
      const blocked = await control.evaluate(el => {
        const { left, right, top, bottom } = el.getBoundingClientRect()
        const x = (left + right) / 2
        return [top + 2, (top + bottom) / 2, bottom - 2].find(y =>
          !el.contains(document.elementFromPoint(x, y)))
      })
      assert.equal(blocked, undefined, width + ' ' + await control.innerText() + ' 被遮挡，y=' + blocked)
    }
    // A first loss can leave the player unarmed. Check the actual
    // briefing at the two sides of the current supplier's price.
    const profile = loadProfile().profile
    profile.gear.weapon = 0
    profile.gearUids = {}
    const retail = buyQuote(profile, 'modsidearm1').cost
    for (const credits of [retail - 1, retail]) {
      profile.credits = credits
      const ctx = { q: profile, ui: {}, briefing: true, ...metrics(profile, outfit(profile)) }
      const html = briefing(ctx) + briefingFooter(ctx)
      await page.evaluate(([view, mode]) => {
        window.activate(mode)
        const root = document.getElementById('ops')
        root.hidden = false
        root.className = 'sw-lobby'
        root.dataset.sw = 'kit'
        root.dataset.fitting = 'briefing'
        root.innerHTML = '<main class="ft-page"><div class="ft-layout">' + view + '</div></main>'
      }, [html, device])
      const hint = await visibleControl('.bf-check [role=status]')
      assert.ok(await hint.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 12))
      await readyToTap(hint)
      assert.match(await hint.innerText(), credits < retail ? /可借手枪/ : /未装备枪械/)
      const left = await page.locator('.bf-left').boundingBox()
      const right = await page.locator('.bf-right').boundingBox()
      assert.ok(left.x + left.width < right.x, width + ' 配装栏不能重叠')
      assert.ok(await page.locator('.bf-pocket').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      if (width < height) assert.ok((await page.locator('[data-fit=acceptKit]').boundingBox()).height >= 38)
      for (const selector of ['[data-fit=acceptKit]', '[data-fit=plans]', '.bf-pocket',
        '[data-fit=inspect][data-slot=pack]', '[data-fit=inspect][data-slot=sidearm]'])
        await readyToTap(await visibleControl(selector))
      if (credits < retail) await shot('loan')
    }
    await page.evaluate(() => {
      const root = document.getElementById('ops')
      root.hidden = true
      root.replaceChildren()
      root.className = ''
      delete root.dataset.fitting
      delete root.dataset.sw
    })
    const { start, step, room } = shortRaid({ exit: true })
    const player = start()
    assert.equal(player.send('open', { box: 'supply' }), 'queued')
    step(1)
    await show(player.read())
    await page.evaluate(frame => window.actionMenu(frame), player.read())
    assert.match(await (await visibleControl('.rp-performance')).innerText(), /近 180 帧.*27 ms.*819 ms.*显卡排队 3 次.*46 ms.*12 ms/s)
    for (const action of ['play', 'settings', 'reconnect', 'abandon'])
      await visibleControl('[data-room-action="' + action + '"]')
    await shot('pause')
    await show(player.read())
    assert.ok(await page.locator('.rp-discovery').isHidden())
    step(120)
    const full = player.read()
    await show(full)
    const find = page.locator('.rp-discovery')
    assert.match(await find.innerText(), /高价值.*18,600/s)
    await shot('loot')
    const button = await visibleControl('[data-room-action="all"]')
    if (touch) await button.tap()
    else await button.click()
    const requests = await page.evaluate(() => window.events.splice(0))
    assert.deepEqual(requests, [{ type: 'gather', fields: visible(full) }])
    assert.equal(player.send(requests[0].type, requests[0].fields), 'queued')
    step()
    const after = player.read()
    await show(after)
    assert.match(await page.locator('[data-rp="hint"]').innerText(), /已收取 4 件物资.*29,680/)
    assert.equal(after.self.haul.cash, 7400)
    assert.ok(await find.isHidden(), '容器里的高价值物资取走后应清掉旧提示')
    const protect = await visibleControl('[data-action="secure"]')
    const reload = await visibleControl('[data-action="use"]')
    assert.match(await page.locator('.rp-after').innerText(), /加密硬盘.*失利仍保留.*奖金不变.*1 级 → 3 级弹/s)
    assert.ok(await page.locator('.rp-after').evaluate(e => e.scrollWidth <= e.clientWidth + 1))
    await readyToTap(protect)
    await readyToTap(reload)
    await shot('packed')
    if (touch) {
      const next = await visibleControl('.rp-goal')
      assert.match(await next.innerText(), /带出奖升至 2,200.*再搜 1 箱 · 估值差 5,320/s)
      assert.ok(await next.evaluate(el => el.scrollWidth <= el.clientWidth && el.parentElement.scrollHeight <= el.parentElement.clientHeight + 1))
      await page.locator('[data-room-action="pick"][data-key="bag"]').first().tap()
      assert.ok(await next.isHidden())
      await visibleControl('[data-room-action="secure"]')
    }
    step(EXIT_SECONDS * TICK_HZ - room.tick)
    await show(player.read())
    assert.ok(await page.locator('.rp-header').evaluate(header =>
      header.scrollWidth <= header.clientWidth && [...header.querySelectorAll('b, strong')].every(el =>
        el.clientHeight <= 1.6 * parseFloat(getComputedStyle(el).fontSize))), width + ' 战报标题应保持在一行')
    await shot('exit')
    const report = page.locator('.rp-results')
    assert.match(await report.innerText(), /撤离成功.*带出奖励.*合约.*29,680.*7,400/s)
    assert.match(await report.locator('.rp-net').innerText(), /估算净收益 \+37,080.*自带消耗与损失 0/s)
    assert.match(await report.locator('.rp-next').innerText(), /清理管廊.*击败 2 名对手.*12,500/)
    assert.equal(await report.locator('.rp-found').count(), 4)
    await visibleControl('[data-room-action="lobby"]')
    await visibleControl('[data-room-action="kit"]')
    assert.ok(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const loss = shortRaid(), other = loss.start()
    other.send('open', { box: 'supply' })
    loss.step(121)
    await page.reload()
    await page.addStyleTag({ content: css })
    await show(other.read())
    const operate = async (element, type) => {
      if (touch) await element.tap()
      else await element.click()
      const events = await page.evaluate(() => window.events.splice(0))
      assert.equal(events.length, 1)
      assert.equal(events[0].type, type)
      assert.equal(other.send(type, events[0].fields), 'queued')
      loss.step()
      const frame = other.read()
      assert.equal(frame.receipts.at(-1).code, 'ok')
      await show(frame)
      return frame.self
    }
    await operate(button, 'gather')
    const before = await reload.boundingBox()
    const safe = await operate(protect, 'secure')
    assert.deepEqual(safe.secured, ['drive'])
    assert.equal(safe.haul.cash, 7400)
    assert.ok(await protect.isDisabled())
    assert.ok(Math.abs(before.y - (await reload.boundingBox()).y) < 1, '保护物资后换弹按钮不能跳到手指下')
    assert.match(await page.locator('.rp-after').innerText(), /撤离奖金 −900/)
    await readyToTap(reload)
    await shot('choice')
    const used = await operate(reload, 'use')
    assert.equal(used.haul.cash, 6500)
    assert.ok(used.reload > 0)
    assert.ok(await reload.isDisabled())
    await page.evaluate(s => window.actionMenu(s), other.read())
    const hint = await visibleControl('[data-room-action="returnExit"]')
    assert.match(await page.locator('.rp-return').innerText(), /9,080.*6,500.*直线/s)
    await shot('return')
    const exitId = await hint.getAttribute('data-exit')
    const abandon = await visibleControl('[data-room-action="abandon"]')
    if (touch) await abandon.tap()
    else await abandon.click()
    await visibleControl('[data-room-action="confirm"]')
    await visibleControl('[data-room-action="cancel"]')
    await visibleControl('[data-room-action="returnExit"]')
    if (touch) await hint.tap()
    else await hint.click()
    assert.equal(await page.evaluate(() => window.exitHint), exitId)
    other.send('abandon')
    loss.step()
    await show(other.read())
    await shot('loss')
    assert.match(await report.innerText(), /未带出.*6,480.*安全箱新获估值.*18,600/s)
    assert.equal(await report.locator('.rp-next').count(), 0)
    assert.match(await report.locator('.rp-net').innerText(), /估算净收益 \+16,000.*自带消耗与损失 2,600/s)
    assert.equal(await report.locator('.rp-found').count(), 1)
    await visibleControl('[data-room-action="lobby"]')
    await page.close()
    console.log(width + '×' + height, '借枪与选配提示、揭晓、整批收取、成功撤离、即时保护、拆盒换弹与失利保留通过')
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
