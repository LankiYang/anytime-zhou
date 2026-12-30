import '../src/online/deviceAssets.js'
import { graphicsProfile } from '../src/device.js'
import { loadProfile } from '../src/application/profile.js'
import { loadAssets, engine } from '../src/render.js'
import { createWorld } from '../src/world.js'
import { Raid } from '../src/raid.js'
import { entries } from '../src/content/maps/index.js'

const now = () => performance.now()
const f = x => +x.toFixed(3)
const percentile = (values, p) => values.sort((a,b)=>a-b)[Math.floor(values.length * p)]
const median = values => percentile(values, .5)
window.setupScene = async ({ quality, frames, countOnly, detail, capture, pan, passes, startFrame }) => {
  const { profile } = loadProfile()
  profile.settings.quality = quality
  const start = now()
  await loadAssets(()=>{})
  const loaded = now()
  const canvas = document.querySelector('#world')
  const render = engine(canvas, quality)
  const { renderer, scene } = render
  const gl = renderer.getContext()
  const world = createWorld(scene)
  const constructed = now()
  const raid = new Raid(render, world, profile, {}, ()=>{})
  const ready = now()
  renderer.info.autoReset = false
  const pixel = new Uint8Array(4)
  let groups, pass
  if (passes && !countOnly) {
    const original = renderer.render.bind(renderer)
    renderer.render = (root, camera) => {
      const t=now()
      original(root, camera)
      if (pass) {
        const fb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null)
        gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel)
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,fb)
        pass.push([root===scene ? 'world' : root===render.arms ? 'arms' : 'fx',f(now()-t)])
      }
    }
  }
  if (detail) {
    const original = renderer.renderBufferDirect.bind(renderer)
    renderer.renderBufferDirect = (...args) => {
      const [camera, root, geometry, material, object] = args
      if (groups) {
        const path = []
        let n=object
        while (n.parent) {
          path.unshift(n.parent.children.indexOf(n))
          n=n.parent
        }
        const cat = n===scene ? (path[0]+(path[0]===8 ? '/'+path[1] : '')) : n===render.arms ? 'arms' : 'post'
        const key = [cat,geometry.type,material.type,object.isInstancedMesh?'instance':'',material.isMeshDepthMaterial?'shadow':''].join(' ')
        const record = groups[key] ??= { calls:0, triangles:0, max:0 }
        const tris = Math.floor(Math.min(geometry.drawRange.count,geometry.index?.count??geometry.attributes.position.count)/3) *
          (object.isInstancedMesh ? object.count : (geometry.instanceCount??1))
        record.triangles += tris
        record.max = Math.max(record.max,tris)
        record.calls++
      }
      original(...args)
    }
  }
  if (countOnly) for (const name of ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced']) gl[name]=()=>{}
  const submissions = []
  const prepare = scene.onBeforeRender
  scene.onBeforeRender = (...args) => {
    const t=now()
    prepare(...args)
    submissions.push(now()-t)
  }
  // Yield only after synchronization, outside the timed portion. A paired
  // benchmark runs one pose on both pages before moving to the next pose.
  window.framesAt = async function* (index) {
    const entry = entries[index]
    Object.assign(raid.p,{x:entry.x,z:entry.z,y:entry.y||0,yaw:entry.yaw,pitch:entry.pitch||0})
    raid.eyeHeight = raid.p.y
    const durations=[], updates=[], calls=[], triangles=[]
    let image, firstMs
    for (let i=-2;i<frames;i++) {
      renderer.info.reset()
      const t=now()
      if (!i) submissions.length=0
      raid.time=2
      if (pan) {
        const frame = i + startFrame
        raid.p.yaw = entry.yaw + 0.5 * Math.sin(frame * 0.068)
        raid.p.x = entry.x + 2 * Math.sin(frame * 0.031)
        raid.time+=frame/60
      }
      raid.camera(1/60)
      raid.frame(1/60)
      const draw=now()
      if (detail && i===frames-1) groups = {}
      if (passes && i===frames-1) pass=[]
      render.draw()
      if (!countOnly) gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel)
      const dt = now()-t
      if (i===-2) firstMs=f(dt)
      if (i>=0) {
        updates.push(draw-t)
        durations.push(dt)
        calls.push(renderer.info.render.calls)
        triangles.push(renderer.info.render.triangles)
      }
      if (i===frames-1 && capture && !countOnly) image=canvas.toDataURL().split(',')[1]
      await new Promise(requestAnimationFrame)
      yield
    }
    if (gl.isContextLost()) throw Error('WebGL context lost')
    const breakdown=groups && Object.entries(groups).sort((a,b)=>b[1].triangles-a[1].triangles)
    groups=null
    // percentile() sorts in place. Save the original frame order first.
    const times = durations.map(f)
    return {
      index, name:entry.name, calls:median(calls), triangles:median(triangles),
      ...(!countOnly && {firstMs,medianMs:f(median(durations)),updateMs:f(median(updates)),times}),
      // This timer covers only CPU preparation of the static scene. The
      // count-only draw time includes CPU command submission but no GPU draw.
      submissionMs: f(median(submissions)), submissionP95: f(percentile(submissions, .95)),
      ...(countOnly && { cpuMs: f(median(durations)), cpuP95: f(percentile(durations,.95)) }),
      pass, breakdown, image,
    }
  }
  window.sceneAt = async index => {
    const run = window.framesAt(index)
    let step
    do step = await run.next()
    while (!step.done)
    return step.value
  }
  const ext=gl.getExtension('WEBGL_debug_renderer_info')
  return {
    renderer:ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
    profile:graphicsProfile.tier,quality,width:canvas.width,height:canvas.height,
    frames,countOnly,loadMs:f(loaded-start),worldMs:f(constructed-loaded),raidMs:f(ready-constructed),
  }
}
