import { after } from 'node:test'
import { rmSync } from 'node:fs'

// Windows locks SQLite files while their handles are open. Run only after
// all per-test close hooks, including handles created by nested fixtures.
export const cleanup = new Set()
after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  cleanup.clear()
})
