import { approachBox } from '../atlas.js'
import { RAID_SECONDS } from '../simulation/timing.js'
import { distance } from '../simulation/geometry.js'
import { exitStatus } from '../basin.js'
import { exits } from '../content/maps/index.js'
import { evacuation } from '../content/raidBalance.js'

// Offer one nearby, ordinary case for the first contract. Only use public
// container state. Never inspect its contents, grade or assignment. Plan
// once, respecting manual pins even when the user clears them immediately.
export function guideFirstSearch(raid) {
  const { p, firstSearch } = raid
  if (firstSearch === null) return
  const stop = !p.haul || raid.arena || raid.practice || raid.trial || p.escape || p.searches ||
    raid.profile.mission !== 0 || raid.routeChosen || raid.selectedExit || raid.via || raid.queue?.length ||
    (raid.waypoint && raid.waypoint !== firstSearch)
  if (firstSearch) {
    const box = raid.crates[firstSearch.boxId]
    if (stop || raid.waypoint !== firstSearch || !box?.available || distance(p, box) > 100) cancelFirstSearch(raid)
    return
  }
  if (stop || p.clock < RAID_SECONDS - 120) return
  raid.firstSearch = null
  const choices = raid.caseIndex.around(p, 90)
    .filter(c => c.available && !c.opened && !c.base && c.name !== '机密箱' && c.name !== '保险箱')
    .sort((a, b) => distance(p, a) - distance(p, b))
  for (const box of choices.slice(0, 5)) {
    const pin = approachBox(raid, box)
    if (!pin || (distance(p, pin) > 2 && !raid.nav.route(p, pin, undefined, 3500).length)) continue
    return raid.waypoint = raid.firstSearch = pin
  }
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

export function nextAward(haul) {
  const next = evacuation.steps[haul.level]
  if (!next) return null
  return {
    sites: Math.max(0, next.sites - haul.sites),
    value: Math.max(0, next.value - haul.exposed),
    award: next.award,
  }
}
