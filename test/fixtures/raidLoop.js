import { loadProfile } from '../../src/application/profile.js'
import { spillwayWorld } from '../../server/map.js'
import { createRoom } from '../../server/room.js'
import { command } from '../../src/simulation/protocol.js'

// Exercise the actual command queue, inventory, clock and settlement on a
// short route. No direct access to seats or mutable simulation objects.
export function shortRaid({
  contents = ['drive', 'ammo556_3', 'watch', 'cell'],
  exit = false,
  ...options
} = {}) {
  const mapWorld = spillwayWorld()
  const spawn = { x: 0, z: 34.7, yaw: 0, y: 0 }
  const world = {
    ...mapWorld,
    map: { ...mapWorld.map, exits: exit ? [{ id: 'A', ...spawn }] : [] },
    solids: [],
    populate(seed) {
      const { manifest } = mapWorld.populate(seed)
      const boxes = [
        { id: 'supply', name: '补给箱', x: 0, z: 33, base: 0, contents: contents.slice() },
        { id: 'cache', name: '工具箱', x: 1, z: 34, base: 0, contents: ['gold'] },
      ]
      return { manifest, boxes }
    },
  }
  const room = createRoom({ id: 'loop', world, seed: 12, ...options })
  const start = (actor = 'A', profile = loadProfile().profile, place = spawn) => {
    const peer = room.admit(actor, profile, 0, place)
    return {
      peer, profile, read: peer.read,
      send(type, fields = {}) {
        return peer.send(command(room.hello.room, peer.read().received + 1, type, fields))
      },
    }
  }
  const step = (ticks = 1) => {
    for (let n = 0; n < ticks; n++) room.step()
  }
  return { room, start, step }
}

export function visible({ self, search }) {
  return { box: search.id, count: search.items.length, revision: search.revision, inventory: self.inventory }
}
