import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collisionMap } from '../tools/collision-map.mjs'
import { transit } from '../src/transit.js'
import { entries } from '../src/basin.js'
import { containers } from '../src/content/maps/index.js'
import { searchPoint } from '../src/content/maps/furnishing.js'
import { sites } from '../src/valley.js'
import { SpatialGrid } from '../src/simulation/spatial.js'
import { inReach } from '../src/simulation/interaction.js'
import { RAID_SECONDS } from '../src/simulation/timing.js'
import { guideFirstSearch, cancelFirstSearch, guideExtraction } from '../src/online/raidGuide.js'
import { approachBox } from '../src/atlas.js'
import { base, distance, move, floorAt, clearLine } from '../src/rules.js'
import { desks, initOutpost, visit } from '../src/outpost.js'

const solids = collisionMap()
const nav = transit(solids)
const crates = containers.map(c => ({ ...c, contents: [] }))

function firstTrip(entry) {
  const p = { ...entry, y: 0, height: 1.69, ground: true, bag: [], secured: [], haul: {}, clock: RAID_SECONDS }
  p.y = floorAt(p, solids)
  const crates = containers.map(c => ({
    ...c, available: distance(c, p) < 120, opened: false,
    get contents() { throw Error('引导不能读取未揭晓的物资') },
  }))
  const caseIndex = new SpatialGrid(24)
  for (const c of crates) caseIndex.update(c)
  return { profile: { mission: 0 }, p, crates, nav, caseIndex, world: { solids } }
}

test('十个出生点均能按新手指引步行到第一个箱子，可直接搜索，不读取箱内物资', () => {
  for (const entry of entries) {
    const raid = firstTrip(entry)
    const { p, crates } = raid
    const pin = guideFirstSearch(raid)
    assert.ok(pin, entry.name)
    assert.equal(raid.waypoint, pin)
    const box = crates[pin.boxId]
    assert.ok(box.available && !box.opened && !box.base && !['机密箱','保险箱'].includes(box.name))
    for (const node of nav.route(p, pin)) {
      let steps = 0
      while (distance(p, node) > 0.06 && steps++ < 75) {
        const a = Math.atan2(node.x - p.x, node.z - p.z)
        move(p, 0.07 * Math.sin(a), 0.07 * Math.cos(a), solids, 0.32, p.height)
        p.y = floorAt(p, solids)
      }
      assert.ok(distance(p, node) < 0.13, entry.name)
    }
    assert.ok(inReach(p, box, solids), entry.name)
    p.searches = 1
    p.haul.bonus = 6500
    guideFirstSearch(raid)
    assert.equal(raid.waypoint, null)
    assert.ok(guideExtraction(raid), entry.name)
  }
})

test('引导只选同步到的普通箱，跳过空箱、失效目标，玩家自选标记和训练优先', () => {
  const raid = firstTrip(entries[0])
  for (const c of raid.crates) if (distance(c, raid.p) < 15) c.available = false
  const pin = guideFirstSearch(raid)
  const box = raid.crates[pin.boxId]
  assert.ok(distance(raid.p, box) >= 15)
  box.available = false
  guideFirstSearch(raid)
  assert.equal(raid.waypoint, null)
  const custom = { x: 0, z: 8 }
  for (const patch of [{ waypoint: custom }, { routeChosen: true }, { profile: { mission: 1 } },
    { trial: true }, { practice: true }, { arena: {} }, { via: custom }, { selectedExit: {} }]) {
    const r = Object.assign(firstTrip(entries[0]), patch)
    assert.equal(guideFirstSearch(r), undefined)
    assert.equal(r.waypoint, patch.waypoint)
  }
  const active = firstTrip(entries[0])
  guideFirstSearch(active)
  active.waypoint = custom
  cancelFirstSearch(active)
  assert.equal(active.waypoint, custom)
  active.waypoint = null
  assert.equal(guideFirstSearch(active), undefined)
})

test('外围十二个地点使用独立登记箱，每个登记箱均在其所属区域内', () => {
  assert.equal(desks.length, sites.length)
  assert.equal(new Set(desks).size, sites.length)
  for (const [i, id] of desks.entries()) {
    const [x, z, name] = sites[i]
    assert.ok(crates[id] && distance({ x, z }, crates[id]) < 58, name)
  }
})

// Walk actual player-sized steps along the plotted route. The desk must be
// reachable and visible even when this round did not roll any cargo in it.
for (const [site, id] of desks.entries()) {
  const box = crates[id]
  test(sites[site][2] + '从各入口可步行至登记处，空箱可登记且每局只登记一次', () => {
    for (const entry of entries) {
      const q = initOutpost(base())
      const p = { ...entry, ground: true, y: 0 }
      p.y = floorAt(p, solids)
      const pin = approachBox({ p, crates, nav, world: { solids } }, box)
      assert.equal(pin?.boxId, id, entry.name)
      const path = nav.route(p, pin)
      assert.ok(path.length || distance(p, pin) < 1, entry.name)
      for (const node of path) {
        let steps = 0
        while (distance(p, node) > 0.06 && steps++ < 75) {
          const a = Math.atan2(node.x - p.x, node.z - p.z)
          move(p, 0.07 * Math.sin(a), 0.07 * Math.cos(a), solids, 0.32, 1.69)
          p.y = floorAt(p, solids)
        }
        assert.ok(distance(p, node) < 0.13 && Math.abs(node.y - p.y) < 0.8, entry.name + JSON.stringify(node))
      }
      assert.ok(distance(p, box) < 2.85 && Math.abs(p.y - box.base) < 1.15, entry.name)
      assert.ok(clearLine({ ...p, y: p.y + 1.69 }, searchPoint(box), solids), entry.name)
      assert.equal(visit(q, { ...p, y: p.y + 4.2 }, site, box), false)
      assert.equal(visit(q, { ...p, x: box.x + 4 }, site, box), false)
      assert.ok(visit(q, p, site, box), entry.name)
      assert.equal(visit(q, p, site, box), false)
      assert.deepEqual(p.inspections, [site])
    }
  })
}
