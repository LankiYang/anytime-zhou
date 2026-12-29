// Same route and greedy, grid-aware pickup order on both revisions.
// No walking, enemies, vendor purchases or real user profiles.
import { pathToFileURL } from 'node:url'
import { extractionLevel } from '../../src/rules.js'
import { evacuation } from '../../src/content/raidBalance.js'
import { currentMap } from '../../src/content/maps/index.js'
import { loadProfile } from '../../src/application/profile.js'
import { newPlayer } from '../../src/simulation/player.js'
import { storeLoot, worth } from '../../src/cargo.js'
import { openContainer, advanceSearch } from '../../src/simulation/loot.js'
import { dispatch, loadCases, stream } from '../../src/dispatch.js'
import { STEP } from '../../src/simulation/timing.js'

const points = [1, 3, 5, 8]
const cuts = evacuation.steps.map(step => step.value)
const round = n => Number(n.toFixed(3))
function summarize(list) {
  const sorted = list.map(row=>row.value).sort((a,b)=>a-b)
  const mean = k => round(list.reduce((s, row) => s+row[k], 0) / list.length)
  return {
    n: list.length,
    p10: sorted[Math.floor(list.length * .1)],
    median: sorted[Math.floor(list.length * .5)],
    p90: sorted[Math.floor(list.length * .9)],
    reached: cuts.map((_, i) => round(list.filter(r => r.level > i).length / list.length)),
    meanAward: mean('award'),
    meanItems: mean('items'),
    meanSeconds: mean('time'),
    threeItems: round(list.filter(row => row.items >= 3).length / list.length),
  }
}

export function routes(samples = 1000, seed = 61214) {
  const rng = stream(seed)
  const { profile } = loadProfile()
  const entries = currentMap.entries.map(p => ({
    name:p.name,
    order:currentMap.containers.map((c,i) => ({...c, i, d:Math.hypot(c.x-p.x,c.z-p.z)}))
      .filter(c=>c.base === 0 && !['机密箱','保险箱'].includes(c.name))
      .sort((a,b)=>a.d-b.d).slice(0,points.at(-1)).map(c=>c.i),
    results: Object.fromEntries(points.map(n=>[n,[]])),
  }))
  for (let i=0; i<samples; i++) {
    const boxes = loadCases(currentMap.containers,dispatch(Math.floor(rng()*4294967296)))
    for (const {order, results} of entries) {
      const p = newPlayer(profile)
      let ticks = 0, sites = 0
      for (const [index, id] of order.entries()) {
        const box = {...boxes[id], contents:boxes[id].contents.slice()}
        if (box.contents.length) sites++
        openContainer(box)
        while (box.revealed < box.contents.length) {
          const scan = advanceSearch(box,STEP)
          ticks++
          if (scan.id) storeLoot(p,scan.id)
        }
        if (results[index+1]) {
          const value = worth(p.bag)
          const level = extractionLevel(value, sites)
          results[index+1].push({ value, items: p.bag.length, time: ticks * STEP,
            level, award: evacuation.steps[level-1]?.award ?? 0 })
        }
      }
    }
  }
  return {
    samples, seed, cuts,
    overall:Object.fromEntries(points.map(n=>[n,summarize(entries.flatMap(e=>e.results[n]))])),
    five:entries.map(e=>({name:e.name,...summarize(e.results[5])})),
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(routes(Number(process.argv[2] || 1000)),null,2))
