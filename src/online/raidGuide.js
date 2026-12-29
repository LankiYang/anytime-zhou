import { exitStatus } from '../basin.js'
import { exits } from '../content/maps/index.js'
import { evacuation } from '../content/raidBalance.js'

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
