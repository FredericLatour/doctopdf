import { strict as assert } from 'node:assert'
import { readdir, readlink } from 'node:fs/promises'

// Only target the bundled worker in the dedicated test container.
async function workers() {
  const pids: number[] = []
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const exe = await readlink(`/proc/${pid}/exe`).catch(() => '')
    if (exe.startsWith('/service/node_modules/') && exe.endsWith('/fagus')) {
      pids.push(Number(pid))
    }
  }
  return pids
}

async function render(type: 'html' | 'markdown') {
  const form = new FormData()
  form.set('manifest', JSON.stringify({ documents: [{ field: 'doc', type }] }))
  form.set('doc', new File(['<p>Worker check</p>'], 'input.txt'))
  const response = await fetch('http://127.0.0.1:3000/render', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(10000),
  })
  if (response.status === 200) {
    assert((await response.arrayBuffer()).byteLength > 100)
  }
  return response
}

assert.equal((await render('markdown')).status, 200)
const active = await workers()
assert.equal(active.length, 1)
const [worker] = active
assert(worker)
// Pause the worker so the deadline is exercised independently of CPU speed.
process.kill(worker, 'SIGSTOP')
const stalled = await render('html')
assert.equal(stalled.status, 504)
assert.deepEqual(await stalled.json(), {
  message: 'Rendering timed out at html',
})
assert.equal((await render('markdown')).status, 200)
const replacement = await workers()
assert.equal(replacement.length, 1)
assert(!replacement.includes(worker))
for (let i = 0; i < 50 && (await workers()).length; i++) await Bun.sleep(100)
assert.deepEqual(await workers(), [])
console.log('Fagus timeout, recovery and idle cleanup verified')
