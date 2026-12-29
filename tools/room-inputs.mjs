// Reproduce 60 seconds of idle, moving and aiming inputs at 60 simulation
// ticks/s. Count application payloads only, excluding frames, probes and TLS.
import { strict as assert } from 'node:assert'
import { TICK_HZ } from '../src/simulation/timing.js'
import { PROTOCOL_VERSION, command, isCommand } from '../src/simulation/protocol.js'
import { compactInput, expandInput } from '../src/simulation/compact.js'
import { moveSender } from '../src/online/moveSender.js'

const duration = 60
const hello = { version: PROTOCOL_VERSION, room: 'test-room-000012' }
const channel = 12
const size = msg => Buffer.byteLength(JSON.stringify(msg))

function sample(mode) {
  let count = 0, bytes = 0, verbose = 0, fixedRate = 0
  const sender = moveSender((type, fields) => {
    const msg = command(hello.room, ++count, type, fields)
    const encoded = compactInput(msg, channel)
    assert.ok(isCommand(msg))
    assert.deepEqual(expandInput(encoded, channel, hello), msg)
    assert.deepEqual(JSON.parse(JSON.stringify(expandInput(JSON.parse(JSON.stringify(encoded)), channel, hello))),
      JSON.parse(JSON.stringify(msg)))
    bytes += size(encoded)
    verbose += size(msg)
    return count
  })
  let expected = 0
  for (let tick = 0; tick < TICK_HZ * duration; tick++) {
    const now = tick / TICK_HZ
    const player = mode === 'idle' ? { yaw: 0.4, pitch: 0.062 }
      : { yaw: Math.sin(now) * 2.4, pitch: Math.cos(now * 3) * 0.3 }
    const input = { dx: 0, dz: mode === 'idle' ? 0 : 1, crouch: false,
      run: false, canAim: mode === 'aim', hold: false, lean: 0 }
    if (tick % (TICK_HZ / 20) === 0) {
      const { canAim: aim, ...rest } = input
      fixedRate += size(command(hello.room, ++expected, 'move', { ...rest, aim, ...player }))
    }
    sender.transmit(input, player, now)
  }
  if (mode !== 'idle') assert.equal(count, expected)
  return { mode, fixed20Hz: expected, sent: count, fixed20HzBytes: fixedRate, sameCommandsJSON: verbose, compactBytes: bytes }
}
console.log(JSON.stringify({ duration, runs: ['idle','walk','aim'].map(sample) }, null, 2))
