import { searchRules } from '../content/raidBalance.js'
import { personal, container, arrange, items, remove, storeLoot, transfer, worth } from '../cargo.js'

// Only an owner of the simulation may mutate the actual grid. The caller
// handles distance and access. A revision identifies the original slot order.
export function useEntryPass(p) {
  const zones = personal(p)
  for (const bound of [true, false]) {
    for (const grid of [zones[0], zones[3]]) {
      const index = p[grid.key].findIndex((id, i) => {
        const pos = p.layout[grid.key]?.[i]
        return id === 'pass' && !pos?.locked && !!pos?.bound === bound
      })
      if (index < 0) continue
      remove(grid, index)
      return grid.key
    }
  }
  return null
}
export function openContainer(box) {
  if (box.opened) return false
  arrange([container(box)])
  const pos = box.layout.contents
  const order = box.contents.map((_, i) => i).sort((i, j) => {
    if (box.fallen) {
      const a = pos[i].lootAt?.slot, b = pos[j].lootAt?.slot
      if (a || b) return Number(!!b) - Number(!!a) || i - j
    }
    return pos[i].y - pos[j].y || pos[i].x - pos[j].x
  })
  box.contents = order.map((i) => box.contents[i])
  box.layout.contents = order.map((i) => pos[i])
  box.opened = true
  box.revealed = 0
  box.scanned = 0
  box.scan = 0
  box.revision = 0
  return true
}
export function advanceSearch(box, dt) {
  if (!box.opened || box.revealed >= box.contents.length) return null
  const id = box.contents[box.revealed]
  // The reveal count can fall back to zero after a pickup. Only the first
  // reveal in a container gets the fast opening beat.
  const [base, area, rarity] = box.scanned ? searchRules.later : searchRules.first
  const duration = base + area * Math.min(6, items[id][2]) + rarity * items[id][3]
  box.scan = (box.scan ?? 0) + dt
  if (box.scan < duration) return { progress: box.scan / duration }
  box.scan = 0
  box.scanned = (box.scanned ?? 0) + 1
  box.revealed++
  return { progress: 1, id }
}
export function takeLoot(p, box, i, revision, target) {
  if (box.opened && revision !== box.revision) return 'stale'
  if (!box.opened || !Number.isInteger(i) || i < 0 || i >= box.revealed || i >= box.contents.length)
    return 'hidden'
  if (target) {
    const dest = personal(p, p.capacity / 4).find((grid) => grid.zone === target.to)
    const { x, y, rot } = target
    if (!dest || !transfer(container(box), i, dest, { x, y, rot })) return 'full'
  } else {
    if (!storeLoot(p, box.contents[i], box.layout.contents[i])) return 'full'
    remove(container(box), i)
  }
  box.revealed--
  box.revision = (box.revision ?? 0) + 1
  return 'ok'
}

// One acknowledged revision covers exactly the visible prefix the player
// selected. Newly revealed slots, safe storage and locked copies are untouched.
// Keep high-value loot per slot first when space is tight, without moving
// inventory already packed by the player.
export function gatherLoot(p, box, count, revision) {
  if (box.revision !== revision) return 'stale'
  if (!box.opened || !Number.isSafeInteger(count) || count < 1 || count > box.revealed || count > box.contents.length)
    return 'hidden'
  const positions = box.layout.contents
  const order = box.contents.slice(0, count).map((id, i) => ({
    i, id, density: worth([id], [positions[i]]) / items[id][2],
  })).sort((a,b) => b.density - a.density || a.i - b.i)
  const taken = []
  for (const { id, i } of order)
    if (!positions[i].locked && storeLoot(p, id, positions[i])) taken.push(i)
  if (!taken.length) return 'full'
  const grid = container(box)
  for (const i of taken.sort((a,b) => b-a)) remove(grid, i)
  box.revealed -= taken.length
  box.revision++
  return 'ok'
}
