// Full-size navigation and room smoke test. Only normal player commands go
// into the room. Optional patrol stress run: follow the same directions without
// aiming, shooting, healing or sprinting. No other players, network or purchases.
import assert from 'node:assert/strict'
import { spillwayWorld } from '../../server/map.js'
import { createRoom } from '../../server/room.js'
import { loadProfile } from '../../src/application/profile.js'
import { approachBox } from '../../src/atlas.js'
import { guideExtraction, guideFirstSearch } from '../../src/online/raidGuide.js'
import { command } from '../../src/simulation/protocol.js'
import { SpatialGrid } from '../../src/simulation/spatial.js'
import { distance } from '../../src/simulation/geometry.js'
import { EXIT_SECONDS, TICK_HZ } from '../../src/simulation/timing.js'
import { transit } from '../../src/transit.js'

const world = spillwayWorld()
const nav = transit(world.solids)
const patrols = process.argv.includes('--patrols')
const seed = Number(process.argv.slice(2).find(s => s !== '--patrols') ?? 61214)
const seconds = ticks => +(ticks / TICK_HZ).toFixed(2)

function opening(entry) {
  const id = 'opening-' + entry
  const spawn = world.map.entries[entry]
  const room = createRoom({ id, world, seed, patrols })
  const { profile } = loadProfile()
  const start = profile.credits
  const peer = room.admit('visitor', profile, entry)
  const crates = world.map.containers.map(c => ({ ...c }))
  const index = new Map(crates.map(c => [c.id, c]))
  const caseIndex = new SpatialGrid(24)
  for (const c of crates) caseIndex.update(c)
  const raid = { profile, nav, crates, world, caseIndex }
  const eliminated = Symbol('eliminated')
  const visited = new Set()
  let seq = 0, frame, first, complete, firstShot, firstHit, exit
  function advance(n) {
    for (let i = 0; i < n; i++) room.step()
    frame = peer.read()
    if (patrols && frame.result?.reason === 'eliminated') throw eliminated
    if (frame.finished) return
    if (patrols) {
      if (frame.players.some(other => other.bot && other.audible)) firstShot ??= seconds(room.tick)
      if (frame.self.hurtTick && !frame.self.fallLoss) firstHit ??= seconds(frame.self.hurtTick)
    }
    raid.p = frame.self
    raid.p.clock = raid.p.remaining
    raid.power = raid.p.power
  }
  function send(type, fields, ticks = 1) {
    assert.equal(peer.send(command(id, ++seq, type, fields)), 'queued')
    advance(ticks)
    assert.deepEqual(frame.receipts.at(-1), { seq, code: 'ok' }, spawn.name + ' ' + type)
  }
  function walk(to) {
    const goal = { ...to, y: to.y ?? to.base ?? 0 }
    const path = to === raid.selectedExit ? nav.routeToExit(raid.p, goal) : nav.route(raid.p, goal)
    assert.ok(path.length || distance(raid.p, to) < 2, spawn.name + ' cannot reach ' + to.name)
    for (const node of path) {
      let attempts = 0
      while (distance(raid.p, node) > 0.16) {
        const { x, z } = raid.p
        assert.ok(attempts++ < 30, spawn.name + ' stalled at ' + [x, z] + ' heading to ' + [node.x, node.z])
        send('move', {
          dx: 0, dz: Math.min(1, distance(raid.p, node) * 3),
          yaw: Math.atan2(x - node.x, z - node.z), run: false, crouch: false,
        }, 3)
      }
    }
    send('move', { dx: 0, dz: 0, yaw: raid.p.yaw, run: false, crouch: false }, 8)
  }
  function follow() {
    advance(1)
    while (!raid.p.haul.bonus) {
      assert.ok(visited.size < 5, spawn.name + ' could not complete the first contract')
      for (const c of crates) c.available = false
      for (const row of frame.containers) {
        const c = index.get(row.id)
        if (c) Object.assign(c, { available: !row.empty, opened: row.opened })
      }
      const pin = !visited.size ? guideFirstSearch(raid) : caseIndex.around(raid.p, 110)
        .filter(c => c.available && !c.opened && !c.base && !visited.has(c.id) &&
          c.name !== '机密箱' && c.name !== '保险箱')
        .sort((a, b) => distance(raid.p, a) - distance(raid.p, b))
        .map(box => approachBox(raid, box)).find(Boolean)
      assert.ok(pin, spawn.name + ' missing supply pin')
      const box = crates[pin.boxId].id
      walk(pin)
      first ??= seconds(room.tick)
      visited.add(box)
      send('open', { box })
      for (let i = 0; i < TICK_HZ * 15 && frame.search?.items.length < frame.search?.total; i += 4) advance(4)
      const { items, revision, total } = frame.search
      assert.equal(items.length, total)
      send('gather', { box, count: total, revision, inventory: raid.p.inventory })
      send('close')
      guideFirstSearch(raid)
    }
    complete = seconds(room.tick)
    exit = guideExtraction(raid)
    assert.ok(exit, spawn.name + ' missing return pin')
    walk(exit)
    const { exposed, cash } = raid.p.haul
    advance(EXIT_SECONDS * TICK_HZ + 2)
    assert.ok(frame.finished && frame.result.win, spawn.name + ' did not extract at ' + exit.id)
    assert.equal(frame.result.departed, exit.id)
    assert.equal(frame.result.value, exposed)
    assert.equal(profile.credits - start, cash)
    assert.equal(profile.mission, 1)
  }
  try {
    follow()
  } catch (e) {
    if (e !== eliminated) throw e
    assert.equal(profile.credits, start)
    assert.equal(profile.mission, 0)
    assert.equal(frame.result.value, 0)
  }
  assert.equal(profile.runs, 1)
  assert.equal(profile.pending, undefined)
  return { entry: spawn.name, exit: exit?.id, cases: visited.size, first, complete, seconds: frame.result.seconds,
    goods: frame.result.value, cash: profile.credits - start, commands: seq,
    ...(patrols && { firstShot, firstHit, reason: frame.result.reason, net: frame.result.netValue }) }
}
const runs = world.map.entries.map((_, i) => opening(i))
console.log(JSON.stringify({ seed, ...(patrols && { patrols }), runs }, null, 2))
