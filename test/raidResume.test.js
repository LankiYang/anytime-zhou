import test from 'node:test'
import assert from 'node:assert/strict'
import { createRoom } from '../server/room.js'
import { spillwayWorld } from '../server/map.js'
import { buyQuote } from '../src/exchange.js'
import { kitQuote, outfit } from '../src/kit.js'
import { gearId, parts } from '../src/kitCatalog.js'
import { loadProfile } from '../src/application/profile.js'
import { beginRun, saveRun, finishRun } from '../src/application/expedition.js'
import { newPlayer } from '../src/simulation/player.js'
import { issueRelief, needsRelief, reclaimRelief, reliefDelay } from '../src/simulation/room/relief.js'
import { moveGear } from '../src/simulation/room/raidGear.js'
import { fallenPack } from '../src/simulation/room/inventory.js'
import { TICK_HZ, reconnectSeconds } from '../src/simulation/timing.js'

function broke() {
  const q = loadProfile().profile
  q.credits = q.gear.weapon = 0
  q.gearUids = {}
  return q
}

test('掉线四分钟重进同一撤离局，保留借用枪和弹药，超时才结算一次', () => {
  const q = broke()
  q.credits = 950 // nominal value, below the actual offer
  const graceTicks = TICK_HZ * reconnectSeconds('squad')
  assert.equal(reconnectSeconds('duel'), 45)
  const room = createRoom({ id: 'resume', seed: 10, world: spillwayWorld(), graceTicks })
  const a = room.admit('A', q)
  const first = a.read().self
  assert.equal(first.relief, true)
  assert.equal(first.slot, 2)
  assert.ok(first.ammo > 0)
  assert.equal(first.reserve, 2 * first.ammo)
  a.close()
  for (let i = 0; i < 240 * TICK_HZ; i++) room.step()
  const b = room.connect('A')
  assert.equal(q.runs, 0)
  assert.equal(b.read().self.ammo, first.ammo)
  b.close()
  for (let i = 0; i <= graceTicks; i++) room.step()
  assert.equal(q.runs, 1)
  assert.equal(q.gear.sidearm, 0)
  assert.equal(q.credits, 950)
})

test('借用枪不能丢弃、进存档、掉落或带出，拿到长枪恢复正常反应时间', () => {
  const q = broke(),
    p = newPlayer(q)
  beginRun(q, p)
  issueRelief(q, p)
  assert.ok(reliefDelay(p) > 0)
  assert.equal(
    moveGear(
      { p, inventory: 0 },
      { inventory: 0, type: 'swap', src: { key: 'equipped', slot: 'sidearm' }, dst: { key: 'ground' } },
      [],
      () => {},
    ),
    'denied',
  )
  saveRun(q, p)
  assert.equal(q.pending.gear.sidearm, 0)
  p.gear.weapon = 1
  assert.equal(reliefDelay(p), 0)
  reclaimRelief(p)
  assert.ok(!fallenPack(p, []).contents.includes('modsidearm1'))
  finishRun(q, p, true)
  assert.equal(q.gear.sidearm, 0)
  assert.equal(q.gear.weapon, 1)
})

test('有枪可用或买得起基础手枪时不发放', () => {
  const current = buyQuote(broke(), 'modsidearm1').cost
  for (const patch of [{ credits: current }, { stash: ['modsidearm1'] }, { prepared: ['modsidearm1'] },
    { secured: ['modsidearm1'] }, { stash: ['modweapon1'] }]) {
    const q = Object.assign(broke(), patch),
      p = newPlayer(q)
    issueRelief(q, p)
    assert.ok(!p.relief)
  }
})

test('借用枪交还后不计入行动损失，整局未搜获时没有虚增净值', () => {
  for (const win of [false, true]) {
    const q = broke()
    const p = newPlayer(q)
    beginRun(q, p)
    issueRelief(q, p)
    assert.equal(p.relief, true)
    reclaimRelief(p)
    const report = finishRun(q, p, win)
    assert.equal(report.spent, 0)
    assert.equal(report.netValue, 0)
    assert.equal(q.credits, 0)
  }
})

test('借枪按当前实际补购价判断，回收价到少一块钱之间仍能借，恰好买得起时停发', () => {
  const id = gearId('sidearm', 1)
  for (let runs = 0; runs < 50; runs++) {
    const q = broke()
    q.runs = runs
    const plan = outfit(q)
    plan.gear.sidearm = 1
    const price = buyQuote(q, id).cost
    assert.ok(price > parts[id].value)
    for (const credits of [parts[id].value, price - 1, price]) {
      q.credits = credits
      const ticket = kitQuote(q, plan)
      assert.equal(ticket.cost, price)
      assert.equal(ticket.ready, credits >= price)
      assert.equal(needsRelief(q, q.gear, q.prepared, q.secured), !ticket.ready)
    }
  }
})

test('已买完廉价枪时按在售的下一档报价核算，发借枪不修改钱包和市场库存', () => {
  const q = broke(), id = gearId('sidearm', 1)
  const offer = buyQuote(q, id)
  q.credits = offer.cost
  q.exchange.purchased[id] = offer.available - 1
  assert.ok(buyQuote(q, id).cost > q.credits)
  assert.equal(needsRelief(q, q.gear, q.prepared, q.secured), true)
  q.exchange.purchased[id]++
  assert.equal(buyQuote(q, id), null)
  const other = Math.min(...Object.keys(parts)
    .filter(k => ['weapon', 'sidearm'].includes(parts[k].k))
    .map(k => buyQuote(q, k)?.cost ?? Infinity))
  assert.ok(Number.isFinite(other) && other > q.credits)
  q.credits = other
  assert.equal(needsRelief(q, q.gear, q.prepared, q.secured), false)
  q.credits--
  const before = structuredClone(q)
  const p = newPlayer(q)
  issueRelief(q, p)
  assert.equal(p.relief, true)
  assert.deepEqual(q, before)
})
