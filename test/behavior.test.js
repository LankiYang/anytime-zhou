import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { cleanup } from './fixtures/tempDirectories.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBehavior } from '../server/behavior.js'
import { observeMatch } from '../src/online/behavior.js'
import { summarize } from '../tools/behavior-report.mjs'
import { openWeb } from '../server/web.js'
const user={id:'private-id',toy:true}
const event=(stage,seq,game='')=>({stage,seq,game,elapsed:80,mode:game?'raid':'',reason:''})
function temp(t){
  const dir=mkdtempSync(join(tmpdir(),'behavior-'))
  cleanup.add(dir)
  return dir
}
test('同一局跨页重连、重复投递只计一次，不保留昵称、账号原文或未知字段',t=>{
  const path=join(temp(t),'events.sqlite')
  const db=openBehavior(path,()=>Date.parse('2026-12-20T17:00:00Z'))
  const game=randomUUID(),page=randomUUID()
  const post=events=>db.record({events,page,device:'mobile'},user)
  db.record({page,device:'mobile',events:[event('open',512),event('entered',7,game)]})
  const batch=[event('login',1),event('lobby',2),event('entered',3,game),event('finished',4,game),
    event('not-allowed',5),{...event('exit',6),reason:'private-id'}]
  post(batch);post(batch)
  const next={page:randomUUID(),device:'mobile',events:[event('entered',1,game),event('entered',2,randomUUID())]}
  db.record(next,user)
  db.record({...next,page:randomUUID()},{...user,preview:true})
  db.close()
  const read=new DatabaseSync(path,{readOnly:true})
  const rows=read.prepare('select * from events').all()
  assert.equal(rows.length,7)
  assert.ok(!JSON.stringify(rows).includes(game) && !JSON.stringify(rows).includes(user.id))
  const r=summarize(read,'2026-12-21')
  assert.equal(r.lobbyPages,1)
  assert.equal(r.modes.raid.entries,2)
  assert.equal(r.secondMatchPlayers,1)
  assert.equal(summarize(read,'2026-12-21','desktop').opens,0)
  read.close()
  openBehavior(path,()=>Date.parse('2027-02-01')).close()
  const after=new DatabaseSync(path,{readOnly:true})
  assert.equal(after.prepare('select count(*) n from events').get().n,0)
  after.close()
})
test('准备、换边和重连不制造首次移动，开火、搜索和结算只统计一次',()=>{
  const seen=[],watch=observeMatch(s=>seen.push(s))
  const state={tick:1,self:{x:0,z:0},arena:{phase:'prep'}}
  watch(state);state.arena.phase='fight';watch(state)
  state.arena.phase='prep';watch(state);state.self.x=28
  state.arena.phase='fight';watch(state)
  assert.deepEqual(seen,['entered'])
  state.self.x++;state.self.shotsFired=1;state.search={};watch(state)
  assert.deepEqual(seen,['entered','moved'])
  state.self.gunShots=1;state.self.searches=1;watch(state);watch(state)
  state.finished=true;state.result={win:true};watch(state);watch(state)
  assert.deepEqual(seen,['entered','moved','fired','searched','finished'])
})
test('正式资料登录后只按服务器身份归属，行为接口不改变档案',async t=>{
  const dir=temp(t),origin='https://toy.test'
  const web=await openWeb({dataDir:dir,profileAuth:true,toy:{id:'12345678',secret:randomUUID(),origins:[origin]}})
  try{
    const call=async(op,data,auth={})=>{
      const res=await fetch(web.origin+'/api/'+op,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...auth},body:JSON.stringify(data)})
      assert.equal(res.status,200)
      return res.json()
    }
    const login=await call('toy',{profileId:'sample-123456',nickname:'测试账号',cloud:null})
    assert.equal(login.newProfile,true)
    const again=await call('toy',{profileId:'sample-123456',nickname:'测试账号',cloud:null})
    assert.ok(!again.newProfile)
    const auth={Authorization:'Bearer '+login.bearer,'X-Player':login.user.id}
    const batch={page:randomUUID(),device:'desktop',events:[event('login',1)]}
    await call('behavior',batch)
    await call('behavior',batch,auth)
    assert.deepEqual((await call('state',{},auth)).profile,login.profile)
    const read=new DatabaseSync(join(dir,'behavior.sqlite'),{readOnly:true})
    assert.equal(read.prepare('select count(player) n from events').get().n,1)
    read.close()
  } finally {await web.close()}
})

test('打开、内部跳转和预览页区分统计，入口不上报链接或房间参数', async ()=>{
  const {readFileSync}=await import('node:fs')
  const {runInNewContext}=await import('node:vm')
  const guard=readFileSync(new URL('../tools/boot-guard.js',import.meta.url),'utf8')
  const sent=[]
  const store = new Map()
  const sessionStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  }
  const run = (route) => {
    const location=new URL(route,'https://example.invalid')
    runInNewContext(guard,{
      window:{location,addEventListener(){}},location,URL,crypto:{randomUUID},sessionStorage,
      document:{getElementById:()=>({addEventListener(){}})},performance,matchMedia:()=>({matches:true}),
      fetch:async (_,opts)=>sent.push(JSON.parse(opts.body)),
    })
  }
  for (const route of [
    '/toy/anytime-zhou/index.html',
    '/toy/anytime-zhou/index.html?play#match=private',
    '/toy/anytime-zhou/index.html?lobby',
    '/toy/anytime-zhou/index.html?sig=1#stash',
    '/toy/anytime-zhou/index.html?sig=1#kit',
    '/toy/preview/test/index.html',
  ]) run(route)
  sessionStorage.setItem('zhou.nav.internal', '1')
  run('/toy/anytime-zhou/index.html?sig=1')
  // One-shot flag is consumed; subsequent cold load counts as open again
  run('/toy/anytime-zhou/index.html?sig=1')
  assert.deepEqual(sent.map(p=>p.events[0].stage),['open','resume','resume','resume','resume','resume','open'])
  assert.doesNotMatch(JSON.stringify(sent),/private|example/)
})

test('统计数据库无法创建时游戏服务仍可加载',async t=>{
  const {mkdirSync}=await import('node:fs')
  const dir=temp(t)
  mkdirSync(join(dir,'behavior.sqlite'))
  const origin='https://toy.test'
  const web=await openWeb({dataDir:dir,toy:{id:'12345678',secret:randomUUID(),origins:[origin]}})
  try {
    assert.equal((await fetch(web.origin+'/health')).status,200)
  } finally {await web.close()}
})

test('撤离局首搜只计同一页面的时间，跨页续局与竞技场均不增加再开一局人数', t => {
  const path = join(temp(t), 'raids.sqlite')
  let now = Date.parse('2026-12-29T02:00:00Z')
  const db = openBehavior(path, () => now)
  const first = randomUUID(), second = randomUUID(), third = randomUUID()
  function send(id, game, steps, mode = 'raid') {
    now += 1000
    const events = steps.map(([stage, elapsed, reason = ''], i) => ({
      stage, seq: i + 1, game, mode, elapsed, reason,
    }))
    const batch = { events, page: randomUUID(), device: 'mobile' }
    db.record(batch, { ...user, id })
    db.record(batch, { ...user, id })
  }
  send('a', first, [['newProfile', 0], ['entered', 12000], ['searched', 17600], ['fired', 40300]])
  send('a', first, [['entered', 400], ['searched', 400], ['fired', 450], ['finished', 7400, 'extracted']])
  send('a', second, [['entered', 6200], ['searched', 15500]])
  send('b', first, [['entered', 10500], ['finished', 31000, 'eliminated']])
  send('b', third, [['entered', 800], ['fired', 4500]], 'duel')
  send('c', third, [['entered', 5000]])
  send('c', third, [['entered', 10400], ['searched', 10400], ['finished', 20500, 'abandoned']])
  send('c', second, [['entered', 7000]])
  send('d', first, [['searched', 3600], ['finished', 22000, 'extracted']])
  db.close()
  const read = new DatabaseSync(path, { readOnly: true })
  t.after(() => read.close())
  const { all, newProfiles } = summarize(read, '2026-12-29').raidLoop
  assert.equal(all.entries, 5)
  assert.equal(all.searched, 3)
  assert.equal(all.fired, 1)
  assert.equal(all.both, 1)
  assert.equal(all.finished, 3)
  assert.equal(all.extracted, 1)
  assert.equal(all.bothAndExtracted, 1)
  assert.equal(all.abandoned, 1)
  assert.deepEqual(all.firstSearchMs, { samples: 2, p50: 5600, p90: 9300 })
  assert.deepEqual(all.firstFireMs, { samples: 1, p50: 28300, p90: 28300 })
  assert.deepEqual(all.firstResults, {
    extracted: { players: 1, returned: 1 }, unsuccessful: { players: 2, returned: 1 },
  })
  assert.equal(newProfiles.entries, 2)
  assert.equal(newProfiles.firstResults.unsuccessful.players, 0)
  const none = summarize(read, '2026-12-29', 'desktop').raidLoop.all
  assert.equal(none.entries, 0)
  assert.deepEqual(none.firstSearchMs, { samples: 0, p50: null, p90: null })
})

test('首搜后短局放弃只统计同页、未开火且时序正确的局，分开计算人数与局数', t => {
  const path = join(temp(t), 'abandon.sqlite')
  const db = openBehavior(path, () => Date.parse('2026-12-30T05:30:00Z'))
  function round(id, end, extra, search = 2200) {
    const game = randomUUID(), page = randomUUID()
    const events = [
      { ...event('entered', 1, game), elapsed: 1000 },
      { ...event('searched', 2, game), elapsed: search },
    ]
    if (extra === 'shot') events.push({ ...event('fired', 3, game), elapsed: 2500 })
    const finish = { ...event('finished', 4, game), elapsed: end, reason: 'abandoned' }
    if (extra !== 'resume') events.push(finish)
    const batch = { page, device: 'desktop', events }
    db.record(batch, { ...user, id })
    db.record(batch, { ...user, id })
    if (extra === 'resume')
      db.record({ page: randomUUID(), device: 'desktop', events: [finish] }, { ...user, id })
  }
  round('a', 31000)
  round('a', 10000)
  round('b', 20000)
  round('c', 31001)
  round('d', 6000, 'shot')
  round('e', 8000, 'resume')
  round('f', 6000, null, 6100)
  db.close()
  const read = new DatabaseSync(path, { readOnly: true })
  t.after(() => read.close())
  const { all } = summarize(read, '2026-12-30').raidLoop
  assert.equal(all.abandoned, 7)
  assert.deepEqual(all.earlyAbandon, {
    withinMs: 30000, timedAbandons: 6, searchedNoFire: 3, players: 2, repeatPlayers: 1,
  })
  assert.equal(summarize(read, '2026-12-30', 'mobile').raidLoop.all.earlyAbandon.players, 0)
})
