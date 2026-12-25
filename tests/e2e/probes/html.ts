import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { unlink } from 'node:fs/promises'
import { PDFDocument } from 'pdf-lib'

// Run inside the service container so the test server is on the renderer's loopback.
const requests: string[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    requests.push(new URL(request.url).pathname)
    return new Response('ok')
  },
})
const localFile = '/tmp/html-local-marker.html'
try {
  await Bun.write(localFile, '<p>Local file marker</p>')
  const origin = server.url.origin
  assert.equal(await (await fetch(`${origin}/control`)).text(), 'ok')
  const html = `<!doctype html>
    <html>
      <body>
        <p id="label">Static invoice</p>
        <p>{{customerName}} __STYLES__</p>
        <script>document.getElementById('label').textContent = 'Script ran'</script>
        <img src="${origin}/external.png" alt="Logo">
        <iframe src="file://${localFile}"></iframe>
      </body>
    </html>`
  const form = new FormData()
  form.set(
    'manifest',
    JSON.stringify({
      variables: { customerName: 'Acme' },
      theme: 'color',
      documents: [{ field: 'invoice', type: 'html' }],
    }),
  )
  form.set('invoice', new File([html], 'invoice.html', { type: 'text/html' }))
  const response = await fetch('http://127.0.0.1:3000/render', {
    method: 'POST',
    body: form,
  })
  assert.equal(response.status, 200)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.deepEqual(requests, ['/control'])
  const pdf = await PDFDocument.load(bytes)
  assert.equal(pdf.getPageCount(), 1)
  const { width, height } = pdf.getPage(0).getSize()
  assert(Math.abs(width - 595) < 2 && Math.abs(height - 842) < 2)
  const text = execFileSync('pdftotext', ['-', '-'], {
    input: bytes,
    encoding: 'utf8',
  })
  assert.match(text, /Static invoice/)
  assert(text.includes('{{customerName}} __STYLES__'))
  assert.doesNotMatch(text, /Script ran|Local file marker/)
} finally {
  await server.stop(true)
  await unlink(localFile)
}
console.log('HTML isolation and A4 fallback verified')
