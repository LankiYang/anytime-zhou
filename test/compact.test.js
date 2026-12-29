import { strict as assert } from 'node:assert'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createRoom } from '../server/room.js'
import { openGateway } from '../server/gateway.js'
import { spillwayWorld } from '../server/map.js'
import { connectRoom } from '../src/adapters/roomClient.js'
import { loadProfile } from '../src/application/profile.js'
import { moveSender } from '../src/online/moveSender.js'
import { MAX_QUEUE, command, isCommand, PROTOCOL_VERSION } from '../src/simulation/protocol.js'
import { applyWireFrame, serializeFrame } from '../src/simulation/replication.js'
import { compactInput, expandInput, readDelta, COMPACT_WIRE } from '../src/simulation/compact.js'

const channel = 151
const wire = value => JSON.parse(JSON.stringify(value))
function initial() {
  return {
    version: PROTOCOL_VERSION, tick: 0, actor: 'seat.1', room: '房间', ack: 0, received: 0,
    finished: false, receipts: [], search: null,
    players: Array.from({length: 47}, (_, i) => ({
      id: 'actor.'+i, x: 2+i/100, y: 1, z: -1, ground: true, yaw: 0, pitch: 0, action: 'idle',
    })),
    self: { x: 444.995, z: 1.99, hp: 100, armor: 100, yaw: 0, pitch: 0, bag: [], relief: true },
    containers: Array.from({length: 160}, (_, i) => ({ id: '站台.'+i, opened: false, empty: false })),
    squad: [{ id: 's1', x: 0, name: '乙' }, { id: 's2', x: 2, name: '丙' }],
    arena: { phase: 'fight', phaseTimer: 180, lastWinner: '乙' },
  }
}
function verify(before, after) {
  const original = structuredClone([before, after])
  const { data } = serializeFrame(before, after, new Map(), true, channel)
  assert.ok(data instanceof Uint8Array)
  const packet = readDelta(before, data, channel)
  assert.deepEqual(applyWireFrame(before, packet), wire(after))
  assert.deepEqual([before, after], original)
  return data
}

test('二进制增量与原视图逐字段一致，支持整队移动、重排、可选字段删除、背包和结算', () => {
  const a = initial(), b = initial()
  b.tick = 3
  delete b.self.relief
  delete b.arena.lastWinner
  b.received = 4
  b.ack = 2
  b.receipts = [{seq:1, code:'ok'}, {seq:2, code:'ok'}]
  b.players.forEach((row, i) => Object.assign(row, {
    x: -i * 0.135, z: 37.626, yaw: Math.PI, pitch: -Math.PI/2, actionTick: 3,
    action: i === 0 ? 'reload' : 'fire', moving: true, ground: false,
    hurtTick: 3, audible: 'primary', slide: 0.075, grip: { x:3, y:2, z:1 }, appearance: {vest:2},
  }))
  b.players.unshift(b.players.pop())
  b.players.splice(4, 1, { id: '新进房间', x: 2 })
  b.containers.splice(11, 0, { id: 'stair', opened: true, empty: false })
  b.containers.splice(63, 1)
  b.containers[9].empty = true
  b.squad.reverse()
  b.arena.phaseTimer -= 0.2
  b.search = { id:'stair', total:5, items:['key'] }
  Object.assign(b.self, { remaining: 1799.933, aimClock: 1/60, ammo: 7, yaw: -Math.PI, bag: ['key'] })
  verify(a,b)
  const c = initial()
  c.tick = 12
  c.ack = 4
  c.received = 4
  c.receipts = b.receipts.concat({seq:3,code:'busy'}, {seq:4,code:'ok'})
  c.self.x = -471.765
  c.self.aimClock = 0.03333333333333333
  c.self.pitch = Math.PI/2
  verify(b,c)
  assert.equal(serializeFrame(c,{...c,tick:13,finished:true},null,true,channel).full,true)
  assert.equal(serializeFrame(b,{...c,room:'next'},null,true,channel).full,true)
})

test('密集移动与长编号容器插入均比旧格式少一半以上，非整数角度不会累计误差', () => {
  let baseline = initial()
  for (let i=1;i<=60;i++) {
    const current = structuredClone(baseline)
    current.tick += 4
    current.self.remaining = 1800-i/15
    current.self.aimClock = i/15
    for (const [n,row] of current.players.entries()) {
      row.x = Math.round(3.41*i+n*52)/1000
      row.yaw = n === 3 ? Math.PI : Math.round(Math.cos(n+i*.034)*3100)/1000
      row.z = Math.round(i*23.3+n*4.785)/1000
    }
    if (i%6 === 0) current.containers.splice(6,0,{id:'drop.'+i,opened:false,empty:false})
    const cache = new Map()
    const old = serializeFrame(baseline,current,cache,true)
    const next = serializeFrame(baseline,current,cache,true,channel)
    assert.ok(next.data.byteLength < Buffer.byteLength(old.data)/2)
    const decoded = applyWireFrame(baseline,readDelta(baseline,next.data,channel))
    assert.deepEqual(decoded,wire(current))
    baseline = decoded
  }
})

test('拒绝截断、多余字节、重复、错误频道和错误基准，读取子数组不越界', () => {
  const a = initial()
  const b = {...a,tick:1,self:{...a.self,x:2,aimClock:Math.PI}, search: { id:'开箱' } }
  const data = verify(a,b)
  for (let i=0;i<data.length;i++) assert.throws(()=>readDelta(a,data.subarray(0,i),channel))
  const copy = new Uint8Array(data.length + 9)
  copy.set(data,3)
  assert.throws(()=>readDelta(a,copy.subarray(3),channel))
  assert.deepEqual(applyWireFrame(a,readDelta(a,copy.subarray(3,3+data.length),channel)),b)
  assert.throws(()=>readDelta(a,data,channel+1))
  assert.throws(()=>readDelta(b,data,channel))
  assert.throws(()=>readDelta(null,data,channel))
  assert.throws(()=>readDelta(a,Uint8Array.of(COMPACT_WIRE,128,128,128,128,128,128),channel))
  assert.equal(a.self.x,444.995)
})

const fields = {dx:-0.3125, dz:1, yaw:Math.PI, pitch:-Math.PI/2, run:true, crouch:false, aim:true, hold:false, lean:1}
test('紧凑上行保留模拟摇杆和完整角度，仍须通过原有命令、频道、方向和序号校验', () => {
  const hello = {room:'room-1',version:PROTOCOL_VERSION}
  for (let flags = 0; flags < 48; flags++) {
    const packed = [channel,1,flags,fields.dx,fields.dz,fields.yaw,fields.pitch]
    const unpacked = expandInput(packed,channel,hello)
    assert.ok(isCommand(unpacked))
    assert.deepEqual(compactInput(unpacked,channel),packed)
  }
  const fire = command(hello.room,13,'fire',{yaw:.11000000000000001,pitch:.0123456789123})
  assert.deepEqual(expandInput(compactInput(fire,channel),channel,hello),fire)
  const old = command(hello.room,14,'move',{dx:0,dz:0,crouch:false,run:false,yaw:0})
  assert.equal(compactInput(old,channel),old)
  const original = command(hello.room,12,'move',fields)
  const packed = compactInput(original,channel)
  assert.ok(JSON.stringify(packed).length < JSON.stringify(original).length/2)
  for (const invalid of [
    [...packed,1000], [0,1,1,1], [channel,1,48,1,1,1,1], [channel,2,0,1.1,0,0,0],
    [channel+1,1,1,1], [channel,-1,0,0], [channel,1,4,0], [channel,1,0,'1'],
  ]) assert.ok(!isCommand(expandInput(invalid,channel,hello)))
  assert.equal(expandInput(packed,0,hello),null)
})

test('静止只保活，转身和起停立即发，按住方向持续刷新，发送失败不吞下一次', () => {
  const sent = []
  let ready = true
  const sender = moveSender((_, data) => ready && sent.push(data))
  const player = { yaw:1, pitch:.345 }
  const idle = { dx:0, dz:0 }
  for(let i=0;i<60;i++) sender.transmit(idle,player,i/60)
  assert.equal(sent.length,2)
  player.pitch = .445
  sender.transmit(idle,player,1)
  sender.transmit({...idle,dx:1},player,1.01)
  sender.transmit(idle,player,1.02)
  assert.deepEqual(sent.slice(-3).map(i=>i.dx),[0,1,0])
  assert.equal(sent[2].pitch,.445)
  const start = sent.length
  for(let i=0;i<60;i++) sender.transmit({...idle,crouch:true},player,2+i/60)
  assert.equal(sent.length-start,20)
  sender.reset()
  ready = false
  sender.transmit(idle,player,4)
  ready = true
  sender.transmit(idle,player,4.01)
  sender.transmit(idle,player,4.02,true)
  assert.equal(sent.length-start,22)
})

async function until(check) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw Error('等待房间回执超时')
    await delay(10)
  }
}

test('真实 WebSocket 新旧客户端互通，重连换频道，终局全量送达且只结算一次', {timeout:12000}, async t => {
  const room = createRoom({ id:'compact', seed:44, world:spillwayWorld() })
  const tickets = new Map([['ticketA','alice'],['ticketB','bob']])
  for (const id of tickets.values()) room.admit(id,loadProfile().profile,0)
  const host = await openGateway(room,tickets)
  t.after(()=>host.close())
  const received = [], events = []
  let socket
  class Capture extends WebSocket {
    constructor(url) {
      super(url)
      socket = this
      this.on('message',(data,binary)=>received.push(binary ? 'binary' : JSON.parse(data).type))
    }
  }
  const open = () => connectRoom(host.url,'ticketA',{Socket:Capture,fast:true,onState(s){
    if (s.players?.length) s.players[0].name='changed'
    if (s.finished) events.push(s.result.runId)
  }})
  const [a,b] = await Promise.all([open(),connectRoom(host.url,'ticketB',{Socket:WebSocket})])
  assert.ok(a.hello.channel)
  assert.ok(!b.hello.channel)
  const x = a.read().self.x
  assert.equal(a.send('move',{...fields,yaw:0,dx:1,dz:0}),1)
  await until(()=>a.read().ack===1 && b.read().players[0].x>x)
  assert.ok(received.includes('binary'))
  assert.ok(!a.read().players[0].name)
  assert.equal(a.send('fire',{yaw:0,pitch:0}),2)
  await until(()=>a.read().ack===2)
  const next = await open()
  assert.notEqual(next.hello.channel,a.hello.channel)
  socket.send(JSON.stringify([a.hello.channel,3,1,0]))
  await until(()=>received.includes('rejected') && received.filter(k=>k==='full').length>=3)
  assert.equal(next.read().received,2)
  assert.equal(next.send('abandon'),3)
  assert.equal(b.send('abandon'),1)
  await until(()=>next.read().finished && b.read().finished)
  assert.deepEqual(events,[next.read().result.runId])
  assert.ok(next.read().receipts.length<=MAX_QUEUE)
  next.close()
  b.close()
})

test('模拟慢链路排队，候场握手仍能完成，跳过中间帧后按上次实发基准继续', {timeout:12000}, async t => {
  const room = createRoom({id:'slow', seed:54, world:spillwayWorld()})
  room.admit('alice', loadProfile().profile, 0)
  const host = await openGateway(room, new Map([['ticket','alice']]), {auto:false})
  t.after(() => host.close())
  let queued = 64000
  t.mock.getter(WebSocket.prototype, 'bufferedAmount', () => queued)
  const frames = []
  class Capture extends WebSocket {
    constructor(url) {
      super(url)
      this.on('message', (data,binary) => frames.push(binary ? 'binary' : JSON.parse(data).type))
    }
  }
  const handshake = connectRoom(host.url,'ticket',{fast:true, Socket:Capture})
  await until(() => frames.includes('hello'))
  assert.ok(!frames.includes('full'))
  queued = 0
  const client = await handshake
  queued = 64000
  for (let i=0;i<60;i++) host.step()
  queued = 0
  for (let i=0;i<4;i++) host.step()
  await until(() => client.read().tick > 60)
  assert.equal(frames.filter(k=>k==='full').length, 1)
  assert.equal(frames.filter(k=>k==='binary').length, 1)
  assert.equal(client.send('abandon'),1)
  queued = 64000
  await until(() => {
    if (room.active) host.step()
    return client.read().finished
  })
  assert.equal(frames.at(-1),'full')
  client.close()
})
