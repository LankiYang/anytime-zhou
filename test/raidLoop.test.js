import test from 'node:test'
import assert from 'node:assert/strict'
import { observeMatch } from '../src/online/behavior.js'
import { lootChoices } from '../src/online/lootChoices.js'
import { shortRaid, visible } from './fixtures/raidLoop.js'
import { storeLoot, worth } from '../src/cargo.js'
import { command, isCommand } from '../src/simulation/protocol.js'
import { gatherLoot, advanceSearch, openContainer } from '../src/simulation/loot.js'
import { registerSearch } from '../src/simulation/room/inventory.js'
import { EXIT_SECONDS, TICK_HZ } from '../src/simulation/timing.js'
import { raidProgress, sell } from '../src/rules.js'
import { loadProfile } from '../src/application/profile.js'
import { applyKit, kitQuote, outfit } from '../src/kit.js'
import { freightPay, tallyPay } from '../src/dispatch.js'
import { chooseReturn, guideExtraction, nearestExit, nextAward, returnOffer } from '../src/online/raidGuide.js'
import { exits } from '../src/content/maps/index.js'
import { exitStatus } from '../src/basin.js'

function act(step, a, type, fields = {}, code = 'ok') {
  const seq = a.read().received + 1
  assert.equal(a.send(type, fields), 'queued')
  step()
  const frame = a.read()
  assert.deepEqual(frame.receipts.at(-1), { seq, code })
  return frame
}
function supply(step, a) {
  act(step, a, 'open', { box: 'supply' })
  step(120)
  return act(step, a, 'gather', visible(a.read()))
}

test('同一批次只转移请求时可见的格子，也不能伪造价格、掉落或数量', () => {
  const { start, step } = shortRaid()
  const a = start()
  const view = act(step, a, 'open', { box: 'supply' })
  const request = { ...visible(view), count: 1 }
  for (const patch of [{ count: 0 }, { count: 1.5 }, { count: -1 }, { cash: 10 }, { items: ['gold'] }, { to: 'safe' }])
    assert.equal(isCommand(command('loop', 2, 'gather', { ...request, ...patch })), false)
  act(step, a, 'gather', request, 'hidden')
  step(28)
  const seen = a.read()
  assert.equal(seen.search.items.length, 1)
  step(57)
  const more = a.read().search.items
  assert.ok(more.length > 1)
  const { self, search } = act(step, a, 'gather', request)
  assert.deepEqual(self.bag, seen.search.items)
  assert.deepEqual(search.items, more.slice(1))
  assert.equal(search.revision, 1)
  act(step, a, 'gather', { ...request, revision: 1 }, 'stale')
  act(step, a, 'close')
  act(step, a, 'gather', request, 'out-of-range')
})

test('两个玩家同帧收取同一箱，一次库存变更且只交付给一人', () => {
  const { start, step } = shortRaid()
  const a = start(), b = start('B')
  for (const p of [a, b]) assert.equal(p.send('open', { box: 'supply' }), 'queued')
  step(120)
  const items = a.read().search.items
  assert.equal(items.length, 4)
  assert.deepEqual(items, b.read().search.items)
  for (const p of [a, b]) assert.equal(p.send('gather', visible(p.read())), 'queued')
  step()
  const [x, y] = [a.read(), b.read()]
  assert.deepEqual([x, y].map(s => s.receipts.at(-1).code).sort(), ['ok', 'stale'])
  assert.deepEqual([...x.self.bag, ...y.self.bag].sort(), items.sort())
  assert.equal(x.self.inventory + y.self.inventory, 1)
  assert.equal(x.search.revision, 1)
  assert.equal(y.search.total, 0)
  assert.equal(x.players[0].haul, undefined)
  assert.equal(y.players[0].haul, undefined)
  x.self.haul.exposed = -1
  assert.ok(a.read().self.haul.exposed >= 0)
})

test('一格空位时优先单位价值，锁定和未揭晓物品留在原处，满包不改版本', () => {
  const player = { bag: [], layout: { bag: [] }, capacity: 12 }
  while (player.bag.length < 100 && storeLoot(player, 'wire')) { /* fill */ }
  assert.ok(player.bag.length > 0 && player.bag.length < 100)
  player.bag.pop()
  player.layout.bag.pop()
  const box = {
    contents: ['wire', 'watch', 'drive', 'gold'], opened: true, revealed: 3, revision: 0,
    layout: { contents: [0, 1, 2, 3].map(x => ({ x, y: 0 })) },
  }
  box.layout.contents[2].locked = true
  assert.equal(gatherLoot(player, box, 3, 0), 'ok')
  assert.equal(player.bag.at(-1), 'watch')
  assert.deepEqual(box.contents, ['wire', 'drive', 'gold'])
  assert.equal(box.layout.contents[1].locked, true)
  assert.equal(box.revealed, 2)
  assert.equal(gatherLoot(player, box, 2, 1), 'full')
  assert.equal(box.revision, 1)
  assert.equal(box.contents.length, 3)
})

test('取走第一格只获得一次加速，反复开箱、散落和遗留背包不能刷带出档位', () => {
  const box = { id: 'x', contents: ['wire', 'wire'] }
  const p = { searches: 0, bag: [], layout: { bag: [] }, capacity: 12 }
  openContainer(box)
  assert.equal(advanceSearch(box, .24).id, 'wire')
  assert.equal(gatherLoot(p, box, 1, 0), 'ok')
  assert.ok(advanceSearch(box, .24).progress < 1)
  assert.equal(advanceSearch(box, .15).id, 'wire')
  const seat = { p, searched: new Set() }, searching = new Set()
  for (const entry of [box, box, { ...box, id: 'y', dynamic: true }, { ...box, id: 'z', fallen: true },
    { ...box, id: 'w', loose: true }, { ...box, id: 'empty', contents: [] }]) {
    seat.focus = entry
    registerSearch(seat, searching)
  }
  assert.equal(p.siteSearches, 1)
})

test('存档失败回滚整批物品、箱版本、拆盒和换弹状态，再次请求只结算一次', () => {
  let save = true
  const { start, step } = shortRaid({ persist: () => save })
  const a = start()
  act(step, a, 'open', { box: 'supply' })
  step(120)
  const before = a.read(), request = visible(before)
  const original = structuredClone(a.profile.pending)
  save = false
  const failed = act(step, a, 'gather', request, 'storage')
  assert.deepEqual(failed.search, before.search)
  assert.deepEqual(failed.self.bag, [])
  assert.equal(failed.self.inventory, before.self.inventory)
  assert.deepEqual(failed.self.haul, before.self.haul)
  assert.deepEqual(a.profile.pending, original)
  save = true
  const { self: s } = act(step, a, 'gather', request)
  assert.equal(s.bag.length, 4)
  assert.equal(s.ammoLevel, 1)
  assert.equal(s.reload, 0)
  const use = { key: 'bag', index: s.bag.indexOf('ammo556_3'), inventory: s.inventory }
  save = false
  const rolled = act(step, a, 'use', use, 'storage').self
  for (const key of ['bag', 'inventory', 'haul', 'ammo', 'reserve', 'reload', 'ammoLevel', 'action'])
    assert.deepEqual(rolled[key], s[key], key)
  save = true
  const upgrading = act(step, a, 'use', use).self
  assert.ok(upgrading.reload > 0)
  assert.equal(upgrading.ammoLevel, 1)
  assert.equal(upgrading.haul.exposed, s.haul.exposed - worth(['ammo556_3']))
  step(180)
  const after = a.read().self
  assert.equal(after.ammoLevel, 3)
  assert.equal(after.ammo + after.reserve, s.ammo + s.reserve + 30)
  assert.equal(after.bag.length, 3)
})

test('撤离前调整安全箱实时改变风险和奖励，撤离收据、存档重试和重连金额一致', () => {
  let save = true
  const { start, step, room } = shortRaid({ exit: true, persist: () => save })
  const a = start(), credits = a.profile.credits
  let { self } = supply(step, a)
  assert.equal(self.haul.cash, 7400)
  assert.equal(self.haul.progress, 3)
  act(step, a, 'open', { box: 'cache' })
  step(38)
  self = act(step, a, 'gather', visible(a.read())).self
  assert.equal(self.haul.level, 2)
  assert.equal(self.haul.cash, 8700)
  const expected = self.haul
  self = act(step, a, 'secure', { index: self.bag.indexOf('gold'), inventory: self.inventory }).self
  assert.equal(self.haul.safe, worth(['gold']))
  assert.equal(self.haul.cash, 7400)
  self = act(step, a, 'restore', { index: self.secured.indexOf('gold'), inventory: self.inventory }).self
  assert.deepEqual(self.haul, expected)
  save = false
  step(EXIT_SECONDS * TICK_HZ - room.tick)
  assert.equal(room.settled('A'), false)
  assert.equal(a.profile.credits, credits)
  save = true
  step(20)
  const { result } = a.read()
  assert.equal(result.win, true)
  assert.equal(result.value, expected.exposed + expected.safe)
  assert.equal(result.nextMission, 1)
  assert.equal(result.spent, 0)
  assert.equal(result.netValue, result.value + expected.cash)
  assert.equal(result.bonus + result.award + result.bounty + result.freight, expected.cash)
  assert.equal(a.profile.credits, credits + expected.cash)
  assert.equal(a.profile.mission, 1)
  const again = room.connect('A')
  step(30)
  assert.deepEqual(again.read().result, result)
  assert.equal(a.profile.credits, credits + expected.cash)
})

test('未撤离只保留安全箱，不支付奖金。自定义训练完全隔离', () => {
  for (const practice of [false, true]) {
    const { start, step } = shortRaid({ practice })
    const a = start(), credits = a.profile.credits
    const { self } = supply(step, a)
    const packed = act(step, a, 'secure', { inventory: self.inventory, index: self.bag.indexOf('watch') }).self
    const { result } = act(step, a, 'abandon')
    assert.equal(result.win, false)
    assert.equal(a.profile.credits, credits)
    assert.equal(a.profile.mission, 0)
    assert.equal(result.award, undefined)
    if (practice) {
      assert.equal(packed.haul, undefined)
      assert.deepEqual(result.found, [])
      assert.equal(result.lost, undefined)
      assert.equal(result.netValue, undefined)
      assert.equal(result.spent, undefined)
    } else {
      assert.equal(result.lost, packed.haul.exposed)
      assert.deepEqual(result.found, ['watch'])
      assert.equal(result.value, packed.haul.safe)
      assert.equal(result.spent, 2600)
      assert.equal(result.netValue, result.value - result.spent)
    }
  }
})

test('自带物资和安全箱不计入档位，击败奖励有上限，按最终持有量选最高一档', () => {
  const p = { bag: ['core', 'gold'], secured: ['drive'], layout: { bag: [{ brought: true }, {}] },
    kills: 2, botKills: 1, siteSearches: 0 }
  const zero = raidProgress(p, 1)
  assert.equal(zero.award, 0)
  assert.equal(zero.bounty, 0)
  assert.equal(zero.exposed, worth(['gold']))
  assert.equal(zero.safe, worth(['drive']))
  assert.equal(zero.bonus, 12500)
  assert.deepEqual(nextAward(zero), { value: 0, sites: 1, award: 900 })
  p.siteSearches = 2
  const tier2 = raidProgress(p)
  assert.equal(tier2.award, 2200)
  assert.equal(tier2.bounty, 1300)
  p.bag.push('gold')
  p.siteSearches = 3
  assert.equal(raidProgress(p).award, 4000)
  p.kills = 6
  p.bag.push('core')
  p.siteSearches = 4
  const top = raidProgress(p)
  assert.equal(top.award, 6500)
  assert.equal(top.bounty, 2000)
  assert.equal(nextAward(top), null)
})

test('实战中搜到弹药、击败另一名玩家并带走战利品，额外奖励仅在安全撤离后入账', () => {
  const { start, step, room } = shortRaid({ exit: true })
  const a = start(), b = start('B', undefined, { x: 0, z: 32.7, yaw: Math.PI, y: 0 })
  const initial = a.profile.credits
  const loot = supply(step, a)
  assert.equal(loot.self.haul.bounty, 0)
  act(step, a, 'close')
  for (let n = 0; n < 5 && !b.read().finished; n++) {
    act(step, a, 'fire', { yaw: 0, pitch: -0.25 })
    step(8)
  }
  assert.equal(b.read().result.reason, 'eliminated')
  const before = a.read()
  assert.equal(before.self.kills, 1)
  assert.equal(before.self.botKills, 0)
  assert.equal(before.self.haul.bounty, 900)
  assert.equal(before.self.damageDealt, 100)
  assert.equal(a.profile.credits, initial)
  const bag = before.containers.find(row => row.dynamic && !row.empty && !row.loose)
  assert.ok(bag)
  act(step, a, 'open', { box: bag.id })
  step(60)
  assert.ok(a.read().search.items.length)
  const picked = act(step, a, 'gather', visible(a.read()))
  assert.ok(picked.self.haul.exposed > before.self.haul.exposed)
  assert.equal(picked.self.haul.sites, 1)
  assert.equal(a.profile.credits, initial)
  step(EXIT_SECONDS * TICK_HZ - room.tick)
  const { result } = a.read()
  assert.equal(result.win, true)
  assert.equal(result.bounty, 900)
  assert.equal(result.damageDealt, 100)
  assert.equal(a.profile.credits - initial, picked.self.haul.cash)
  assert.deepEqual(room.connect('A').read().result, result)
})

test('查齐货物后只预估当前出口的额外运费，结算以实际离开的站点为准', () => {
  const p = { bag: [], secured: [], dispatch: { destination: 'D', premium: 3000 }, shipments: 2, atExit: 'D' }
  assert.equal(raidProgress(p).cash, 0)
  p.shipments++
  assert.equal(raidProgress(p).cash, tallyPay + 3000)
  assert.equal(freightPay(p, false), 0)
  p.atExit = null
  assert.equal(raidProgress(p).cash, tallyPay)
  p.atExit = 'D'
  p.departed = 'A'
  assert.equal(raidProgress(p).cash, tallyPay)
  p.atExit = 'A'
  p.departed = 'D'
  assert.equal(raidProgress(p).cash, tallyPay + 3000)
})

test('路线跳过有条件的关闭出口，尊重手动路线、清除、训练和临近超时', () => {
  const p = { x: 1, z: 2, y: 0, bag: [], secured: [], clock: 1600, haul: { level: 1, bonus: 0 } }
  const open = { id: 'A', x: 35, z: 0 }
  const pass = { ...open, x: 1, mode: 'pass' }
  const power = { ...open, x: 2, mode: 'power' }
  const options = [pass, power, { ...open, x: 1, base: -6 }, { ...open, x: 1, mode: 'ferry' }, open]
  assert.equal(nearestExit(p, -1, options), open)
  assert.equal(nearestExit(p, 0, options), power)
  p.secured.push('pass')
  assert.equal(nearestExit(p, -1, options), pass)
  p.secured = []
  const raid = { p, power: -1 }
  assert.equal(guideExtraction(raid), undefined)
  p.haul.level = 2
  const exit = guideExtraction(raid)
  assert.ok(exits.includes(exit))
  assert.ok(!exitStatus(exit, p, raid.power))
  assert.equal(raid.selectedExit, exit)
  raid.autoExit = raid.selectedExit = pass
  assert.equal(guideExtraction(raid), exit)
  for (const patch of [{ routeChosen: true }, { practice: true }, { trial: true }, { arena: {} },
    { waypoint: open }, { via: open }, { queue: [open] }, { selectedExit: open }]) {
    const r = { p, power: -1, ...patch }
    assert.equal(guideExtraction(r), undefined)
    assert.equal(r.selectedExit, patch.selectedExit)
  }
  p.haul.level = 0
  p.clock = 180
  assert.equal(guideExtraction({ p, power: -1 }), exit)
})

test('收空后先保护硬盘再拆弹，两次选项的代价与房间反馈逐项一致，报价不改库存', () => {
  const { start, step } = shortRaid()
  const a = start()
  const { self } = supply(step, a)
  const original = structuredClone(self)
  const [safe, upgrade] = lootChoices(self)
  assert.deepEqual(self, original)
  assert.equal(safe.id, 'drive')
  assert.equal(safe.value, 18600)
  assert.equal(safe.cost, 0)
  assert.equal(upgrade.id, 'ammo556_3')
  assert.equal(upgrade.cost, 0)
  const b = act(step, a, safe.type, { inventory: safe.inventory, index: safe.index }).self
  assert.equal(b.haul.cash, self.haul.cash - safe.cost)
  assert.deepEqual(b.secured, ['drive'])
  const [use] = lootChoices(b)
  assert.equal(use.cost, 900)
  assert.equal(use.id, 'ammo556_3')
  assert.equal(use.inventory, b.inventory)
  assert.notEqual(use.index, upgrade.index)
  act(step, a, 'use', { key: 'bag', index: upgrade.index, inventory: upgrade.inventory }, 'stale')
  const c = act(step, a, 'use', { key: 'bag', index: use.index, inventory: use.inventory }).self
  assert.ok(c.reload > 0)
  assert.equal(c.haul.cash, b.haul.cash - use.cost)
  assert.deepEqual(lootChoices(c), [])
  step(180)
  assert.equal(a.read().self.ammoLevel, 3)
})

test('拆弹导致合约和带出奖励同时失效时计入两笔，推荐不碰自带、锁定和不兼容物品', () => {
  const { start, step } = shortRaid({ contents: ['ammo556_3', 'watch', 'cell'] })
  const a = start()
  const { self } = supply(step, a)
  const [use] = lootChoices(self)
  assert.equal(use.cost, 7400)
  assert.equal(self.haul.cash, use.cost)
  assert.equal(act(step, a, 'use', { key: 'bag', index: use.index, inventory: use.inventory }).self.haul.cash, 0)
  for (const block of [{ reload: .1 }, { heal: .4 }, { switching: .3 }, { slot: 1 }, { ammoLevel: 3 }, { haul: undefined }])
    assert.deepEqual(lootChoices({ ...self, ...block }), [])
  for (const flag of ['brought', 'locked']) {
    const blocked = structuredClone(self)
    blocked.layout.bag[use.index][flag] = true
    assert.deepEqual(lootChoices(blocked), [])
  }
  self.bag[use.index] = 'ammo9_3'
  assert.deepEqual(lootChoices(self), [])
})

test('安全箱已满时不推荐保护，整箱只推荐当前武器适用的最高级弹药', () => {
  const { start, step } = shortRaid({ contents: ['drive', 'ammo556_2', 'ammo556_3', 'ammo9_3'] })
  const { self } = supply(step, start())
  self.secured = Array(4).fill('drive')
  self.layout.secured = Array.from({ length: 4 }, (_, i) => ({ zone: 'safe', x: i % 2, y: i >> 1, brought: true }))
  assert.deepEqual(lootChoices(self).map(c => c.id), ['ammo556_3'])
})

test('行动菜单就近撤离的估算扣除安全箱和借用枪，按实际出口计算货运，点击才替换路线', () => {
  const { start, step } = shortRaid()
  const a = start()
  const { self } = supply(step, a)
  const { self: packed } = act(step, a, 'secure', { inventory: self.inventory, index: self.bag.indexOf('drive') })
  const offer = returnOffer(packed)
  assert.equal(offer.cargo, 2600 + 29680 - 18600)
  assert.equal(offer.bonus, 7400)
  assert.equal(returnOffer({ ...packed, gear: { sidearm: 1 }, relief: true }).cargo, 29680 - 18600)
  assert.equal(returnOffer({ ...packed, haul: null }), null)
  assert.equal(returnOffer({ ...packed, escape: 2 }), null)
  for (const destination of ['other', offer.id]) {
    const delivering = { ...packed, shipments: 3, dispatch: { ...packed.dispatch, destination, premium: 2100 },
      haul: { ...packed.haul, cash: 7400 + tallyPay + 2100, freight: tallyPay + 2100 } }
    assert.equal(returnOffer(delivering).bonus, 7400 + tallyPay + (destination === offer.id ? 2100 : 0))
  }
  const raid = { p: { ...packed, clock: packed.remaining }, power: -1, via: {}, waypoint: {}, queue: [{}] }
  const first = structuredClone(raid)
  assert.equal(chooseReturn(raid, 'E'), null)
  assert.deepEqual(raid, first)
  assert.equal(chooseReturn(raid, offer.id).id, offer.id)
  assert.equal(raid.selectedExit.id, offer.id)
  assert.equal(raid.via, null)
  assert.equal(raid.waypoint, null)
  assert.equal(raid.routeChosen, true)
  assert.deepEqual(raid.queue, [])
})

test('同一新档失利、回收保住的货、重新配装，再连续交付搜集与击败合约', () => {
  // Reload as another lobby session would. Do not reuse a simulation actor,
  // grant credits or mark missions complete from outside the room.
  const reload = q => loadProfile(JSON.parse(JSON.stringify(q))).profile
  const first = shortRaid()
  const a = first.start()
  const plan = outfit(a.read().self)
  const opening = a.profile.credits
  const { self } = supply(first.step, a)
  act(first.step, a, 'secure', { inventory: self.inventory, index: self.bag.indexOf('drive') })
  const loss = act(first.step, a, 'abandon').result
  assert.deepEqual(loss.found, ['drive'])
  assert.equal(loss.bonus, undefined)
  const q = reload(a.profile)
  assert.deepEqual([q.runs, q.wins, q.mission, q.gear.weapon, q.credits], [1, 0, 0, 0, opening])
  assert.equal(q.stash.filter(id => id === 'drive').length, 1)
  const sold = sell(q, q.stash.indexOf('drive'))
  assert.equal(sold, loss.value)
  const ticket = kitQuote(q, plan)
  assert.ok(ticket.cost > 0 && ticket.ready)
  assert.ok(applyKit(q, plan, ticket))
  assert.equal(applyKit(q, plan, ticket), false)
  const restocked = opening + sold - ticket.cost
  assert.equal(q.credits, restocked)

  const second = shortRaid({ exit: true })
  const b = second.start('A', reload(q))
  assert.equal(b.read().self.gear.weapon, 1)
  const recovered = supply(second.step, b).self
  assert.equal(recovered.haul.safe, 0)
  assert.equal(recovered.haul.bonus, 6500)
  second.step(EXIT_SECONDS * TICK_HZ - second.room.tick)
  const cargo = b.read().result
  assert.equal(cargo.netValue, cargo.value + recovered.haul.cash)
  assert.equal(cargo.nextMission, 1)
  assert.equal(b.profile.credits, restocked + recovered.haul.cash)
  assert.equal(b.profile.stash.filter(id => id === 'drive').length, 1)

  const third = shortRaid({ exit: true })
  const c = third.start('A', reload(b.profile))
  const foes = [32.7, 30.7].map((z, i) => third.start('foe' + i, undefined, { x: 0, z, yaw: Math.PI, y: 0 }))
  const before = supply(third.step, c).self.haul
  assert.equal(before.progress, 0)
  assert.equal(before.bonus, 0)
  act(third.step, c, 'close')
  for (const [index, foe] of foes.entries()) {
    for (let n = 0; n < 6 && !foe.read().finished; n++) {
      act(third.step, c, 'fire', { yaw: 0, pitch: index ? -0.125 : -0.25 })
      third.step(8)
    }
    assert.equal(foe.read().result?.reason, 'eliminated')
    assert.equal(c.read().self.haul.progress, index + 1)
  }
  const earned = c.read().self.haul
  assert.equal(earned.bonus, 12500)
  assert.equal(earned.bounty, 1800)
  assert.equal(c.profile.credits, b.profile.credits)
  third.step(EXIT_SECONDS * TICK_HZ - third.room.tick)
  const fight = c.read().result
  assert.equal(fight.nextMission, 2)
  assert.equal(fight.netValue, fight.value + earned.cash)
  assert.equal(fight.award + fight.bounty + fight.bonus, earned.cash)
  const after = reload(c.profile)
  assert.deepEqual([after.runs, after.wins, after.kills, after.mission], [3, 2, 2, 2])
  assert.equal(after.credits, restocked + recovered.haul.cash + earned.cash)
  assert.equal(after.stash.filter(id => id === 'drive').length, 2)
  assert.equal(new Set([loss.runId, cargo.runId, fight.runId]).size, 3)
  assert.deepEqual(second.room.connect('A').read().result, cargo)
  assert.equal(after.pending, undefined)
})

test('新档连败且不卖初始库存，先用当期零售价配枪，最后一次确实买不起才获借枪', () => {
  let profile = loadProfile().profile
  const rifle = outfit(profile)
  const pistol = structuredClone(rifle)
  pistol.gear.weapon = 0
  pistol.gear.sidearm = 1
  const opening = profile.credits
  let spent = 0
  const path = []
  for (let i = 0; i < 10; i++) {
    const { start, step } = shortRaid()
    const player = start('A', profile)
    const { self } = player.read()
    path.push(self.relief ? 'loan' : self.gear.weapon ? 'rifle' : 'pistol')
    const result = act(step, player, 'abandon').result
    profile = loadProfile(JSON.parse(JSON.stringify(player.profile))).profile
    assert.equal(profile.credits, opening - spent)
    assert.equal(profile.wins, 0)
    assert.equal(profile.mission, 0)
    assert.equal(profile.gear.sidearm, 0)
    if (self.relief) {
      assert.equal(result.netValue, 0)
      break
    }
    assert.ok(result.netValue < 0)
    for (const plan of [rifle, pistol]) {
      const ticket = kitQuote(profile, plan)
      if (!ticket.ready) continue
      assert.ok(applyKit(profile, plan, ticket))
      spent += ticket.cost
      break
    }
  }
  assert.deepEqual(path, ['rifle', 'rifle', 'rifle', 'pistol', 'pistol', 'loan'])
  assert.equal(profile.credits, opening - spent)
})

test('转交消耗品按接收者计算，安全箱与重连战报一致，原主捡回不重复计奖', () => {
  for (const mode of ['extract', 'secure', 'return']) {
    const { start, step, room } = shortRaid({ exit: true })
    const { profile } = loadProfile()
    profile.prepared = ['aid']
    const a = start('A', profile), b = start('B')
    step()
    function handOver(from, to) {
      const box = act(step, from, 'swap', {
        inventory: from.read().self.inventory, src: { key: 'bag', index: 0 }, dst: { key: 'ground' },
      }).search.id
      const state = act(step, to, 'open', { box })
      return act(step, to, 'gather', visible(state)).self
    }
    const received = handOver(a, b)
    assert.equal(received.haul.exposed, worth(['aid']))
    assert.equal(received.haul.progress, 1)
    assert.equal(received.searches, 0)
    assert.equal(JSON.stringify(received.layout).includes('raidOrigin'), false)
    if (mode === 'return') {
      const back = handOver(b, a)
      assert.equal(back.haul.progress, 0)
      assert.equal(back.layout.bag[0].brought, true)
    }
    if (mode === 'secure') {
      act(step, b, 'secure', { inventory: received.inventory, index: 0 })
      assert.equal(JSON.stringify(b.profile.pending).includes('raidOrigin'), false)
      act(step, b, 'abandon')
    }
    step(EXIT_SECONDS * TICK_HZ)
    const result = b.read().result
    assert.deepEqual(result.found, mode === 'return' ? [] : ['aid'])
    assert.equal(result.spent, mode === 'secure' ? 2600 : 0)
    assert.deepEqual(room.connect('B').read().result, result)
    assert.equal(JSON.stringify(b.profile).includes('raidOrigin'), false)
  }
})

test('房间埋点忽略地面拾取和挥刀，实际开火与搜箱各计一次', () => {
  const { start, step } = shortRaid()
  const { profile } = loadProfile()
  profile.prepared = ['aid']
  const a = start('A', profile), b = start('B')
  const events = []
  const watch = observeMatch(stage => events.push(stage))
  step()
  watch(b.read())
  const box = act(step, a, 'swap', {
    inventory: 0, src: { key: 'bag', index: 0 }, dst: { key: 'ground' },
  }).search.id
  watch(act(step, b, 'open', { box }))
  watch(act(step, b, 'gather', visible(b.read())))
  for (const slot of [1, 0]) {
    act(step, b, 'switch', { slot })
    step(60)
    assert.equal(b.read().self.slot, slot)
    act(step, b, 'fire', { yaw: 0, pitch: 0 })
    step(60)
    watch(b.read())
    assert.deepEqual(events, slot === 1 ? ['entered'] : ['entered', 'fired'])
  }
  watch(act(step, b, 'open', { box: 'supply' }))
  step(10)
  watch(b.read())
  assert.deepEqual(events, ['entered', 'fired', 'searched'])
})
