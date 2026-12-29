import { personal, room, worth } from '../cargo.js'
import { ammunition } from '../content/ammunition.js'
import { fitsAmmo } from '../simulation/ammo.js'
import { raidProgress } from '../rules.js'

// Quote the costs of the two decisions on a copy. Safe storage still counts
// for contracts. Consuming a box can break both a contract and a cargo tier.
// The freight quote comes from the server and neither action changes it.
function preview(p, type, index) {
  const next = { ...p, siteSearches: p.haul.sites, bag: p.bag.slice(),
    layout: { ...p.layout, bag: p.layout.bag.slice() } }
  const [id] = next.bag.splice(index, 1)
  const [pos] = next.layout.bag.splice(index, 1)
  if (type === 'secure') {
    next.secured = [...p.secured, id]
    next.layout.secured = [...p.layout.secured, pos]
  }
  const q = raidProgress(next, p.mission)
  return {
    id, index, type, inventory: p.inventory, value: worth([id], [pos]),
    cost: p.haul.cash - p.haul.freight - (q.cash - q.freight),
  }
}

// Only after a confirmed pickup emptied a case. Suggest at most one of each
// from the current bag, never from the original loadout or the safe.
export function lootChoices(p) {
  if (!p.haul || !p.bag.length) return []
  const safe = personal(p)[3]
  let best = -1, upgrade = -1, level = p.ammoLevel, top = 0
  for (const [i, id] of p.bag.entries()) {
    const pos = p.layout.bag[i]
    if (!pos || pos.locked || pos.brought) continue
    const value = worth([id], [pos])
    if (value >= 10000 && value > top && room(safe, id)) {
      best = i
      top = value
    }
    if (ammunition[id]?.level > level && fitsAmmo(p, id)) {
      upgrade = i
      level = ammunition[id].level
    }
  }
  const choices = []
  if (best >= 0) choices.push(preview(p, 'secure', best))
  if (upgrade >= 0 && !p.reload && !p.switching && !p.heal)
    choices.push({ ...preview(p, 'use', upgrade), from: p.ammoLevel })
  return choices
}
