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
  return { mesh, source, index, bounds, pages: pages(bounds), active: new Uint8Array(n).fill(1) }
}

function instanceBounds(row, mesh) {
  const g = mesh.geometry
  if (row.geometry === g) return
  row.geometry = g
  const grass = g.attributes.patchOrigin
  if (!grass && !g.boundingBox) g.computeBoundingBox()
  for (let i = 0; i < row.active.length; i++) {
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
  const attributes = grass ? [grass, g.attributes.lean] : [mesh.instanceMatrix, mesh.instanceColor]
  return {
    wind,
    attributes: attributes.filter(Boolean).map(attr => ({
      attr: attr.setUsage(DynamicDrawUsage), source: attr.array.slice(),
    })),
    bounds: new Float32Array(count * 6),
    active: new Uint8Array(count).fill(1),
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
function intersects(planes, bounds, i) {
  for (let j = 0; j < 6; j++) {
    const { normal: n, constant } = planes[j]
    if (n.x * bounds[n.x >= 0 ? i + 3 : i] + n.y * bounds[n.y >= 0 ? i + 4 : i + 1] +
        n.z * bounds[n.z >= 0 ? i + 5 : i + 2] + constant < -0.001) return false
  }
  return true
}

function intersectsSphere(planes, { center, radius }) {
  const { x, y, z } = center
  for (let j = 0; j < 6; j++) {
    const { normal: n, constant } = planes[j]
    if (n.x * x + n.y * y + n.z * z + constant < -radius) return false
  }
  return true
}

// 0 outside, 1 straddling, 2 entirely inside. Taking the maximum across
// all render passes is conservative even when their frusta overlap.
function classify(planes, bounds, i) {
  let mixed = false
  for (let j = 0; j < 6; j++) {
    const { normal: n, constant } = planes[j]
    const x = n.x >= 0 ? 3 : 0, y = n.y >= 0 ? 4 : 1, z = n.z >= 0 ? 5 : 2
    if (n.x * bounds[i+x] + n.y * bounds[i+y] + n.z * bounds[i+z] + constant < -0.001) return 0
    if (!mixed && n.x * bounds[i+3-x] + n.y * bounds[i+5-y] + n.z * bounds[i+7-z] + constant < -0.001) mixed = true
  }
  return mixed ? 1 : 2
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

  function begin(camera, sun, tide) {
    if (reusable && !sun && tide === undefined && projection.equals(camera.projectionMatrix) &&
        position.distanceToSquared(camera.position) <= 0.16 &&
        Math.abs(rotation.dot(camera.quaternion)) >= Math.cos(0.004)) return
    generation++
    matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    view.setFromProjectionMatrix(matrix)
    // Include a 40 cm step and up to .008 rad of camera sway. A visible
    // point's range is bounded by its forward depth times the corner ray.
    // Expand each plane by that angular margin *and* the translation; a
    // turn, scope, aspect change, shadow refresh or reflection rebuilds it.
    const e = camera.projectionMatrix.elements
    const ray = Math.hypot(1, (1 + Math.abs(e[8])) / e[0], (1 + Math.abs(e[9])) / e[5])
    reusable = camera.isPerspectiveCamera && !sun && tide === undefined && ray < 10
    if (reusable) {
      const slope = 0.008 * ray / (1 - 0.008 * ray)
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

  function inView(mesh) {
    const sphere = mesh.boundingSphere ?? mesh.geometry.boundingSphere
    return !mesh.frustumCulled || !sphere || intersectsSphere(view.planes, sphere) ||
      (mesh.castShadow && shadow?.intersectsSphere(sphere)) ||
      ((mesh.layers.mask & 1) && mirror?.intersectsSphere(sphere))
  }

  function select(mesh, row) {
    const { bounds, active, index, source, attributes } = row
    const sun = mesh.castShadow && shadow
    const water = (mesh.layers.mask & 1) && mirror
    let count = 0
    let first = -1
    let page = 1
    for (let i = 0; i < active.length; i++) {
      if (row.pages && i % pageSize === 0) {
        const at = i / pageSize * 6
        page = classify(view.planes, row.pages, at)
        if (page < 2 && sun) page = Math.max(page, classify(sun.planes, row.pages, at))
        if (page < 2 && water) page = water === unbounded ? 2 : Math.max(page, classify(water.planes, row.pages, at))
      }
      let show = page >> 1
      if (page === 1) {
        const offset = i * 6
        show = intersects(view.planes, bounds, offset) || (sun && intersects(sun.planes, bounds, offset)) ||
          (water && (water === unbounded || intersects(water.planes, bounds, offset))) ? 1 : 0
      }
      if (show !== active[i]) {
        if (first < 0) first = count
        active[i] = show
      }
      if (!show) continue
      if (index) {
        const start = i * batch
        const length = Math.min(batch, source.length - start)
        if (first >= 0) index.array.set(source.subarray(start, start + length), count)
        count += length
      } else {
        if (first >= 0) {
          for (const { attr, source } of attributes) {
            const size = attr.itemSize
            for (let j = 0; j < size; j++) attr.array[count * size + j] = source[i * size + j]
          }
        }
        count++
      }
    }
    if (first < 0) return false
    if (index) {
      mesh.geometry.setDrawRange(0, count)
      upload(index, first, count)
    } else {
      if (mesh.isInstancedMesh) mesh.count = count
      else mesh.geometry.instanceCount = count
      for (const { attr } of attributes) upload(attr, first * attr.itemSize, count * attr.itemSize)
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
  return { begin, add, trim, inView, get generation() { return generation } }
}
