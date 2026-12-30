// Use the real published hashes, HTTP cache headers, Brotli responses and
// game decoders. Do not intercept browser requests: that disables its cache.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createStatic } from '../server/webStatic.js'
import { mapFiles } from '../src/sceneFiles.js'

const root = 'output/online/public'
const filename = (await readdir(root)).find(name => /^game-\w+\.js$/.test(name))
const header = (await readFile(root + '/' + filename, 'utf8')).split('\n', 1)[0]
assert.ok(header.includes('globalThis.spillwayAssets='), '请先运行 npm run build')
const script = (await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import './src/online/deviceAssets.js'
    import { queuePreload, bindPreload } from './src/online/preload.js'
    import { loadAssets } from './src/render.js'
    import { Mixer } from './src/audio.js'
    bindPreload(document.querySelector('button'), console.log)
    window.readAssets = async lobbyOnly => {
      await Promise.all([loadAssets(()=>{}, !lobbyOnly, {lobbyOnly}), new Mixer().preload()])
    }
    window.readySeat = () => queuePreload(true)
  ` },
  bundle: true, write: false, format: 'iife', banner: { js: header },
})).outputFiles[0].contents

const ephemeral = process.argv.includes('--ephemeral')
const limitKiB = Number(process.env.ASSET_KIB ?? 4096)
const serve = createStatic(root, limitKiB)
const transfers = []
const server = createServer((req, res) => {
  if (req.url === '/lobby' || req.url === '/battle') {
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><link rel="icon" href="data:,"><button></button><script src="/qa.js"></script>')
  } else if (req.url === '/qa.js') {
    res.setHeader('Content-Type', 'text/javascript')
    res.end(script)
  } else {
    if (req.url.startsWith('/assets/')) res.once('finish', () => {
      transfers.push({ url: req.url, status: res.statusCode, bytes: Number(res.getHeader('content-length') ?? 0) })
    })
    if (!serve(req, res)) { res.writeHead(404); res.end() }
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
let context
async function measure(prefetch) {
  // Empty profile path creates an isolated temporary disk cache for each run.
  const options = { headless: true, ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) }
  context = ephemeral ? await chromium.launch(options) : await chromium.launchPersistentContext('', options)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  // Pin the network hint; the actual shared downstream limit is imposed
  // independently in createStatic, including concurrent client requests.
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection',
    {value: { type: 'wifi', downlink: 10, effectiveType: '4g', rtt: 20 }}))
  const stages = {}
  const urls = []
  async function stage(name, action) {
    const start = performance.now()
    await action()
    const files = transfers.splice(0)
    for (const { url, status } of files) {
      assert.equal(status, 200, url)
      // A constrained memory-only cache can evict large lobby files in
      // both cases. The multiset comparison below still catches extra bytes.
      if (!ephemeral) assert.ok(!urls.includes(url), '重复下载 ' + url)
      urls.push(url)
    }
    stages[name] = { ms: Math.round(performance.now() - start), requests: files.length,
      bytes: files.reduce((n, f) => n + f.bytes, 0) }
  }
  await page.goto(origin + '/lobby')
  await stage('lobby', () => page.evaluate(() => readAssets(true)))
  if (prefetch) {
    await stage('queue', () => page.evaluate(() => readySeat()))
    assert.equal(stages.queue.requests, mapFiles.length)
    assert.match(await page.locator('button').textContent(), /地图已预载/)
  }
  await page.goto(origin + '/battle')
  await stage('battle', () => page.evaluate(() => readAssets(false)))
  assert.deepEqual(errors, [])
  await context.close()
  return { stages, urls: urls.sort() }
}
try {
  const cold = await measure(false)
  const warm = await measure(true)
  assert.deepEqual(cold.urls, warm.urls)
  if (!ephemeral) assert.equal(warm.stages.battle.requests, 0)
  assert.equal(cold.stages.battle.requests - warm.stages.battle.requests, mapFiles.length)
  assert.equal(cold.stages.battle.bytes - warm.stages.battle.bytes, warm.stages.queue.bytes)
  console.log(JSON.stringify({ limitKiB, ephemeral, cold: cold.stages, warm: warm.stages }, null, 2))
} finally {
  await context?.close()
  server.close()
}
