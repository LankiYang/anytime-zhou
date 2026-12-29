// Target an open exit, then sample 100 positions at 18 cm intervals
// perpendicular to the original route. This stresses off-route replanning.
// The coordinates are a synthetic camera trace and ignore player collision.
import { performance } from 'node:perf_hooks'
import { spillwayWorld } from '../server/map.js'
import { transit } from '../src/transit.js'
import { nearestExit } from '../src/online/raidGuide.js'
import { journey } from '../src/atlas.js'
import { dispatch } from '../src/dispatch.js'

const world = spillwayWorld()
const nav = transit(world.solids)
const cached = !process.argv.includes('--forward')
if (!cached) delete nav.routeToExit
const ms = n => +n.toFixed(3)
const runs = world.map.entries.map(entry => {
  const p = { ...entry, y: 0, bag: [], secured: [], clock: 1780, dispatch: dispatch(61214) }
  const exit = nearestExit(p, -1)
  const raid = { p, world, nav, queue: [], power: -1, quiet: false,
    manifest: p.dispatch, selectedExit: exit, autoExit: exit }
  const costs = []
  const init = performance.now()
  journey(raid, false, true, false)
  const initialMs = ms(performance.now() - init)
  const length = raid.course.path.length
  const yaw = Math.atan2(exit.x - p.x, exit.z - p.z) + Math.PI * 0.5
  for (let i = 0; i < 100; i++) {
    p.x += Math.sin(yaw) * 0.18
    p.z += Math.cos(yaw) * 0.18
    const time = performance.now()
    journey(raid, false, true, false)
    costs.push(performance.now() - time)
  }
  costs.sort((a, b) => a - b)
  return { entry: entry.name, exit: exit.id, length, initialMs, over3ms: costs.filter(x => x > 3).length,
    p95: ms(costs[94]), max: ms(costs[99]), totalMs: ms(costs.reduce((a,b) => a+b, 0)) }
})
console.log(JSON.stringify({ cached, runs }, null, 2))
