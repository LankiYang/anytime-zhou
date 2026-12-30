import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BoxGeometry, BufferGeometry, Color, Float32BufferAttribute, Frustum, Group, InstancedMesh,
  InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera,
  Sphere, Vector3,
} from 'three'
import { staticVisibility } from '../src/visibility.js'
import { batchCells, terrainBatches } from '../src/staticScene.js'
import { inside, perimeter, setback } from '../src/valley.js'
import { createField } from '../src/online/field.js'
import { framePacer } from '../src/framePacing.js'
import { roomWatchdog, yieldRoomTasks } from '../src/online/raidRecovery.js'

const material = new MeshBasicMaterial()
const shape = new BoxGeometry()
function cell(positions, colors = false) {
  const mesh = new InstancedMesh(shape, material, positions.length)
  positions.forEach(([x, y, z], i) => {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(x, y, z))
    if (colors) mesh.setColorAt(i, new Color(x, y, z))
  })
  mesh.computeBoundingSphere()
  return mesh
}
const values = mesh => Array.from({ length: mesh.count }, (_, i) => mesh.instanceMatrix.array[16 * i + 12])
const red = mesh => Array.from({ length: mesh.count }, (_, i) => mesh.instanceColor.array[3 * i])

test('静态实例裁剪保留原始顺序、顶点颜色和当前 LOD，掉头、开镜后可恢复全部实例', () => {
  const clip = staticVisibility()
  const camera = new PerspectiveCamera(70, 1, 0.1, 100)
  const mesh = cell([[1,0,-10], [2,0,10], [5,0,-10], [14,0,-10]], true)
  const draw = expected => {
    camera.updateMatrixWorld()
    clip.begin(camera)
    clip.trim(mesh)
    assert.deepEqual(values(mesh), expected)
    assert.deepEqual(red(mesh), expected)
  }
  draw([1,5])
  const version = mesh.instanceMatrix.version
  draw([1,5])
  assert.equal(mesh.instanceMatrix.version, version)
  camera.zoom = 3
  camera.updateProjectionMatrix()
  draw([1])
  mesh.geometry = new BoxGeometry(9, 1, 1)
  draw([1,5])
  mesh.geometry = shape
  camera.rotation.y = Math.PI
  draw([2])
  camera.rotation.y = 0
  camera.position.set(7, 0, 0)
  camera.zoom = 1
  camera.updateProjectionMatrix()
  draw([1,5,14])
})

test('小幅平移和旋转复用裁剪时绝不丢失进入视锥的点，缩放和传送重算', () => {
  const clip = staticVisibility()
  const camera = new PerspectiveCamera(82, 2.2, 0.055, 830)
  const points = Array.from({ length: 1200 }, (_, i) => [i - 600, ((i * 151) % 320) - 160, 150 - (i * 181) % 750])
  const mesh = cell(points)
  for (let i = 0; i < 72; i++) {
    camera.position.set(0.13 * i, 2, i > 42 ? 250 : 0)
    camera.rotation.set(i * 0.0008, i * 0.002, i * 0.0009)
    camera.zoom = i > 36 ? 2.5 : 1
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    const view = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
    clip.begin(camera)
    clip.trim(mesh)
    const kept = new Set(values(mesh))
    for (const p of points) if (view.containsPoint(new Vector3(...p))) assert.ok(kept.has(p[0]))
  }
})

test('水面、阴影和主视角共用实例时取并集，细节层不参与倒影', () => {
  const camera = new PerspectiveCamera(46, 1, 0.1, 100)
  camera.position.y = 5
  camera.updateMatrixWorld()
  const shadowCamera = camera.clone()
  shadowCamera.rotation.y = Math.PI
  shadowCamera.updateMatrixWorld()
  const light = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse))
  const mesh = cell([[1,5,-12], [2,-5,-12], [3,5,12]])
  const clip = staticVisibility()
  mesh.castShadow = true
  clip.begin(camera, light, 0)
  clip.trim(mesh)
  assert.deepEqual(values(mesh), [1,2,3])
  mesh.layers.set(1)
  clip.begin(camera, light, 0)
  clip.trim(mesh)
  assert.deepEqual(values(mesh), [1,3])
  clip.begin(camera)
  clip.trim(mesh)
  assert.deepEqual(values(mesh), [1])
})

test('合并地表批次不会混用颜色、层和不同的精度，隐去再出现不会沿用旧矩阵', () => {
  const group = new Group()
  const batch = terrainBatches(group)
  const a = cell([[1,0,-5],[2,0,-5]], true), b = cell([[3,0,-5]], true), c = cell([[4,0,-5]], true)
  c.layers.set(1)
  function submit(...parts) {
    parts.forEach(p => batch.append(p, false))
    batch.flush()
    for (const m of group.children) assert.deepEqual(values(m), red(m))
    return group.children.filter(m => m.visible).map(values)
  }
  assert.deepEqual(submit(a,b,c), [[1,2,3],[4]])
  const version = group.children[0].instanceMatrix.version
  submit(a,b,c)
  assert.equal(group.children[0].instanceMatrix.version, version)
  b.geometry = new BoxGeometry()
  assert.deepEqual(submit(a,b), [[1,2],[3]])
  b.geometry = shape
  for (const [key, different] of [
    ['castShadow', true], ['receiveShadow', true], ['renderOrder', 20], ['material', new MeshBasicMaterial()],
  ]) {
    b[key] = different
    assert.deepEqual(submit(a,b), [[1,2],[3]])
    b[key] = a[key]
    assert.deepEqual(submit(a,b), [[1,2,3]])
  }
  b.layers.set(1)
  assert.deepEqual(submit(a,b,c), [[1,2],[3,4]])
  b.layers.set(0)
  assert.deepEqual(submit(), [])
  assert.deepEqual(submit(b,a), [[3,1,2]])
  assert.deepEqual(submit(b), [[3]])
  assert.deepEqual(submit(a), [[1,2]])
  assert.equal(submit(cell(Array.from({length:20}, (_,i)=>[i,0,-5]), true))[0].length, 20)
})

test('同一城市批次内实例个数不变但成员变化时更新矩阵', () => {
  const clip = staticVisibility()
  const group = new Group()
  const camera = new PerspectiveCamera(68, 1, 0.1, 100)
  const obj = cell([[1,0,10],[2,0,-10]])
  const submit = batchCells([obj],group)
  clip.begin(camera)
  submit(camera, null, clip)
  assert.deepEqual(values(group.children[0]), [2])
  camera.rotation.y = Math.PI
  camera.updateMatrixWorld()
  clip.begin(camera)
  submit(camera, null, clip)
  assert.deepEqual(values(group.children[0]), [1])
})

test('室内地板的建筑坐标、遮蔽图位置和材质编号随可见实例一起移动，返回远景后完整恢复', () => {
  const mesh = cell([[-11, 0, -10], [0, 0, -10], [11, 0, -10]])
  const records = [[-11, -10, 4, 1], [0, -10, 12, 6], [11, -10, 8, 2]]
  mesh.geometry = shape.clone()
  mesh.geometry.setAttribute('floorInfo', new InstancedBufferAttribute(new Float32Array(records.flat()), 4))
  const clip = staticVisibility()
  const camera = new PerspectiveCamera(68, 1, 0.1, 100)
  const group = new Group()
  const submit = batchCells([mesh], group)
  const packed = group.children[0]
  function draw(x, z, selected) {
    camera.position.set(x, 0, z)
    camera.updateMatrixWorld()
    clip.begin(camera)
    submit(camera, null, clip)
    assert.deepEqual(values(packed), selected.map(i => records[i][0]))
    const info = packed.geometry.attributes.floorInfo
    assert.deepEqual([...info.array.subarray(0, 4 * packed.count)], selected.flatMap(i => records[i]))
    return info.version
  }
  const version = draw(0, 0, [1])
  assert.equal(draw(0, 0, [1]), version)
  assert.ok(draw(11, 0, [2]) > version)
  draw(-11, 0, [0])
  draw(0, 40, [0, 1, 2])
  draw(11, 0, [2])
})

test('整组入镜时跳过逐实例裁剪，再从边缘回到正面能恢复原矩阵、颜色和尾页', () => {
  for (const n of [1, 32, 33, 64, 67]) {
    const centers = Array.from({ length: n }, (_, i) => [i + 1, 0, -110])
    const mesh = cell(centers, true)
    const control = cell(centers, true)
    const clip = staticVisibility()
    const camera = new PerspectiveCamera(90, 1, 0.1, 250)
    function draw(x) {
      camera.position.x = x
      camera.updateMatrixWorld()
      clip.begin(camera)
      const changed = clip.prepare(mesh)
      clip.trim(control)
      if (changed !== undefined) {
        assert.deepEqual(values(mesh), values(control))
        assert.deepEqual(red(mesh), red(control))
      }
      return changed
    }
    assert.equal(draw(0), false)
    assert.equal(mesh.instanceMatrix.version, 0)
    assert.equal(draw(600), undefined)
    for (let lap = 0; lap < 2; lap++) {
      draw(113 + Math.floor(n / 2))
      const hidden = mesh.count !== n
      assert.equal(draw(0), hidden)
      assert.equal(mesh.count, n)
      assert.equal(draw(0), false)
    }
    mesh.castShadow = true
    camera.rotation.y = Math.PI
    camera.updateMatrixWorld()
    clip.begin(camera, new Frustum().setFromProjectionMatrix(camera.projectionMatrix))
    assert.notEqual(clip.prepare(mesh), undefined)
    assert.equal(mesh.count, n)
  }
})

test('合并地形只更新可见索引段，背向再转回时顶点和三角面原序不变', () => {
  const xyz = []
  for (let i = 0; i < 1024; i++) {
    const z = i % 64 < 32 ? -5 : 5
    xyz.push(0,0,z,1,0,z,0,1,z)
  }
  const geom = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(xyz,3))
  const mesh = new Mesh(geom,material)
  const clip = staticVisibility()
  clip.add(mesh)
  const cam = new PerspectiveCamera(68, 1, 0.1, 100)
  for (const angle of [0,Math.PI,0]) {
    cam.rotation.y = angle
    cam.updateMatrixWorld()
    clip.begin(cam)
    assert.equal(geom.drawRange.count, 1536)
    const ids = geom.index.array.slice(0,1536)
    assert.deepEqual(ids, Uint16Array.from({length:1536}, (_,i) => Math.floor(i/96)*192+i%96+(angle ? 96 : 0)))
    assert.deepEqual(Array.from(geom.attributes.position.array), xyz)
  }
})

test('草丛裁剪保留倾角、风动数据和原定每簇叶片数', () => {
  const g = new InstancedBufferGeometry()
  g.instanceCount = 2
  g.setAttribute('patchOrigin', new InstancedBufferAttribute(new Float32Array([1,0,15,1,2,0,-15,1]),4))
  g.setAttribute('lean', new InstancedBufferAttribute(new Float32Array([0,0,0,1,0,1,0,2]),4))
  g.setDrawRange(0,33)
  g.boundingSphere = new Sphere(new Vector3(),26)
  const clip = staticVisibility()
  const mesh = new Mesh(g,material)
  const camera = new PerspectiveCamera(62,1,0.05,500)
  clip.begin(camera)
  clip.trim(mesh)
  assert.equal(g.instanceCount,1)
  assert.equal(g.attributes.lean.getW(0),2)
  assert.equal(g.attributes.patchOrigin.getX(0),2)
  assert.equal(g.drawRange.count,33)
  camera.position.z = 120
  camera.updateMatrixWorld()
  clip.begin(camera)
  assert.equal(clip.prepare(mesh), true)
  assert.equal(g.instanceCount, 2)
  assert.equal(g.attributes.lean.getW(0), 1)
  assert.equal(g.attributes.patchOrigin.getX(0), 1)
  assert.equal(g.attributes.patchOrigin.getX(1), 2)
  assert.equal(g.drawRange.count, 33)
})

test('边界分带查询与全多边形在顶点、边上、正反两侧和地图外完全一致', () => {
  function check(x,z) {
    let onMap = false, best = Infinity
    for (let i = 0, j = perimeter.length - 1; i < perimeter.length; j=i++) {
      const [a,b] = perimeter[i], [c,d] = perimeter[j]
      if (b > z !== d > z && x < a + ((z-b)*(c-a))/(d-b)) onMap = !onMap
      const dx = c-a, dz = d-b
      const t = Math.max(0,Math.min(1,((x-a)*dx+(z-b)*dz)/(dx*dx+dz*dz)))
      best = Math.min(best,(x-a-t*dx)**2+(z-b-t*dz)**2)
    }
    assert.equal(inside(x,z),onMap)
    assert.equal(setback(x,z),onMap ? 0 : Math.sqrt(best))
  }
  perimeter.forEach(([x,z],i) => {
    const [a,b] = perimeter[(i+1)%perimeter.length]
    check(x,z)
    for (const d of [0,1e-7,-1e-7]) check((x+a)/2+d,(z+b)/2+d)
  })
  for (let i=0;i<5000;i++) check((i*73.253)%1340-670,(i*13.41)%1340-670)
})

test('GPU 拥堵时只允许两帧排队，不等待驱动，丢失上下文后不再查询旧栅栏', () => {
  const events = new EventTarget()
  let status = 0, fences = 0, removed = []
  const gate = framePacer({
    TIMEOUT_EXPIRED: 0, SYNC_GPU_COMMANDS_COMPLETE: 1,
    fenceSync: () => ++fences,
    clientWaitSync: (id, flags, wait) => {
      assert.equal(wait,0)
      return status
    },
    deleteSync: id => removed.push(id),
  }, events)
  gate.submitted()
  assert.equal(gate.available(), true)
  gate.submitted()
  assert.equal(gate.available(), false)
  status = 1
  assert.equal(gate.available(), true)
  gate.submitted()
  assert.deepEqual(removed,[1])
  events.dispatchEvent(new Event('webglcontextlost'))
  assert.equal(gate.available(), true)
  assert.deepEqual(removed,[1])
})

test('暂停和设置先排空后台帧，仅在上一帧很慢时为菜单输入让出一次时间', () => {
  const events = new EventTarget()
  let id = 0, done = 0
  const deleted = []
  const gate = framePacer({
    TIMEOUT_EXPIRED: 0, SYNC_GPU_COMMANDS_COMPLETE: 1,
    fenceSync: () => ++id,
    clientWaitSync: (fence, flags, wait) => {
      assert.equal(wait, 0)
      return Number(fence <= done)
    },
    deleteSync: fence => deleted.push(fence),
  }, events)
  gate.submitted(0)
  gate.submitted(10)
  done = 1
  assert.equal(gate.available(40), false)
  assert.deepEqual(deleted, [1])
  done = 2
  assert.equal(gate.available(96), true)
  assert.deepEqual(deleted, [1, 2])
  gate.submitted(96)
  done = 3
  assert.equal(gate.available(180), true)
  gate.submitted(180)
  assert.equal(gate.available(800), false)
  done = 4
  assert.equal(gate.available(1200), false)
  assert.equal(gate.available(1370), false)
  assert.equal(gate.available(1450), true)
  gate.submitted(1450)
  done = 5
  assert.equal(gate.available(1800), false)
  assert.equal(gate.available(), true)
  gate.submitted(1801)
  done = 6
  assert.equal(gate.available(2600), false)
  events.dispatchEvent(new Event('webglcontextlost'))
  assert.equal(gate.available(2601), true)
})

test('没有可用栅栏的菜单也能从慢帧恢复，正常帧和返回游戏不增加等待', () => {
  const gate = framePacer({}, new EventTarget())
  gate.submitted(10)
  assert.equal(gate.available(210), false)
  assert.equal(gate.available(310), true)
  gate.submitted(310)
  assert.equal(gate.available(409), true)
  gate.submitted(409)
  assert.equal(gate.available(2500), false)
  assert.equal(gate.available(), true)
  assert.equal(gate.available(2510), true)
})

test('跳帧期间模拟时间不重算，恢复展示时镜头与动画按实际时间平滑更新', () => {
  const ticks = [], camera = [], draws = []
  const field = createField({
    p: { x: 0, y: 0, z: 0 }, render: { scene: new Group() }, world: { solids: [] }, crates: [],
    simClock: { advance: dt => ticks.push(dt) }, updateStops() {}, updateNearby() {}, sound: { location() {} },
    camera: dt => camera.push(dt), frame: dt => draws.push(dt),
  })
  field.frame(0.02, 20, true, false)
  field.frame(0.02, 40, true, false)
  assert.deepEqual(ticks, [0.02, 0.02])
  assert.deepEqual(draws, [])
  field.frame(0.02, 60, true)
  field.frame(0.02, 80, true)
  field.frame(0.1, 180, true, false)
  field.frame(0.1, 280, true)
  assert.deepEqual(ticks, [0.02, 0.02, 0.02, 0.02, 0.1, 0.1])
  assert.deepEqual(draws, [0.06, 0.02, 0.12])
  assert.deepEqual(camera, draws)
})

test('主线程堵塞后先处理积压的快照，真正无响应仍在原超时窗口内重连', () => {
  const stale = roomWatchdog()
  assert.equal(stale(10,5), 'live')
  assert.equal(stale(6800,5), 'wait')
  assert.equal(stale(6817,5), 'wait')
  assert.equal(stale(6860,6830), 'live')
  for (let now=7000;now<=11600;now+=100) assert.equal(stale(now,6830), 'live')
  assert.equal(stale(11700,6830), 'retry')
  assert.equal(stale(22200,11900), 'wait')
  assert.equal(stale(22451,11900), 'retry')
})

test('整页、位 31、末尾不足一页的实例都按原顺序压实，换视角后能恢复', () => {
  const camera = new PerspectiveCamera(75, 1, .1, 200)
  for (const size of [1, 15, 31, 32, 33, 63, 64, 65, 223]) {
    for (const bits of [0, 1, 0x80000000, 0xffffffff, 0x7fffffff, 0x55555555, 0xf3f00fe0]) {
      const points = Array.from({ length: size }, (_, i) => [i / 32, 0, bits & (1 << (i % 32)) ? -48 : 48])
      const obj = cell(points, true)
      const c = staticVisibility()
      for (const side of [-1, 1, -1]) {
        camera.rotation.y = side === 1 ? Math.PI : 0
        camera.updateMatrixWorld()
        c.begin(camera)
        c.trim(obj)
        const kept = points.filter(p => Math.sign(p[2]) === side).map(p => p[0])
        assert.deepEqual(values(obj), kept)
        assert.deepEqual(red(obj), kept)
        const version = obj.instanceMatrix.version
        camera.position.y += .6
        camera.updateMatrixWorld()
        c.begin(camera)
        c.trim(obj)
        assert.equal(obj.instanceMatrix.version, version)
        camera.position.y = 0
      }
    }
  }
})

test('地表末批不足 32 个三角形时，可见索引数不包含空尾或上个视角残留', () => {
  const xyz = []
  const near = [], far = []
  for (let i = 0; i < 2101; i++) {
    const z = Math.floor(i / 32) % 4 < 2 ? -15 : 15
    xyz.push(0,0,z, 1,0,z, 0,1,z)
    const offset = i * 3
    ;(z < 0 ? near : far).push(offset, offset + 1, offset + 2)
  }
  const g = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(xyz, 3))
  const clip = staticVisibility()
  clip.add(new Mesh(g, material))
  const cam = new PerspectiveCamera(68, 1, 0.1, 100)
  for (const want of [near, far, near]) {
    cam.rotation.y = want === near ? 0 : Math.PI
    cam.updateMatrixWorld()
    clip.begin(cam)
    assert.equal(g.drawRange.count, want.length)
    assert.deepEqual(g.index.array.slice(0, want.length), Uint16Array.from(want))
  }
})

test('连续转向复用扩大后的可见范围，停下自动收紧，骤转、变焦和阴影刷新即时重算', () => {
  const clip = staticVisibility()
  const cam = new PerspectiveCamera(68, 16/9, .055, 830)
  const turn = yaw => {
    cam.rotation.y = yaw
    cam.updateMatrixWorld()
    clip.begin(cam)
    return clip.generation
  }
  const g = turn(0)
  assert.equal(turn(.03), g + 1)
  assert.equal(turn(.062), g + 1)
  assert.equal(turn(.062), g + 1)
  assert.equal(turn(.062), g + 1)
  assert.equal(turn(.062), g + 2)
  assert.equal(turn(2.5), g + 3)
  assert.equal(turn(2.53), g + 4)
  cam.zoom = 3
  cam.updateProjectionMatrix()
  assert.equal(turn(2.54), g + 5)
  clip.begin(cam, new Frustum())
  assert.equal(clip.generation, g + 6)
})

test('横竖屏扫视、探身、移动时所有真实入镜点都保留，覆盖宽视野、放大和偏心投影', () => {
  const points = Array.from({ length: 1400 }, (_, i) =>
    new Vector3(i - 700, ((i * 157) % 480) - 240, 380 - (i * 181) % 1024))
  const matrix = new Matrix4(), view = new Frustum()
  for (const [w,h] of [[1440,810],[844,390],[390,844]]) {
    const mesh = cell(points.map(p => p.toArray()))
    const clip = staticVisibility()
    const cam = new PerspectiveCamera(82, w/h, .055, 830)
    for (let i = 0; i < 144; i++) {
      cam.position.set(3 * Math.sin(i * .05), 1.7 + .1 * Math.sin(i), i * .075)
      cam.rotation.set(.15 * Math.sin(i * .05), -.76 + i * .023, .07 * Math.cos(i * .12))
      cam.zoom = i >= 96 ? 2.6 : 1
      if (i === 55) cam.setViewOffset(w, h, w * .21, h * .06, w, h)
      cam.updateProjectionMatrix()
      cam.updateMatrixWorld()
      view.setFromProjectionMatrix(matrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse))
      clip.begin(cam)
      clip.trim(mesh)
      const kept = new Set(values(mesh))
      for (const point of points)
        if (view.containsPoint(point)) assert.ok(kept.has(point.x), w + ' frame ' + i + ' x=' + point.x)
    }
  }
})

test('城市距离边界变更时能缩短尾端、更换等长组、全部隐藏后再恢复', () => {
  const camera = new PerspectiveCamera(78, 1, .05, 300)
  const clip = staticVisibility()
  const parts = [1,2,3].map(x => cell([[x,0,-20]]))
  const group = new Group()
  const submit = batchCells(parts, group)
  clip.begin(camera)
  const mesh = group.children[0]
  function check(range, shown) {
    for (let i = 0; i < parts.length; i++) parts[i].visible = shown.includes(i+1)
    submit(camera, null, clip, range, 'full')
    assert.equal(mesh.visible, !!shown.length)
    assert.deepEqual(values(mesh), shown)
  }
  check(0, [1,2,3])
  const version = mesh.instanceMatrix.version
  check(1, [1,2])
  assert.equal(mesh.instanceMatrix.version, version)
  check(2, [1,3])
  check(3, [])
  check(4, [2,3])
  camera.rotation.y = .3
  camera.updateMatrixWorld()
  clip.begin(camera)
  check(4, [2,3])
  check(5, [1,2,3])
})

test('卡顿跨过超时线前给积压快照处理机会，不等到错误重连才发现', () => {
  const state = roomWatchdog()
  assert.equal(state(100, 95), 'live')
  // The game can be just short of the deadline when the first long
  // frame completes. The next frame would appear to be responsive.
  assert.equal(state(4700, 95), 'wait')
  assert.equal(state(4850, 95), 'wait')
  assert.equal(state(4920, 4900), 'live')
  // A long frame alone, with fresh network data, needs no special delay.
  assert.equal(state(6200, 6180), 'live')
  assert.equal(state(6801, 6180), 'wait')
  assert.equal(state(7057, 6180), 'live')
  assert.equal(state(8200, 6180), 'live')
  assert.equal(state(11000, 6180), 'retry')
})

test('显卡阻塞后下一帧仍可抢在网络任务之前，积压回包不会关闭背包或重建连接', () => {
  for (const arrival of [1, 2, 6, null]) {
    const state = roomWatchdog()
    let received = 392039, now = 399167
    let done = 0, turns = 0
    const queue = []
    assert.equal(state(received, received), 'live')
    assert.equal(state(now, received), 'wait')
    yieldRoomTasks(
      () => received > 392039,
      () => {
        done++
        assert.equal(state(now, received), arrival ? 'live' : 'retry')
      },
      (f, delay) => queue.push({ f, delay }),
    )
    assert.equal(done, 0)
    while (queue.length) {
      const { f, delay } = queue.shift()
      assert.ok(++turns <= 8)
      // The first callback was itself blocked for longer than the full
      // grace period. The real packet can still arrive on the next turn.
      now += turns === 1 ? 478 : delay
      if (turns === arrival) received = now
      f()
    }
    assert.equal(done, 1)
    assert.equal(turns, arrival ?? 8)
  }
})
