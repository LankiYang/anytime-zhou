// Compare captures produced by scene-benchmark.mjs on the same GPU/driver.
// Keep both sources intact. A changed pixel is reported for any RGB change.
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'

const [before, after] = process.argv.slice(2)
if (!before || !after) throw Error('请指定原版和新版截图目录')
const list = async dir => (await readdir(dir)).filter(name => /^q\d+-\d+(?:-avatar|-\d+-[a-zA-Z]+)?\.png$/.test(name)).sort()
const names = await list(before)
assert.ok(names.length, '没有找到基准截图')
assert.deepEqual(await list(after), names, '对照组的画质和机位须一致')

async function compare(name) {
  const read = dir => sharp(join(dir, name)).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const [a, b] = await Promise.all([read(before), read(after)])
  const { width, height, channels } = a.info
  assert.equal(channels, 3)
  assert.deepEqual([b.info.width, b.info.height, b.info.channels], [width, height, channels], name)
  let changed = 0, over3 = 0, maximum = 0
  for (let i = 0; i < a.data.length; i += channels) {
    let difference = 0
    for (let k = 0; k < channels; k++)
      difference = Math.max(difference, Math.abs(a.data[i+k] - b.data[i+k]))
    if (difference) changed++
    if (difference > 3) over3++
    maximum = Math.max(maximum, difference)
  }
  return { name, width, height, pixels: width * height, changed, over3, maximum }
}

const results = []
for (const name of names) results.push(await compare(name))
const sum = key => results.reduce((total, row) => total + row[key], 0)
console.log(JSON.stringify({ pixels: sum('pixels'), changed: sum('changed'), over3: sum('over3'),
  maximum: Math.max(...results.map(row => row.maximum)), results }, null, 2))
