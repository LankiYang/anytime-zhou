// Repeatable in-engine camera sweep. Uses the production asset variants from npm run build.
// The harness is bundled separately and is never reachable from a published client.
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
const js = (await build({
  entryPoints: ['tools/scene-view.js'], bundle: true, minify: !process.env.PROFILE, target: 'chrome110',
  write: false, banner: { js: header },
})).outputFiles[0].contents
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  if (path === '/') {
    res.writeHead(200, {'Content-Type':'text/html'})
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><body style="margin:0"><canvas id="world"></canvas><script src="/bench.js"></script></body>')
  } else if (path === '/bench.js') {
    res.writeHead(200, {'Content-Type':'text/javascript'})
    res.end(js)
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
  const page = await browser.newPage({...(options.mobile && {isMobile:true,hasTouch:true,userAgent:'Android Mobile'}),viewport:{ width:Number(process.env.WIDTH||1280),height:Number(process.env.HEIGHT||720) }})
  const errors = []
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)})
  page.on('console',msg=>{if (msg.type()==='error') console.error(msg.text().slice(0,300))})
  await page.addInitScript(({quality,mobile}) => {
    localStorage.setItem('spillway17.display.v1' + (mobile ? '.touch' : ''), JSON.stringify({quality}))
  }, {quality: options.quality, mobile: options.mobile})
  await page.goto('http://127.0.0.1:'+server.address().port)
  let cdp
  if (process.env.PROFILE) {
    cdp = await page.context().newCDPSession(page)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.start')
  }
  const summary = await page.evaluate(opts=>window.setupScene(opts), options)
  const scenes = []
  for (const point of options.points) {
    const result = await page.evaluate(index=>window.sceneAt(index),point)
    if (result.image) {
      await writeFile(join(options.capture,'q'+options.quality+'-'+point+'.png'), Buffer.from(result.image,'base64'))
      delete result.image
    }
    scenes.push(result)
    console.error(point, result.name, result.calls, result.triangles, result.medianMs || '')
  }
  if (cdp) {
    const { profile } = await cdp.send('Profiler.stop')
    await writeFile(process.env.PROFILE, JSON.stringify(profile))
  }
  if (errors.length) throw Error(errors.join('; '))
  console.log(JSON.stringify({ ...summary, scenes }, null, 2))
} finally {
  await browser?.close()
  server.close()
}
