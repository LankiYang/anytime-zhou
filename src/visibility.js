import { Box3, BufferAttribute, DynamicDrawUsage, Frustum, Matrix4, Quaternion, Vector3 } from 'three'

// World-space geometry only. Keep the original ordering, vertex attributes,
// LOD, coverage and material. A range is dropped only when its entire box lies
// outside all passes that will consume the buffer this frame.
const batch = 32 * 3
const point = new Vector3()
const box = new Box3()
const transform = new Matrix4()
const unbounded = { intersectsSphere: () => true, intersectsBox: () => true }

function saveBox(bounds, i) {
  const { min, max } = box
  bounds[i] = min.x
  bounds[i+1] = min.y
  bounds[i+2] = min.z
  bounds[i+3] = max.x
  bounds[i+4] = max.y
  bounds[i+5] = max.z
}

// Consecutive triangles and plant instances tend to be spatially coherent.
// Test a page once before visiting its members, in particular on large roofs,
// the valley floor and groundcover. Mixed pages retain the exact leaf test.
const pageSize = 32
function resetMasks({ length, masks }) {
  // A 32-bit word per page, including the partial page at the end.
  masks.fill(-1)
  if (length % pageSize) masks[masks.length - 1] = -1 >>> (pageSize - length % pageSize)
}

function membership(length) {
  const row = { length, masks: new Int32Array(Math.ceil(length / pageSize)) }
  resetMasks(row)
  return row
}

function pages(bounds) {
  if (bounds.length < pageSize * 6) return null
  const result = new Float32Array(Math.ceil(bounds.length / (pageSize * 6)) * 6)
  for (let offset = 0; offset < result.length; offset += 6) {
    const end = Math.min(bounds.length, (offset + 6) * pageSize)
    box.makeEmpty()
    for (let i = offset * pageSize; i < end; i += 3) box.expandByPoint(point.fromArray(bounds, i))
    saveBox(result, offset)
  }
  return result
}

function indexed(mesh) {
  const g = mesh.geometry
  const positions = g.attributes.position
  const size = g.index?.count ?? positions.count
  if (size < 3 * 512 || mesh.material.transparent || g.drawRange.count !== Infinity) return
  const Index = positions.count < 65535 ? Uint16Array : Uint32Array
  const source = g.index?.array ?? Index.from({length: size}, (_, i) => i)
  const n = Math.ceil(size / batch)
  const bounds = new Float32Array(n * 6)
  for (let i = 0; i < n; i++) {
    box.makeEmpty()
    const end = Math.min(size, (i + 1) * batch)
    for (let j = i * batch; j < end; j++) box.expandByPoint(point.fromBufferAttribute(positions, source[j]))
    saveBox(bounds, i * 6)
  }
  const index = new BufferAttribute(source.slice(), 1).setUsage(DynamicDrawUsage)
  g.setIndex(index)
  return { mesh, source, index, bounds, pages: pages(bounds), ...membership(n) }
}

function instanceBounds(row, mesh) {
  const g = mesh.geometry
  if (row.geometry === g) return
  row.geometry = g
  const grass = g.attributes.patchOrigin
  if (!grass && !g.boundingBox) g.computeBoundingBox()
  for (let i = 0; i < row.length; i++) {
    if (grass) {
      // Groundcover positions are displaced on the GPU, including slope and wind.
      point.fromBufferAttribute(grass, i)
      box.set(point, point).expandByScalar(2 + Math.abs(grass.getW(i)) * 2)
    } else {
      transform.fromArray(row.attributes[0].source, i * 16)
      box.copy(g.boundingBox)
      // Leave room for all phases of the local vegetation wind and reed bend.
      if (row.wind) {
        const h = Math.max(Math.abs(box.min.y), Math.abs(box.max.y))
        const r = Math.hypot(Math.max(Math.abs(box.min.x), Math.abs(box.max.x)), Math.max(Math.abs(box.min.z), Math.abs(box.max.z)))
        box.expandByScalar(mesh.material.userData.bend === 'meadow' ? h * h * 0.074 :
          mesh.material.userData.bend === 'fir' ? r * 0.033 : mesh.material.userData.bend === 'reeds' ? 0.45 :
            g.attributes.wind ? 0.55 : 0)
      }
      box.applyMatrix4(transform)
    }
    saveBox(row.bounds, i * 6)
  }
  row.pages = pages(row.bounds)
}

function instances(mesh, wind) {
  const g = mesh.geometry
  const grass = g.attributes.patchOrigin
  const count = grass ? g.instanceCount : mesh.count
  // Each building cell owns a distinct slab geometry. Its contact atlas,
  // pattern origin and surface type are indexed by the same instance ID.
  const attributes = grass ? [grass, g.attributes.lean] : [mesh.instanceMatrix, mesh.instanceColor, g.attributes.floorInfo]
  return {
    wind,
    attributes: attributes.filter(Boolean).map(attr => ({
      attr: attr.setUsage(DynamicDrawUsage), source: attr.array.slice(),
    })),
    bounds: new Float32Array(count * 6),
    ...membership(count),
  }
}

function upload(attribute, start, end) {
  if (start >= end) return
  // An object can have changed while outside Three's own draw list.
  if (attribute.updateRanges.length) start = 0
  attribute.clearUpdateRanges()
  attribute.addUpdateRange(start, end - start)
  attribute.needsUpdate = true
}

// Work on the packed box data. The sign of the plane normal selects the
// farthest corner; no Box3 or temporary vectors are needed in the hot loop.
function intersects(planes, bounds, i, mask) {
  while (mask) {
    const j = 31 - Math.clz32(mask)
    mask ^= 1 << j
    const { normal: n, constant } = planes[j]
    if (n.x * bounds[n.x >= 0 ? i + 3 : i] + n.y * bounds[n.y >= 0 ? i + 4 : i + 1] +
        n.z * bounds[n.z >= 0 ? i + 5 : i + 2] + constant < -0.001) return false
  }
  return true
}

// -1: out, 0: intersects a plane, 1: wholly inside.
function sphereClass(planes, { center, radius }) {
  let whole = 1
  const { x, y, z } = center
  for (let j = 0; j < 6; j++) {
    const { normal: n, constant } = planes[j]
    const d = n.x * x + n.y * y + n.z * z + constant
    if (d < -radius) return -1
    if (d < radius) whole = 0
  }
  return whole
}

// -1 outside, 0 entirely inside. A mixed page only has to test the
// planes it straddles, independently for each render pass.
function classify(planes, bounds, i) {
  let mask = 0
  for (let j = 0; j < 6; j++) {
    const { normal: n, constant } = planes[j]
    const x = n.x >= 0 ? 3 : 0, y = n.y >= 0 ? 4 : 1, z = n.z >= 0 ? 5 : 2
    if (n.x * bounds[i+x] + n.y * bounds[i+y] + n.z * bounds[i+z] + constant < -0.001) return -1
    if (n.x * bounds[i+3-x] + n.y * bounds[i+5-y] + n.z * bounds[i+7-z] + constant < -0.001) mask |= 1 << j
  }
  return mask
}

// Compact adjacent visible runs at once, especially the long stretches of
// indexed terrain. The source data remains untouched across turns and LODs.
function copyRun(row, start, end, at) {
  if (row.index) {
    row.index.array.set(row.source.subarray(start * batch, end * batch), at * batch)
  } else {
    for (const { attr, source } of row.attributes) {
      const size = attr.itemSize
      if (end - start === 1) {
        for (let j = 0; j < size; j++) attr.array[at * size + j] = source[start * size + j]
      } else attr.array.set(source.subarray(start * size, end * size), at * size)
    }
  }
}

function visibleBits(view, sun, water, row, start, width) {
  const { pages, bounds } = row
  const at = start / pageSize * 6
  const main = pages ? classify(view.planes, pages, at) : 63
  const full = width === pageSize ? -1 : -1 >>> (pageSize - width)
  if (!main || water === unbounded) return full
  const light = !sun ? -1 : pages ? classify(sun.planes, pages, at) : 63
  if (!light) return full
  const lake = !water ? -1 : pages ? classify(water.planes, pages, at) : 63
  if (!lake) return full
  if (main < 0 && light < 0 && lake < 0) return 0
  let bits = 0
  for (let i = 0; i < width; i++) {
    const offset = (start + i) * 6
    if ((main > 0 && intersects(view.planes, bounds, offset, main)) ||
        (light > 0 && intersects(sun.planes, bounds, offset, light)) ||
        (lake > 0 && intersects(water.planes, bounds, offset, lake))) bits |= 1 << i
  }
  return bits
}

export function staticVisibility() {
  const view = new Frustum()
  const reflected = new Frustum()
  const matrix = new Matrix4()
  const flip = new Matrix4().makeScale(1, -1, 1)
  const records = new WeakMap()
  const chunks = []
  const projection = new Matrix4()
  const position = new Vector3()
  const rotation = new Quaternion()
  const forward = new Vector3()
  let mirror, shadow, reusable = false, generation = 0

  // A small guard for breathing/sway. When turning, allow a larger guard for
  // up to three more frames. It spends a few more offscreen triangles to
  // avoid rebuilding and re-uploading the visible buffers every frame.
  const still = 0.008, turning = 0.036
  let tolerance = still, reuse = 0
  function begin(camera, sun, tide) {
    let angle = still
    if (reusable && !sun && tide === undefined && projection.equals(camera.projectionMatrix) &&
        position.distanceToSquared(camera.position) <= 0.16) {
      const delta = Math.abs(rotation.dot(camera.quaternion))
      if (delta >= Math.cos(tolerance * 0.5)) {
        if (tolerance === still || ++reuse < 4) return
      } else if (delta >= Math.cos(turning * 1.5)) angle = turning
    }
    generation++
    matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    view.setFromProjectionMatrix(matrix)
    // Include a 40 cm step and the chosen rotation budget. A visible point's
    // range is bounded by its forward depth times the corner ray. Limit the
    // margin both for wide aspect ratios and for narrow aim-down-sight views.
    // A zoom, larger turn, shadow refresh or reflection always rebuilds it.
    const e = camera.projectionMatrix.elements
    const ray = Math.hypot(1, (1 + Math.abs(e[8])) / e[0], (1 + Math.abs(e[9])) / e[5])
    reusable = camera.isPerspectiveCamera && !sun && tide === undefined && ray < 10
    if (reusable) {
      reuse = 0
      tolerance = Math.min(angle, 0.085 / ray, Math.max(still, 0.08 / Math.max(e[0], e[5])))
      const slope = tolerance * ray / (1 - tolerance * ray)
      projection.copy(camera.projectionMatrix)
      position.copy(camera.position)
      rotation.copy(camera.quaternion)
      forward.set(0, 0, -1).applyQuaternion(rotation)
      for (const plane of view.planes) {
        plane.normal.addScaledVector(forward, slope)
        plane.constant += 0.41 + slope * (0.41 - forward.dot(position))
        plane.normalize()
      }
    }
    shadow = sun
    mirror = Number.isFinite(tide) ? reflected : tide === Infinity ? unbounded : null
    if (mirror === reflected) {
      // Water uses a horizontal mirror camera, layer zero, with a more
      // restrictive near clip. Its uncut reflected view is conservative.
      flip.elements[13] = 2 * tide
      mirror.setFromProjectionMatrix(matrix.multiply(flip))
    }
    for (const row of chunks) {
      if (row.mesh.visible) select(row.mesh, row)
    }
  }

  // Only a cell crossing a plane needs instance tests. A cell inside the
  // main view is also sufficient for every shadow and reflection pass.
  // undefined means outside, otherwise return whether the buffer changed.
  function prepare(mesh, wind = false) {
    const sphere = mesh.boundingSphere ?? mesh.geometry.boundingSphere
    const state = mesh.frustumCulled && sphere ? sphereClass(view.planes, sphere) : 0
    if (state < 0 && !(mesh.castShadow && shadow?.intersectsSphere(sphere)) &&
        !((mesh.layers.mask & 1) && mirror?.intersectsSphere(sphere))) return
    if (state !== 1) return trim(mesh, wind)
    // Defer bounds and attribute copies until the first partial view.
    const row = records.get(mesh)
    if (!row || (mesh.isInstancedMesh ? mesh.count : mesh.geometry.instanceCount) === row.length) return false
    if (mesh.isInstancedMesh) mesh.count = row.length
    else mesh.geometry.instanceCount = row.length
    for (const { attr, source } of row.attributes) {
      attr.array.set(source)
      upload(attr, 0, source.length)
    }
    resetMasks(row)
    return true
  }

  function select(mesh, row) {
    const { length, masks, index } = row
    const sun = mesh.castShadow && shadow
    const water = (mesh.layers.mask & 1) && mirror
    let count = 0, first = -1
    for (let page = 0; page < masks.length; page++) {
      const start = page * pageSize
      const width = Math.min(length - start, pageSize)
      let bits = visibleBits(view, sun, water, row, start, width)
      if (bits !== masks[page]) {
        if (first < 0) first = count
        masks[page] = bits
      }
      // Iterate runs of ones, preserving the original order. Shifting by
      // 32 in JavaScript acts like a shift by 0, so terminate explicitly.
      let offset = 0
      while (bits) {
        const skip = 31 - Math.clz32(bits & -bits)
        bits >>>= skip
        offset += skip
        const run = bits === 0xffffffff ? 32 : 31 - Math.clz32(~bits & (bits + 1))
        if (first >= 0) copyRun(row, start + offset, start + offset + run, count)
        count += run
        offset += run
        if (offset >= width) break
        bits >>>= run
      }
    }
    if (first < 0) return false
    if (index) {
      // Only the last source batch can be short.
      const lastBit = 1 << ((length - 1) % pageSize)
      const tail = masks[masks.length - 1] & lastBit ? length * batch - row.source.length : 0
      const elements = count * batch - tail
      mesh.geometry.setDrawRange(0, elements)
      upload(index, first * batch, elements)
    } else {
      if (mesh.isInstancedMesh) mesh.count = count
      else mesh.geometry.instanceCount = count
      for (const { attr } of row.attributes) upload(attr, first * attr.itemSize, count * attr.itemSize)
    }
    return true
  }

  function trim(mesh, wind = false) {
    let row = records.get(mesh)
    if (!row) {
      row = instances(mesh, wind)
      records.set(mesh, row)
    }
    if (row.generation === generation && row.geometry === mesh.geometry) return false
    row.generation = generation
    instanceBounds(row, mesh)
    return select(mesh, row)
  }

  function add(mesh) {
    const row = indexed(mesh)
    if (row) { chunks.push(row); reusable = false }
  }
  return { begin, add, trim, prepare, get generation() { return generation } }
}
