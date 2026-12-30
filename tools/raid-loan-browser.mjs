// Exercise the actual packaged client, app.mjs and a disposable local account.
// No game or account API is mocked. Seed only our new account before opening its lobby.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright-core'
import { openProfiles } from '../server/profiles.js'
import { buyQuote } from '../src/exchange.js'

const dist = resolve(process.argv[2] || 'output/online')
const rounds = Number(process.env.QA_MENU_ROUNDS ?? 1)
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 5)
const out = 'output/online-test/loan'
await mkdir(out, { recursive: true })
const home = await mkdtemp(join(tmpdir(), 'loan-release-'))
const data = join(home, 'fresh')
const proc = spawn(process.execPath, ['app.mjs'], {
  cwd: dist,
  env: { PATH: process.env.PATH, HOME: home, PORT: '0', SPILLWAY_HOST: '127.0.0.1', SPILLWAY_DATA: data },
  stdio: ['ignore', 'pipe', 'inherit'],
})
const stopped = once(proc, 'exit')
let browser
try {
  let origin
  for await (const line of createInterface({ input: proc.stdout })) {
    if (!line.includes('行动大厅')) continue
    origin = new URL(line.split(' ').at(-1)).origin
    break
  }
  assert.ok(origin)
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  const software = process.env.SOFTWARE_GL === '1'
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    args: ['--no-proxy-server', ...(software ? ['--enable-unsafe-swiftshader'] : [])],
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(software ? 125000 : 50000)
  const errors = []
  const start = performance.now()
  const mark = label => console.log(String(Math.round(performance.now() - start)) + ' ms', label)
  let connections = 0
  page.on('websocket', () => connections++)
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname)
  })
  if (software) await page.addInitScript(() =>
    localStorage.setItem('spillway17.display.v1', JSON.stringify({ quality: 25 })))
  async function api(route, data = {}, http = page.request) {
    const res = await http.post(origin + '/api/' + route, { headers: { Origin: origin }, data })
    assert.equal(res.status(), 200, route)
    return res.json()
  }
  const { user, key } = await api('register', { name: '雨岸' })
  const db = openProfiles(join(data, 'players.sqlite'))
  let opening
  try {
    opening = db.visit(user.id, q => {
      q.credits = 950
      q.gear.weapon = 0
      q.gearUids = {}
    }).profile
  } finally {
    db.close()
  }
  const price = buyQuote(opening, 'modsidearm1').cost
  assert.ok(price > opening.credits)
  console.log('未配枪，余额', opening.credits, '当期手枪报价', price)
  const click = selector => page.locator(selector + ':visible').first().click()
  const shot = name => page.screenshot({ path: join(out, name + '.png') })
  page.on('console', msg => {
    if (msg.text().startsWith('[menu] ')) mark(msg.text())
  })
  await page.addInitScript(() => {
    // Observe when the browser actually delivers the menu actions. Do
    // not log general keystrokes, account data or room addresses.
    document.addEventListener('click', event => {
      const action = event.target.closest('[data-room-action]')?.dataset.roomAction
      if (action === 'abandon' || action === 'confirm' || action === 'cancel')
        console.log('[menu] ' + action + ' queue=' + Math.round(performance.now() - event.timeStamp))
    }, true)
  })
  await page.goto(origin)
  await click('[data-lobby=kit]')
  const hint = page.locator('.bf-weapon-hint')
  assert.match(await hint.innerText(), /可借手枪/)
  await shot('briefing')
  console.log('确认配装前', await hint.innerText())
  await click('[data-fit=acceptKit]')
  if (await page.locator('[data-fit=confirm]').first().isVisible()) await click('[data-fit=confirm]')
  if (process.env.QA_ENTRY !== undefined) {
    const entry = process.env.QA_ENTRY
    assert.match(entry, /^[0-9]$/)
    await click('[data-lobby=entries]')
    await click('.ep-list [data-lobby=entryPick][data-index="' + entry + '"]')
    await click('.ep [data-lobby=confirm]')
    console.log('指定入口', entry)
  }
  await click('[data-lobby=start]')
  await page.waitForURL('**/*?play#match=*')
  await page.waitForFunction(() => window.ready && !document.querySelector('#hud').hidden &&
    document.querySelector('#weapon').textContent)
  const weapon = await page.locator('#weapon').innerText()
  console.log('局内武器', weapon)
  assert.match(weapon, /Glock 17/i)
  await shot('issued')
  mark('打开行动菜单')
  await page.keyboard.press('p')
  for (let i = 1; i <= rounds; i++) {
    await click('[data-room-action=abandon]')
    if (i < rounds) await click('[data-room-action=cancel]')
  }
  mark('开始点击确认')
  await click('[data-room-action=confirm]')
  const results = page.locator('.rp-results')
  await results.waitFor()
  mark('战报出现')
  assert.match(await results.innerText(), /已放弃行动/)
  assert.match(await results.locator('.rp-net').innerText(), /估算净收益 0/)
  await shot('returned')
  assert.equal(connections, 1)
  await click('[data-room-action=lobby]')
  await page.locator('[data-lobby=kit]').first().waitFor()
  const { profile } = await api('state')
  assert.equal(profile.runs, 1)
  assert.equal(profile.credits, opening.credits)
  assert.equal(profile.gear.weapon, 0)
  assert.equal(profile.gear.sidearm, 0)
  assert.deepEqual(profile.stash, opening.stash)
  assert.ok(!profile.pending)
  const fresh = await browser.newContext()
  const latest = await api('login', { key }, fresh.request)
  assert.equal(latest.user.id, user.id)
  assert.equal(latest.profile.runs, 1)
  assert.equal(latest.profile.gear.sidearm, 0)
  assert.deepEqual(latest.profile.stash, opening.stash)
  assert.equal(latest.profile.credits, opening.credits)
  await fresh.close()
  assert.deepEqual(errors, [])
  console.log('PASS 一次连接，一次结算，重登后仓库未增加借枪，余额', profile.credits)
} finally {
  await browser?.close()
  proc.kill('SIGTERM')
  await stopped
  await rm(home, { recursive: true, force: true })
}
