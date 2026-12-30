import { DynamicDrawUsage, Frustum, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three'

function noop() {}

// Static only in parent space. Moving an ancestor still propagates to
// descendants, and shaders, LOD geometry and instance buffers stay live.
export function fixTransform(node) {
  node.updateMatrix()
  node.matrixAutoUpdate = false
}

// Bake world matrices once and stop Three.js from walking static subtrees
// every frame. Only use on world-anchored static roots or containers whose
// moving children explicitly call updateWorldMatrix(false, true).
export function freezeSubtree(node) {
  node.updateMatrixWorld(true)
  node.traverse((o) => {
    o.matrixAutoUpdate = false
  })
  node.updateMatrixWorld = noop
}

// Group static world-space nodes into spatial sector groups so Three.js
// projectObject and shadow passes skip distant branches in one check.
export function spatialSectors(root, cellSize = 180) {
  const buckets = new Map()
  const sectors = []
  function add(node, centerX, centerZ, reach) {
    const key = Math.floor(centerX / cellSize) + ':' + Math.floor(centerZ / cellSize)
    let bucket = buckets.get(key)
    if (!bucket) {
      const group = new Group()
      root.add(group)
      bucket = { group, items: [], minX: centerX, maxX: centerX, minZ: centerZ, maxZ: centerZ, maxReach: 0 }
      buckets.set(key, bucket)
    }
    bucket.group.add(node)
    bucket.items.push({ x: centerX, z: centerZ, reach })
    if (centerX < bucket.minX) bucket.minX = centerX
    if (centerX > bucket.maxX) bucket.maxX = centerX
    if (centerZ < bucket.minZ) bucket.minZ = centerZ
    if (centerZ > bucket.maxZ) bucket.maxZ = centerZ
    if (reach > bucket.maxReach) bucket.maxReach = reach
  }
  function finish() {
    for (const bucket of buckets.values()) {
      const cx = (bucket.minX + bucket.maxX) * 0.5
      const cz = (bucket.minZ + bucket.maxZ) * 0.5
      let maxLimit = 0
      for (const item of bucket.items) {
        const d = Math.hypot(item.x - cx, item.z - cz) + item.reach
        if (d > maxLimit) maxLimit = d
      }
      freezeSubtree(bucket.group)
      sectors.push({ group: bucket.group, cx, cz, limit2: (maxLimit + 3) ** 2 })
    }
    buckets.clear()
  }
  let lastX = NaN
  let lastZ = NaN
  let revision = 0
  function update(p) {
    if (Number.isFinite(lastX) && (p.x - lastX) ** 2 + (p.z - lastZ) ** 2 < 9) return
    lastX = p.x
    lastZ = p.z
    for (let i = 0; i < sectors.length; i++) {
      const s = sectors[i]
      const visible = (s.cx - p.x) ** 2 + (s.cz - p.z) ** 2 < s.limit2
      if (s.group.visible !== visible) revision++
      s.group.visible = visible
    }
  }
  return { add, finish, update, get revision() { return revision } }
}

// A player moving at most 'margin' metres cannot cross any visibility
// boundary farther away than that. Rendering callers may use a small cadence
// for the range checks. A long step, teleport or spawn always rebuilds.
export function visibilityRanges(margin = 12, cadence = 1) {
  const all = [],
    boundary = []
  let originX, originZ, lastX, lastZ
  function add(node, distance) {
    const { x, z } = node.boundingSphere.center
    all.push({
      node,
      x,
      z,
      limit: distance ** 2,
      inner: Math.max(0, distance - margin) ** 2,
      outer: (distance + margin) ** 2,
    })
    originX = lastX = undefined
  }
  let updates = 0, revision = 0
  function update({ x, z }) {
    if (x === lastX && z === lastZ) return
    updates++
    const moved = originX === undefined || (x - (originX ?? x)) ** 2 + (z - (originZ ?? z)) ** 2 >= (margin * 0.5) ** 2
    if (cadence > 1 && updates % cadence !== 0 && !moved) return
    lastX = x
    lastZ = z
    const rebuild = originX === undefined || (x - originX) ** 2 + (z - originZ) ** 2 >= margin ** 2
    if (rebuild) {
      originX = x
      originZ = z
      boundary.length = 0
    }
    for (const entry of rebuild ? all : boundary) {
      const d = (entry.x - x) ** 2 + (entry.z - z) ** 2
      const visible = d < entry.limit
      if (entry.node.visible !== visible) revision++
      entry.node.visible = visible
      if (rebuild && d >= entry.inner && d <= entry.outer) boundary.push(entry)
    }
  }
  return { add, update, get revision() { return revision } }
}

// The static city cells live in world coordinates and have matrix-only instances.
// Keep their individual distance and frustum tests. Submit the
// visible opaque cells of each material and geometry as one instanced draw.
export function batchCells(cells, target, cadence = 1) {
  const buckets = new Map()
  for (const cell of cells) {
    const key = [cell.material.id, cell.geometry.id, cell.layers.mask, cell.castShadow, cell.receiveShadow].join(':')
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(cell)
  }
  const groups = []
  for (const parts of buckets.values()) {
    const first = parts[0]
    const capacity = parts.reduce((sum, part) => sum + part.count, 0)
    const mesh = new InstancedMesh(first.geometry, first.material, capacity)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    mesh.receiveShadow = first.receiveShadow
    mesh.castShadow = first.castShadow
    mesh.layers.mask = first.layers.mask
    mesh.frustumCulled = false
    mesh.count = 0
    mesh.visible = false
    fixTransform(mesh)
    target.add(mesh)
    groups.push({ parts, nearby: [], active: [], mesh })
  }
  const view = new Frustum()
  const matrix = new Matrix4()
  const lastRotation = new Quaternion()
  const lastPosition = new Vector3()
  let lastZoom, skipped = 0, lastView, lastRange, lastQuality
  return (camera, shadow, visibility, range, quality) => {
    const refresh = range === undefined || range !== lastRange
    if (visibility && range !== undefined) {
      if (lastView === visibility.generation && lastRange === range && lastQuality === quality) return
      lastView = visibility.generation
      lastQuality = quality
    }
    // The first frame, a fast turn, zooming out and a teleport cannot reuse
    // the previous view. In particular, never skip the first non-shadow pass.
    const zoom = camera.projectionMatrix.elements[5]
    if (!visibility && cadence > 1 && !shadow && skipped < cadence - 1 && zoom === lastZoom &&
        Math.abs(lastRotation.dot(camera.quaternion)) > 0.9998 && lastPosition.distanceToSquared(camera.position) < 1) {
      skipped++
      return
    }
    lastRange = range
    skipped = 0
    lastRotation.copy(camera.quaternion)
    lastPosition.copy(camera.position)
    lastZoom = zoom
    if (!visibility) view.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
    for (const { parts, nearby, active, mesh } of groups) {
      // Reuse distance checks while panning. Keep the original cell order
      // and compare the actual submitted cells when the range changes.
      if (refresh) {
        nearby.length = 0
        for (const part of parts) if (part.visible) nearby.push(part)
      }
      // Low and high share transforms, but use different profiles for rounded
      // parts. Buckets are built from the full geometry before any swaps.
      mesh.geometry = parts[0].geometry
      let firstChanged = -1
      let count = 0, used = 0
      for (const part of nearby) {
        let changed = false
        if (visibility) {
          changed = visibility.prepare(part)
          if (changed === undefined) continue
        } else if (!view.intersectsSphere(part.boundingSphere) &&
                   !(part.castShadow && shadow?.intersectsSphere(part.boundingSphere))) continue
        if (firstChanged < 0 && (changed || active[used] !== part)) firstChanged = count
        active[used++] = part
        if (firstChanged >= 0) mesh.instanceMatrix.array.set(part.instanceMatrix.array.subarray(0, part.count * 16), count * 16)
        count += part.count
      }
      active.length = used
      mesh.visible = count > 0
      mesh.count = count
      if (firstChanged >= 0 && count > firstChanged) {
        if (mesh.instanceMatrix.updateRanges.length) firstChanged = 0
        mesh.instanceMatrix.clearUpdateRanges()
        mesh.instanceMatrix.addUpdateRange(firstChanged * 16, (count - firstChanged) * 16)
        mesh.instanceMatrix.needsUpdate = true
      }
    }
  }
}

// Terrain cells independently change LOD, even within the same grove. Group
// the visible cells by their *current* geometry and material. The source nodes
// stay with the LOD controller, and the target only holds reusable GPU buffers.
export function terrainBatches(target) {
  const buckets = new Map()
  const previous = new WeakMap()
  function find(cell) {
    // LOD changes are infrequent. Reuse a group only while all render
    // state still matches, avoiding a key allocation for every tree cell.
    const old = previous.get(cell)
    const mesh = old?.mesh
    if (mesh && mesh.geometry === cell.geometry && mesh.material === cell.material &&
        mesh.layers.mask === cell.layers.mask && mesh.castShadow === cell.castShadow &&
        mesh.receiveShadow === cell.receiveShadow && !!mesh.instanceColor === !!cell.instanceColor &&
        mesh.renderOrder === cell.renderOrder) return old
    const key = [cell.geometry.id, cell.material.id, cell.layers.mask, cell.castShadow,
      cell.receiveShadow, !!cell.instanceColor, cell.renderOrder].join('/')
    let group = buckets.get(key)
    if (!group) {
      group = { parts: [], used: 0, count: 0, start: -1 }
      buckets.set(key, group)
    }
    previous.set(cell, group)
    return group
  }
  function append(cell, changed) {
    if (!cell.count) return
    const group = find(cell)
    if (group.start < 0 && (changed || group.parts[group.used] !== cell)) group.start = group.used
    group.parts[group.used++] = cell
    group.count += cell.count
  }

  function allocate(first, count) {
    const capacity = 2 ** Math.ceil(Math.log2(Math.max(8, count)))
    const mesh = new InstancedMesh(first.geometry, first.material, capacity)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    if (first.instanceColor) {
      mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3)
      mesh.instanceColor.setUsage(DynamicDrawUsage)
    }
    mesh.castShadow = first.castShadow
    mesh.receiveShadow = first.receiveShadow
    mesh.layers.mask = first.layers.mask
    mesh.renderOrder = first.renderOrder
    mesh.frustumCulled = false
    fixTransform(mesh)
    target.add(mesh)
    return mesh
  }

  function flush() {
    for (const group of buckets.values()) {
      const { count, used, parts } = group
      if (count && (!group.mesh || count > group.mesh.instanceMatrix.count)) {
        group.mesh?.removeFromParent()
        group.mesh?.dispose()
        group.mesh = allocate(parts[0], count)
        group.start = 0
      }
      const { mesh, start } = group
      mesh.visible = count > 0
      mesh.count = count
      if (start >= 0) {
        let first = 0
        for (let i = 0; i < start; i++) first += parts[i].count
        for (const name of mesh.instanceColor ? ['instanceMatrix', 'instanceColor'] : ['instanceMatrix']) {
          const attr = mesh[name]
          const size = attr.itemSize
          let at = first * size
          for (let i = start; i < used; i++) {
            const part = parts[i]
            const n = part.count * size
            attr.array.set(part[name].array.subarray(0, n), at)
            at += n
          }
          const from = attr.updateRanges.length ? 0 : first
          attr.clearUpdateRanges()
          attr.addUpdateRange(from * size, (count - from) * size)
          attr.needsUpdate = true
        }
      }
      parts.length = used
      group.used = group.count = 0
      group.start = -1
    }
  }
  return { append, flush }
}
