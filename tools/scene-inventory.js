// Run through real gear swaps on the same stage. Read back immediately
// after draw, before the browser clears the WebGL drawing buffer.
import '../src/online/deviceAssets.js'
import { graphicsProfile } from '../src/device.js'
import { loadProfile } from '../src/application/profile.js'
import { loadAssets, engine } from '../src/render.js'
import { createPeers } from '../src/online/peers.js'
import { createStage } from '../src/stage.js'
import { newPlayer } from '../src/simulation/player.js'
import { equipment, weaponArt } from '../src/online/inventoryView.js'
import { appearanceOf } from '../src/kit.js'

window.setupScene = async ({ quality }) => {
  const { profile } = loadProfile()
  profile.settings.quality = quality
  await loadAssets(() => {})
  const canvas = document.getElementById('world')
  const render = engine(canvas, quality)
  const gl = render.renderer.getContext()
  // The live client prepares peers before the first inventory opening.
  const peers = createPeers(render.scene, render.cam, [])
  const p = newPlayer(profile)
  const state = { page: 'bag', raid: { profile, p } }
  const root = document.createElement('div')
  document.body.appendChild(root)
  const start = performance.now()
  const stage = createStage(render, state, { root })
  const createdMs = performance.now() - start
  const equipped = { ...p.gear }
  const variants = [
    equipped,
    { ...equipped, weapon: 2, sidearm: 1, helmet: 2, vest: 2, pack: 1, secondary: 1 },
    { ...equipped, weapon: 0, sidearm: 2 },
    { ...equipped, weapon: 1, sidearm: 0 },
  ]
  const png = tile => tile.toDataURL().split(',')[1]
  window.inventoryAt = async index => {
    p.gear = variants[index]
    root.innerHTML = '<div class="doll" style="width:25vw;height:100vh"></div>' +
      equipment({ ...p, appearance: appearanceOf(p) }, true) + weaponArt({ sidearm: 1 })
    stage.pageChanged()
    await new Promise(requestAnimationFrame)
    const t = performance.now()
    stage.draw(1 / 60)
    const images = { avatar: png(canvas) }
    let icons = 0
    for (const tile of root.querySelectorAll('canvas[data-mini]')) {
      if (!tile.hasAttribute('data-ready')) throw Error('装备图标未绘制 ' + tile.dataset.mini)
      images[icons++ + '-' + tile.dataset.mini] = png(tile)
    }
    if (icons !== [3, 5, 3, 3][index]) throw Error('装备图标数量不符 ' + index)
    if (gl.isContextLost()) throw Error('WebGL context lost')
    const readbackMs = performance.now() - t
    let meshes = 0
    stage.scene.traverseVisible(node => { if (node.isMesh) meshes++ })
    if (index === variants.length - 1) peers.clear()
    return { index, icons, meshes, readbackMs, images }
  }
  const ext = gl.getExtension('WEBGL_debug_renderer_info')
  return {
    renderer: ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
    profile: graphicsProfile.tier, quality, width: canvas.width, height: canvas.height,
    createdMs, variants: variants.length,
  }
}
