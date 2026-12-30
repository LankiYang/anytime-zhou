// Real loopback connections and the production decoder. No browser, AI,
// rendering or disk database. Use a finite match so that dropped snapshots,
// stalled clocks and duplicate settlement cause a failing exit status.
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { openGateway } from '../server/gateway.js'
import { createRoom } from '../server/room.js'
import { spillwayWorld } from '../server/map.js'
import { connectRoom } from '../src/adapters/roomClient.js'
import { loadProfile } from '../src/application/profile.js'
import { COMPACT_WIRE } from '../src/simulation/compact.js'
import { TICK_HZ } from '../src/simulation/timing.js'

// Exercise the unmodified client decoder over ordered WebSockets. Delay both
// directions independently, while preserving TCP order even for bunched sends.
const delayTest = process.argv.includes('--jitter')
const fast = !process.argv.includes('--legacy')
const crowded = process.argv.includes('--crowded')
// A per-player downstream bottleneck after the server's socket, e.g. a
// shared access link. It cannot signal backpressure to the local gateway.
// Serialize the payload before applying propagation delay in each direction.
const limit = process.argv.find(arg => arg.startsWith('--down-kib='))
const downKiB = limit ? Number(limit.slice('--down-kib='.length)) : 0
if (limit) assert.ok(Number.isFinite(downKiB) && downKiB >= 12, '下行限速至少 12 KiB/s')
const acknowledgmentMs = []
class DelayedSocket {
  constructor(url) {
    this.socket = new WebSocket(url)
    this.socket.onopen = (e) => this.onopen(e)
    this.socket.onmessage = (e) => this.queue('in', () => this.onmessage(e), Buffer.byteLength(e.data))
    this.socket.onerror = (e) => this.onerror(e)
    this.socket.onclose = (e) => this.onclose(e)
  }
  queue(key, deliver, bytes = 0) {
    const channel = (this[key] ??= { n: 0, flushed: 0, until: 0, jobs: [] })
    const now = performance.now()
    const transfer = downKiB ? bytes * 1000 / (1024 * downKiB) : 0
    channel.flushed = Math.max(now, channel.flushed) + transfer
    const propagation = delayTest ? 40 + ((channel.n++ * 37) % 61) : 0
    channel.until = Math.max(channel.until, channel.flushed + propagation)
    channel.jobs.push({ due: channel.until, deliver })
    const flush = () => {
      while (channel.jobs.length && channel.jobs[0].due <= performance.now()) {
        const job = channel.jobs.shift()
        if (this.readyState === 1) job.deliver()
      }
      if (channel.jobs.length) setTimeout(flush, Math.max(1, channel.jobs[0].due - performance.now()))
    }
    if (channel.jobs.length === 1) flush()
  }
  set binaryType(type) { this.socket.binaryType = type }
  get readyState() {
    return this.socket.readyState
  }
  send(data) {
    this.queue('out', () => this.socket.send(data))
  }
  close(code) {
    this.socket.close(code)
  }
}
const count = 48,
  seconds = 6,
  world = spillwayWorld()
const room = createRoom({
  world,
  id: randomUUID(),
  seed: 40,
  capacity: count,
  durationTicks: TICK_HZ * seconds,
})
const tickets = new Map()
const seats = Array.from({ length: count }, (_, i) => {
  const ticket = randomUUID(),
    profile = loadProfile().profile
  const id = 'guest' + i
  tickets.set(ticket, id)
  room.admit(id, profile, crowded ? 0 : i % world.map.entries.length)
  return { ticket, profile, full: 0, delta: 0, sent: 0, blocked: 0, sentAt: [], last: null }
})
const host = await openGateway(room, tickets, { auto: false })
let interval
const errors = []
try {
  await Promise.all(
    seats.map(async (s) => {
      s.client = await connectRoom(host.url, s.ticket, {
        fast,
        Socket: delayTest || downKiB ? DelayedSocket : WebSocket,
        onState(state, kind) {
          s[kind]++
          // A single state can acknowledge multiple inputs. Include every
          // successful send, even if the first confirmation is the receipt.
          const now = performance.now()
          for (let seq = (s.last?.ack ?? 0) + 1; seq <= state.ack; seq++)
            acknowledgmentMs.push(now - s.sentAt[seq])
          s.last = state
        },
        onReject: (e) => errors.push(e.code),
      })
      assert.equal(s.client.hello.wire, fast ? COMPACT_WIRE : undefined)
    }),
  )
  const start = performance.now()
  function input() {
    const tick = room.tick
    if (tick >= seconds * TICK_HZ - 15) return
    seats.forEach((s, i) => {
      const now = performance.now()
      const seq = s.client.send('move', { dx: 0, dz: 1, yaw: Math.sin(i + tick / 60) * 2, run: false, crouch: false })
      if (seq) {
        s.sentAt[seq] = now
        s.sent++
      } else s.blocked++
    })
  }
  input()
  host.start()
  interval = setInterval(input, 100)
  while (!seats.every((s) => s.last.finished)) {
    assert.ok(performance.now() - start < (downKiB ? 30000 : 15000), 'socket delivery timed out')
    await wait(16)
  }
  const elapsedMs = Math.round(performance.now() - start)
  assert.deepEqual(errors, [])
  assert.equal(room.active, 0)
  for (const s of seats) {
    assert.equal(s.last.ack, s.sent)
    assert.equal(s.last.tick, seconds * TICK_HZ)
    assert.ok(s.sent > 0 && s.delta > 0)
    assert.equal(s.profile.runs, 1)
    assert.equal(s.profile.pending, undefined)
  }
  const total = (k) => seats.reduce((n, s) => n + s[k], 0)
  assert.equal(acknowledgmentMs.length, total('sent'))
  assert.ok(acknowledgmentMs.every(n => Number.isFinite(n) && n >= 0))
  acknowledgmentMs.sort((a, b) => a - b)
  const percentile = p => Math.round(acknowledgmentMs[Math.ceil(p * acknowledgmentMs.length) - 1])
  console.log(
    JSON.stringify({
      clients: count,
      crowded,
      downstreamKiBps: downKiB || null,
      inputAckMs: { p50: percentile(.5), p95: percentile(.95) },
      blockedByClient: total('blocked'),
      wire: fast ? 'compact' : 'actorMask',
      simulatedOneWayDelayMs: delayTest ? [40, 100] : [0, 0],
      elapsedMs,
      ticks: room.tick,
      commands: total('sent'),
      full: total('full'),
      deltas: total('delta'),
      rejected: errors.length,
      settled: seats.length,
    }),
  )
} finally {
  clearInterval(interval)
  for (const s of seats) s.client?.close()
  await host.close()
}
