// Registration order breaks distance ties, independent of cell traversal.
// Keep the entry in its original Map position when crossing a cell boundary.
export class SpatialGrid {
  #columns = new Map()
  #entries = new Map()
  #serial = 0
  #occupied = 0
  constructor(size = 32) {
    if (!Number.isFinite(size) || size <= 0) throw RangeError('invalid cell size')
    this.size = size
  }
  #detach(entry) {
    const column = this.#columns.get(entry.x)
    const cell = column.get(entry.z)
    cell.delete(entry)
    if (!cell.size) {
      this.#occupied--
      column.delete(entry.z)
      if (!column.size) this.#columns.delete(entry.x)
    }
  }
  update(entity) {
    if (!Number.isFinite(entity.x) || !Number.isFinite(entity.z)) throw RangeError('missing entity position')
    const x = Math.floor(entity.x / this.size), z = Math.floor(entity.z / this.size)
    let entry = this.#entries.get(entity)
    if (entry) {
      if (entry.x === x && entry.z === z) return
      this.#detach(entry)
      entry.x = x
      entry.z = z
    } else {
      entry = { entity, x, z, rank: this.#serial++ }
      this.#entries.set(entity, entry)
    }
    let column = this.#columns.get(x)
    if (!column) this.#columns.set(x, column = new Map())
    let cell = column.get(z)
    if (!cell) {
      column.set(z, cell = new Set())
      this.#occupied++
    }
    cell.add(entry)
  }
  remove(entity) {
    const entry = this.#entries.get(entity)
    if (!entry) return false
    this.#detach(entry)
    return this.#entries.delete(entity)
  }
  around({ x, z }, radius) {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(radius) || radius < 0)
      throw RangeError('invalid spatial query')
    const out = [], r2 = radius * radius
    const x0 = Math.floor((x - radius) / this.size), x1 = Math.floor((x + radius) / this.size)
    const z0 = Math.floor((z - radius) / this.size), z1 = Math.floor((z + radius) / this.size)
    // Broad queries can walk the existing registration order directly.
    if ((x1 - x0 + 1) * (z1 - z0 + 1) >= this.#occupied ||
        !Number.isSafeInteger(x0) || !Number.isSafeInteger(x1) || !Number.isSafeInteger(z0) || !Number.isSafeInteger(z1)) {
      for (const e of this.#entries.keys()) if ((e.x - x) ** 2 + (e.z - z) ** 2 <= r2) out.push(e)
      return out
    }
    for (let a = x0; a <= x1; a++) {
      const column = this.#columns.get(a)
      if (!column) continue
      for (let b = z0; b <= z1; b++) {
        const cell = column.get(b)
        if (!cell) continue
        for (const entry of cell) {
          const e = entry.entity
          if ((e.x - x) ** 2 + (e.z - z) ** 2 <= r2) out.push(entry)
        }
      }
    }
    if (out.length > 1) out.sort((a, b) => a.rank - b.rank)
    for (let i = 0; i < out.length; i++) out[i] = out[i].entity
    return out
  }
}
