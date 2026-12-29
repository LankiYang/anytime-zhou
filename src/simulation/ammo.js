import { ammoFor, ammunition, boxRounds } from '../content/ammunition.js'

export const ammoSlot = slot => slot === 3 ? 'secondary' : slot === 2 ? 'sidearm' : 'weapon'
export const fitsAmmo = (p, id) => p.slot !== 1 && !!ammoFor(p.gear, ammoSlot(p.slot))?.includes(id)

// Unopened boxes are real inventory. Loose rounds are local to this raid.
// Only supplies brought in by this player are auto-opened, never loot or safe storage.
function readyBox(p, i) {
  const pos = p.layout.bag[i]
  return pos?.brought && !pos.locked
}

export function initAmmo(p, bonus, level = 1) {
  p.rounds = {}
  p.magAmmo = {}
  for (const slot of ['weapon', 'secondary', 'sidearm']) {
    const id = ammoFor(p.gear, slot)?.[level - 1]
    if (!id) continue
    p.magAmmo[slot] = id
    p.rounds[id] ??= 90 + bonus
    bonus = 0
  }
  refreshAmmo(p)
}

export function refreshAmmo(p) {
  if (!p.rounds) return
  const slot = ammoSlot(p.slot)
  const ids = ammoFor(p.gear, slot)
  p.ammoLevel = ammunition[p.magAmmo[slot]]?.level ?? 1
  p.reserve = 0
  if (!ids) return
  for (const id of ids) p.reserve += p.rounds[id] ?? 0
  for (let i = 0; i < p.bag.length; i++)
    if (ids.includes(p.bag[i]) && readyBox(p, i)) p.reserve += boxRounds
}

export function creditRounds(p, id, count) {
  if (count && ammunition[id]) p.rounds[id] = (p.rounds[id] ?? 0) + count
}

export function openAmmo(p, id) {
  if (!fitsAmmo(p, id) || p.reload || p.switching) return false
  creditRounds(p, id, boxRounds)
  return true
}

// One grade per magazine. A grade change banks the old rounds unchanged.
// Determine availability again at completion so cancellation, dropping or
// moving a box during the animation can never create rounds.
function nextAmmo(p) {
  if (p.slot === 1) return
  const slot = ammoSlot(p.slot)
  const ids = ammoFor(p.gear, slot)
  if (!ids) return
  const current = p.magAmmo[slot]
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i]
    if (p.ammo && id === current && p.ammo >= p.magSize) return
    if (p.rounds[id] || p.bag.some((v, j) => v === id && readyBox(p, j))) return id
    if (p.ammo && id === current) return
  }
}

// Display the same starting grade in the fitting room as at deployment.
// Only the active gun changes. Secured and locked boxes always stay closed.
export function firstGrade(gear, prepared, layout) {
  const slot = gear.weapon ? 'weapon' : gear.secondary ? 'secondary' : 'sidearm'
  const ids = ammoFor(gear, slot)
  if (!ids) return 0
  return ids.findLastIndex((id, i) => !i || prepared.some((v, j) => id === v && !layout?.[j]?.locked)) + 1
}

export function loadPreparedAmmo(p) {
  if (!p.rounds || p.slot === 1 || p.ammoLevel > 1) return false
  if (firstGrade(p.gear, p.bag, p.layout.bag) < 2) return false
  // The ordinary reload path checks provenance and keeps the initial
  // magazine's rounds in reserve. No rounds are granted or discarded.
  return fillMagazine(p)
}

export function canReload(p) {
  return !!nextAmmo(p)
}

export function fillMagazine(p) {
  const id = nextAmmo(p)
  if (!id) return false
  const slot = ammoSlot(p.slot)
  if (p.magAmmo[slot] !== id) {
    creditRounds(p, p.magAmmo[slot], p.ammo)
    p.magAmmo[slot] = id
    p.ammo = 0
  }
  const before = p.bag.length
  const needed = p.magSize - p.ammo
  for (let i = p.bag.length - 1; (p.rounds[id] ?? 0) < needed && i >= 0; i--) {
    if (p.bag[i] !== id || !readyBox(p, i)) continue
    p.bag.splice(i, 1)
    p.layout.bag.splice(i, 1)
    creditRounds(p, id, boxRounds)
  }
  const added = Math.min(needed, p.rounds[id])
  p.ammo += added
  p.rounds[id] -= added
  refreshAmmo(p)
  return p.bag.length !== before
}
