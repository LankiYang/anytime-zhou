// Repeatable in-engine camera sweep. Uses the production asset variants from npm run build.
// The harness is bundled separately and is never reachable from a published client.
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'

const root = 'output/toy'
const bundle = (await readdir(root)).find(name => /^game-\w+\.js$/.test(name))
const header = (await readFile(join(root, bundle), 'utf8')).split('\n', 1)[0]
if (!header.includes('globalThis.spillwayAssets=')) throw Error('请先运行 npm run build')
const options = {
  quality: Number(process.env.QUALITY || 100),
  points: (process.env.ENTRIES || '0,3,8,9').split(',').map(Number),
  frames: Number(process.env.FRAMES || 6),
  capture: process.env.CAPTURE,
  // A count-only pass gathers submissions, not GPU or frame timing.
  countOnly: process.argv.includes('--counts'),
  detail: process.argv.includes('--detail'),
  pan: process.argv.includes('--pan'),
  startFrame: Number(process.env.START_FRAME || 0),
  passes: process.argv.includes('--passes'),
  mobile: process.argv.includes('--mobile'),
}
// Both checkouts run this exact harness with the same published assets.
// Only the imported game modules differ. Compare trusted local sources.
const baseline = process.env.COMPARE_ROOT
if (baseline) assert.ok(!process.env.PROFILE && !options.passes && !options.countOnly,
  '同机逐帧对照需要正常绘制，不能与单独性能采样合用')
const inventory = process.argv.includes('--inventory')
if (inventory) assert.ok(options.capture && !options.pan && !options.passes && !options.countOnly,
  '背包装备对照需要 CAPTURE 目录，不能与转向或统计模式合用')
const viewFile = inventory ? 'scene-inventory.js' : 'scene-view.js'
const source = await readFile(join('tools', viewFile), 'utf8')
async function compile(dir) {
  const bundle = await build({
    stdin: { contents: source, sourcefile: viewFile, resolveDir: resolve(dir, 'tools') },
    bundle: true, minify: !process.env.PROFILE, target: 'chrome110', write: false, banner: { js: header },
  })
  return bundle.outputFiles[0].contents
}
const js = await compile('.')
const previous = baseline && await compile(baseline)
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (path === '/') {
    res.writeHead(200, {'Content-Type':'text/html'})
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><body style="margin:0"><canvas id="world"></canvas><script src="/bench.js' + (url.search === '?before' ? '?before' : '') + '"></script></body>')
  } else if (path === '/bench.js') {
    res.writeHead(200, {'Content-Type':'text/javascript'})
    res.end(previous && url.search === '?before' ? previous : js)
  } else if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path)) {
    createReadStream(join(root,path)).on('error',()=>{ res.writeHead(404); res.end() }).pipe(res)
  } else { res.writeHead(404); res.end() }
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
let browser
try {
  if (options.capture) await mkdir(options.capture,{recursive:true})
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'}),
    headless:true, args: ['--disable-background-timer-throttling', '--no-proxy-server',
      ...(process.env.SOFTWARE_GL ? ['--enable-unsafe-swiftshader'] : [])],
  })
  const errors = []
  async function open(query = '') {
    const page = await browser.newPage({
      ...(options.mobile && {isMobile:true,hasTouch:true,userAgent:'Android Mobile'}),
      viewport:{ width:Number(process.env.WIDTH||1280),height:Number(process.env.HEIGHT||720) },
    })
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)})
    page.on('console',msg=>{if (msg.type()==='error') console.error(msg.text().slice(0,300))})
    await page.addInitScript(({quality,mobile}) => {
      localStorage.setItem('spillway17.display.v1' + (mobile ? '.touch' : ''), JSON.stringify({quality}))
    }, {quality: options.quality, mobile: options.mobile})
    await page.goto('http://127.0.0.1:'+server.address().port+'/'+query)
    return page
  }
  const page = await open()
  let cdp
  if (process.env.PROFILE) {
    cdp = await page.context().newCDPSession(page)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.start')
  }
  const summary = await page.evaluate(opts=>window.setupScene(opts), options)
  const scenes = []
  const reference = baseline && await open('?before')
  const comparison = reference && await reference.evaluate(opts=>window.setupScene(opts), options)
  if (comparison) {
    for (const key of ['renderer','profile','quality','width','height'])
      assert.equal(comparison[key],summary[key],key)
    comparison.scenes = []
  }
  async function save(result, side) {
    if (result.image) {
      const dir = join(options.capture, side)
      await mkdir(dir,{recursive:true})
      await writeFile(join(dir,'q'+options.quality+'-'+result.index+'.png'), Buffer.from(result.image,'base64'))
      delete result.image
    }
    console.error(side, result.index, result.name, result.calls, result.triangles, result.medianMs || '')
    return result
  }
  async function captureInventory(view, index, side) {
    const { images, ...stats } = await view.evaluate(i => window.inventoryAt(i), index)
    const dir = join(options.capture, side)
    await mkdir(dir, { recursive: true })
    for (const [key, data] of Object.entries(images)) {
      assert.match(key, /^(avatar|\d+-[a-zA-Z]+)$/)
      await writeFile(join(dir, 'q' + options.quality + '-' + index + '-' + key + '.png'), Buffer.from(data, 'base64'))
    }
    return stats
  }
  const points = inventory ? Array.from({ length: summary.variants }, (_, i) => i) : options.points
  for (const point of points) {
    if (inventory) {
      if (reference) comparison.scenes.push(await captureInventory(reference, point, 'before'))
      scenes.push(await captureInventory(page, point, reference ? 'after' : ''))
      continue
    }
    if (!reference) {
      scenes.push(await save(await page.evaluate(index=>window.sceneAt(index),point), ''))
      continue
    }
    const pages = [reference, page]
    for (const view of pages)
      await view.evaluate(index => { window.run = window.framesAt(index) }, point)
    // Two warmup frames. Reverse which revision renders first on every
    // sample, keeping shaders and scene resources resident on both pages.
    for (let i = -2; i < options.frames; i++) {
      for (let j = 0; j < 2; j++) {
        const done = await pages[(i + j) & 1].evaluate(async () => (await window.run.next()).done)
        assert.equal(done, false)
      }
    }
    for (const view of pages) {
      const { done, value } = await view.evaluate(() => window.run.next())
      assert.ok(done)
      if (view === reference) comparison.scenes.push(await save(value, 'before'))
      else scenes.push(await save(value, 'after'))
    }
  }
  if (cdp) {
    const { profile } = await cdp.send('Profiler.stop')
    await writeFile(process.env.PROFILE, JSON.stringify(profile))
  }
  if (errors.length) throw Error(errors.join('; '))
  console.log(JSON.stringify({ ...summary, scenes, comparison }, null, 2))
} finally {
  await browser?.close()
  server.close()
}
