import { MAX_QUEUE } from './protocol.js'

// Optional WebSocket subformat. A channel belongs to one introduction of
// one seat. Full frames, control messages and all infrequent commands keep
// their original JSON representation. No compression state spans packets.
export const COMPACT_WIRE = 1
// Bit positions are also the published actorMask v1 layout. Unknown keys
// stay in the named JSON tail until both peers negotiate another version.
export const actorFields = [
  'x', 'y', 'z', 'yaw', 'pitch', 'moving', 'sprint', 'crouch', 'ground',
  'action', 'actionTick', 'slot', 'attentive', 'slide', 'hurtTick', 'climbPhase',
  'grip', 'audible', 'moduleOn', 'moduleTone', 'appearance',
]
const removalBit = 1 << actorFields.length
const selfFields = [
  'remaining', 'x', 'z', 'yaw', 'pitch', 'vx', 'vz', 'y', 'vy', 'stamina',
  'aimClock', 'aim', 'sprint', 'crouch', 'moving', 'ground', 'glide', 'strafe',
  'roll', 'aimPhase', 'slide', 'height', 'heal', 'switching', 'reload', 'escape',
  'power', 'focus', 'focusLeft', 'actionTick',
]
const selfBits = new Map(selfFields.map((k, i) => [k, 1 << i]))
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxUint = 0x7fffffff
const scale = n => typeof n === 'number' ? Math.round(n * 1000) : 0
const check = ok => {
  if (!ok) throw Error('Invalid compact snapshot')
}

class Writer {
  constructor(capacity) {
    this.data = new Uint8Array(capacity)
    this.offset = 0
  }
  reserve(size) {
    if (this.offset + size <= this.data.length) return
    const next = new Uint8Array(Math.max(this.data.length * 2, this.offset + size))
    next.set(this.data)
    this.data = next
  }
  uint(n) {
    check(Number.isInteger(n) && n >= 0 && n <= maxUint)
    this.reserve(5)
    while (n >= 128) {
      this.data[this.offset++] = (n & 127) | 128
      n >>>= 7
    }
    this.data[this.offset++] = n
  }
  json(value) {
    const data = encoder.encode(JSON.stringify(value))
    this.uint(data.length)
    this.reserve(data.length)
    this.data.set(data, this.offset)
    this.offset += data.length
  }
  value(n, previous) {
    if (n === false || n === true) return this.uint(+n)
    if (typeof n !== 'number') {
      this.uint(3)
      this.json(n ?? null)
      return
    }
    // The view already publishes most numbers as multiples of 1/1000.
    // Only use a signed integer delta when it decodes EXACTLY. In particular
    // the aim clock and +/-pi limits must not acquire quantization drift.
    const current = scale(n)
    const base = scale(previous)
    const delta = current - base
    if (current / 1000 === n && Number.isSafeInteger(current) && Number.isSafeInteger(base) &&
        Math.abs(delta) < 0x3ffffffd) {
      return this.uint(4 + (delta >= 0 ? delta * 2 : -delta * 2 - 1))
    }
    this.uint(2)
    this.reserve(8)
    new DataView(this.data.buffer).setFloat64(this.offset, n, true)
    this.offset += 8
  }
}

class Reader {
  constructor(data) {
    this.data = data
    this.offset = 0
  }
  uint() {
    let result = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.data[this.offset++]
      check(byte !== undefined && (shift < 28 || byte <= 7))
      result |= (byte & 127) << shift
      if (byte < 128) return result
    }
    throw Error('Invalid integer')
  }
  json() {
    const length = this.uint()
    const end = this.offset + length
    check(end <= this.data.length)
    const text = decoder.decode(this.data.subarray(this.offset, end))
    this.offset = end
    return JSON.parse(text)
  }
  value(previous) {
    const code = this.uint()
    if (code === 0 || code === 1) return !!code
    if (code === 3) return this.json()
    if (code === 2) {
      check(this.offset + 8 <= this.data.length)
      const n = new DataView(this.data.buffer, this.data.byteOffset).getFloat64(this.offset, true)
      this.offset += 8
      check(Number.isFinite(n))
      return n
    }
    const delta = code - 4
    return (scale(previous) + ((delta >>> 1) ^ -(delta & 1))) / 1000
  }
}

// A single insertion in a spatial query can reorder 70+ long container IDs.
// Encode contiguous runs of indexes into the baseline followed by new rows.
function packOrder(before, edit) {
  const ids = new Map(before.map((row, i) => [row.id, i]))
  edit.set?.forEach((row, i) => ids.set(row.id, before.length + i))
  const runs = []
  for (const id of edit.order) {
    const index = ids.get(id)
    check(index !== undefined)
    if (runs.length && runs.at(-2) + runs.at(-1) === index) runs[runs.length - 1]++
    else runs.push(index, 1)
  }
  return { ...edit, order: runs }
}

function unpackOrder(before, edit) {
  const source = edit.set ? before.concat(edit.set) : before
  const runs = edit.order
  const order = []
  check(Array.isArray(runs) && runs.length % 2 === 0)
  for (let i = 0; i < runs.length; i += 2) {
    const first = runs[i], count = runs[i + 1]
    check(Number.isInteger(first) && first >= 0 && Number.isInteger(count) && count > 0 &&
      first + count <= source.length && order.length + count <= source.length)
    for (let j = first; j < first + count; j++) order.push(source[j].id)
  }
  edit.order = order
}

const ackFlag = 1, receivedFlag = 2, selfFlag = 4, playersFlag = 8, receiptsFlag = 16, tailFlag = 32
const lists = ['players', 'containers', 'squad']

// Only the authenticated view, never a room or an actor, enters this codec.
export function compactDelta(previous, packet, channel) {
  const { type, version, room, actor, tick, base, ack, received, self, players, receipts, ...tail } = packet
  if (tick > maxUint || received > maxUint || ack > maxUint) return JSON.stringify(packet)
  const out = new Writer(64 + previous.players.length * 9)
  out.uint(COMPACT_WIRE)
  out.uint(channel)
  out.uint(base)
  out.uint(tick - base)
  const header = out.offset++
  let flags = 0
  if (ack !== undefined) {
    flags |= ackFlag
    out.uint(ack)
  }
  if (received !== undefined) {
    flags |= receivedFlag
    out.uint(received)
  }
  if (self) {
    let mask = 0
    for (const key of Object.keys(self)) {
      const bit = selfBits.get(key)
      if (bit) mask |= bit
      else (tail.self ??= {})[key] = self[key]
    }
    if (mask) {
      flags |= selfFlag
      out.uint(mask)
      for (let i = 0; mask; i++, mask >>>= 1) if (mask & 1) {
        const k = selfFields[i]
        out.value(self[k], previous.self[k])
      }
    }
  }
  if (players?.patch?.every(Array.isArray)) {
    flags |= playersFlag
    const { patch, ...rest } = players
    if (Object.keys(rest).length) tail.players = rest
    out.uint(patch.length)
    let index = 0
    for (const edit of patch) {
      const [id, mask] = edit
      if (previous.players[index]?.id !== id) index = previous.players.findIndex(row => row.id === id)
      check(index >= 0)
      out.uint(index)
      const row = previous.players[index++]
      out.uint(mask)
      let at = 2
      if (mask & removalBit) out.uint(edit[at++])
      for (let i = 0, bits = mask & (removalBit - 1); bits; i++, bits >>>= 1) {
        if (bits & 1) out.value(edit[at++], row[actorFields[i]])
      }
    }
  } else if (players) tail.players = players
  if (receipts) {
    const { add, keep } = receipts
    if (add.length && add.every((r, i) => r.code === 'ok' && Object.keys(r).length === 2 &&
        r.seq === add[0].seq + i && r.seq <= maxUint)) {
      flags |= receiptsFlag
      out.uint(keep)
      out.uint(add[0].seq)
      out.uint(add.length)
    } else tail.receipts = receipts
  }
  if (Object.keys(tail).length) {
    for (const k of lists) if (tail[k]?.order) tail[k] = packOrder(previous[k], tail[k])
    flags |= tailFlag
    out.json(tail)
  }
  out.data[header] = flags
  return out.data.subarray(0, out.offset)
}

export function readDelta(previous, bytes, channel) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const input = new Reader(data)
  check(previous && !previous.finished && channel && input.uint() === COMPACT_WIRE && input.uint() === channel)
  const base = input.uint(), tick = base + input.uint()
  check(base === previous.tick && tick > base)
  const { version, room, actor } = previous
  const packet = { type: 'delta', version, room, actor, base, tick }
  const flags = input.uint()
  check(flags < 64)
  if (flags & ackFlag) packet.ack = input.uint()
  if (flags & receivedFlag) packet.received = input.uint()
  if (flags & selfFlag) {
    let mask = input.uint()
    check(mask > 0 && mask < (1 << selfFields.length))
    packet.self = {}
    for (let i = 0; mask; i++, mask >>>= 1) if (mask & 1) {
      const key = selfFields[i]
      packet.self[key] = input.value(previous.self[key])
    }
  }
  if (flags & playersFlag) {
    const count = input.uint()
    check(count <= previous.players.length)
    const patch = []
    for (let i = 0; i < count; i++) {
      const row = previous.players[input.uint()]
      const mask = input.uint()
      check(row && mask > 0 && mask < removalBit * 2)
      const edit = [row.id, mask]
      if (mask & removalBit) edit.push(input.uint())
      for (let j = 0, bits = mask & (removalBit - 1); bits; j++, bits >>>= 1) {
        if (bits & 1) edit.push(input.value(row[actorFields[j]]))
      }
      patch.push(edit)
    }
    packet.players = { patch }
  }
  if (flags & receiptsFlag) {
    const keep = input.uint(), seq = input.uint(), count = input.uint()
    check(count > 0 && keep + count <= MAX_QUEUE)
    packet.receipts = { keep, add: Array.from({ length: count }, (_, i) => ({seq: seq + i, code: 'ok'})) }
  }
  if (flags & tailFlag) {
    const tail = input.json()
    for (const k of lists) if (tail[k]?.order) unpackOrder(previous[k], tail[k])
    for (const key of Object.keys(tail)) {
      if (key === 'self' || key === 'players') packet[key] = { ...tail[key], ...packet[key] }
      else {
        check(['containers','squad','arena','receipts','search','unset'].includes(key))
        packet[key] = tail[key]
      }
    }
  }
  check(input.offset === data.length)
  return packet
}

// High-rate uplink remains JSON so the gateway's text-only limit, origin,
// ticket, rate, ordering and command checks all remain on the same path.
// The channel changes on reconnect and rematch. Never accept a position,
// inventory, actor or client time from this abbreviated form.
export function compactInput(msg, channel) {
  if (msg.type === 'fire') return [channel, msg.seq, msg.yaw, msg.pitch]
  if (msg.type !== 'move' || msg.pitch === undefined || msg.aim === undefined ||
      msg.hold === undefined || msg.lean === undefined) return msg
  const flags = +msg.run | (+msg.crouch << 1) | (+msg.aim << 2) | (+msg.hold << 3) |
    (msg.lean === 1 ? 16 : msg.lean === -1 ? 32 : 0)
  return [channel, msg.seq, flags, msg.dx, msg.dz, msg.yaw, msg.pitch]
}

export function expandInput(input, channel, hello) {
  const [tag, seq, flags, dx, dz, yaw, pitch] = input
  if (!channel || tag !== channel) return null
  const { version, room } = hello
  if (input.length === 4) return { version, room, seq, type: 'fire', yaw: input[2], pitch: input[3] }
  if (input.length !== 7 || !Number.isInteger(flags) || flags < 0 || flags >= 48) return null
  return {
    version, room, seq, type: 'move', dx, dz, yaw, pitch,
    run: !!(flags & 1), crouch: !!(flags & 2), aim: !!(flags & 4), hold: !!(flags & 8),
    lean: flags & 16 ? 1 : flags & 32 ? -1 : 0,
  }
}
