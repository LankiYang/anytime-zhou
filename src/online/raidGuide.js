import { worth } from '../cargo.js'
import { kitValue } from '../kitCatalog.js'
import { freightPay } from '../dispatch.js'
import { measure, setVia } from '../paths.js'
import { approachBox } from '../atlas.js'
import { RAID_SECONDS } from '../simulation/timing.js'
import { distance } from '../simulation/geometry.js'
import { exitStatus } from '../basin.js'
import { currentMap, exits } from '../content/maps/index.js'
import { evacuation } from '../content/raidBalance.js'

// Only static waypoints from the public map. We do not inspect live AI
// positions, patrol state, visibility through walls or the contents of a box.
function atPatrolStop(pin) {
  for (const route of currentMap.patrolRoutes)
    for (const [x, z] of route)
      if ((pin.x - x) ** 2 + (pin.z - z) ** 2 < 8 ** 2) return true
  return false
}

// Offer one nearby, ordinary case for the first contract. Only use public
// container state. Pick another after closing a case if still short of
// three items. Never inspect contents, grade, or the shipment assignment.
export function guideFirstSearch(raid, searching = false) {
  const { p, firstSearch } = raid
  if (firstSearch === null) return
  const stop = !p.haul || raid.arena || raid.practice || raid.trial || p.escape || p.searches >= 3 ||
    p.haul.bonus || p.haul.level >= 2 || p.clock < RAID_SECONDS - 120 ||
    raid.profile.mission !== 0 || raid.routeChosen || raid.selectedExit || raid.via || raid.queue?.length ||
    (raid.waypoint && raid.waypoint !== firstSearch)
  if (stop) return cancelFirstSearch(raid)
  if (searching) {
    // Only a confirmed search can re-arm guidance. Closing a map pin by
    // hand remains final, including while a 'take all' is in flight.
    if (firstSearch && raid.waypoint === firstSearch) raid.waypoint = null
    raid.firstSearch = undefined
    return
  }
  if (firstSearch) {
    const box = raid.crates[firstSearch.boxId]
    if (raid.waypoint !== firstSearch) return cancelFirstSearch(raid)
    if (box?.available && distance(p, box) <= 100) return
    // Other players can empty the marked case. Keep manual cancellation final.
    raid.waypoint = raid.firstSearch = undefined
  }
  raid.firstSearch = null
  const choices = raid.caseIndex.around(p, 90)
    .filter(c => c.available && !c.opened && !c.base && c.name !== '机密箱' && c.name !== '保险箱')
    .sort((a, b) => distance(p, a) - distance(p, b))
  let fallback, limit = Infinity
  for (const box of choices.slice(0, 5)) {
    if (distance(p, box) > limit + 3) break
    const pin = approachBox(raid, box)
    if (!pin) continue
    if (distance(p, pin) <= 2) return raid.waypoint = raid.firstSearch = pin
    const busy = atPatrolStop(pin)
    if (busy && fallback) continue
    const path = raid.nav.route(p, pin, undefined, 3500)
    if (!path.length) continue
    const length = measure(p, path).metres
    if (length > limit) continue
    if (!busy) return raid.waypoint = raid.firstSearch = pin
    // Limit detours to about two seconds of walking. If there is no
    // comparable alternative, keep the closest reachable box.
    fallback = pin
    limit = length + 8
  }
  if (fallback) return raid.waypoint = raid.firstSearch = fallback
}

export function cancelFirstSearch(raid) {
  if (raid.firstSearch && raid.waypoint === raid.firstSearch) raid.waypoint = null
  raid.firstSearch = null
}

// A quick recommendation by straight-line distance with a floor-change penalty.
// Real path planning stays in the map and runs only for the chosen route.
export function nearestExit(p, power, options = exits) {
  let best = null, score = Infinity
  for (const exit of options) {
    if (exitStatus(exit, p, power)) continue
    const vertical = (p.y < -3) !== ((exit.base || 0) < -3)
    const d = Math.hypot(p.x - exit.x, p.z - exit.z) + (vertical ? 120 : 0)
    if (d < score) {
      score = d
      best = exit
    }
  }
  return best
}

// Mark an available return route at the first meaningful decision. Never
// change a player's own destination, including a consciously cleared pin.
export function guideExtraction(raid) {
  const { p, selectedExit, autoExit } = raid
  if (!p.haul || raid.arena || raid.practice || raid.trial || p.escape) return
  if (raid.via || raid.waypoint || raid.queue?.length || (selectedExit && selectedExit !== autoExit)) return
  if (autoExit) {
    if (autoExit !== selectedExit || !exitStatus(autoExit, p, raid.power)) return
  } else if (raid.routeChosen || !(p.haul.bonus || p.haul.level >= 2 || p.clock <= 180)) return
  const exit = nearestExit(p, raid.power)
  if (!exit) return
  raid.selectedExit = raid.autoExit = exit
  return exit
}

// Compare a voluntary exit now with getting this loadout to an open exit.
// Secured cargo is kept either way. Loans never belong to the player.
// Only include the freight premium when proposing the designated exit.
export function returnOffer(self) {
  if (!self?.haul || self.escape) return null
  const exit = nearestExit({ ...self, clock: self.remaining }, self.power)
  if (!exit) return null
  const gear = self.relief ? { ...self.gear, sidearm: 0 } : self.gear
  const cargo = kitValue(gear) + worth(self.bag, self.layout.bag)
  const bonus = self.haul.cash - self.haul.freight + freightPay({ ...self, departed: exit.id }, true)
  return { id: exit.id, metres: Math.round(distance(self, exit)), cargo, bonus }
}

// This is an explicit shortcut. Keep the previous course intact if the
// offered exit has closed while the menu was visible.
export function chooseReturn(raid, id) {
  const exit = exits.find(e => e.id === id)
  if (!exit || !raid.p.haul || raid.arena || raid.practice || raid.trial ||
      raid.p.escape || exitStatus(exit, raid.p, raid.power)) return null
  cancelFirstSearch(raid)
  setVia(raid, [])
  raid.waypoint = raid.autoExit = null
  raid.routeChosen = true
  raid.selectedExit = exit
  return exit
}

export function nextAward(haul) {
  const next = evacuation.steps[haul.level]
  if (!next) return null
  return {
    sites: Math.max(0, next.sites - haul.sites),
    value: Math.max(0, next.value - haul.exposed),
    award: next.award,
  }
}
