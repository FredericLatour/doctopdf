import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import PizZip from 'pizzip'

import type { Delimiters } from '../../src/documents/schemas'
import {
  cleanupDir,
  createZipFromFiles,
  docxWithDelimiters,
  fixtureBytes,
  fixtureText,
  getFreePort,
  parsePdfPageCount,
  repoRoot,
  waitForHttp,
} from '../helpers'

const suppliedImage = process.env.DOCTOPDF_E2E_IMAGE
const imageTag = suppliedImage || `doctopdf-test:${Date.now()}`
const containerName = `doctopdf-e2e-${Date.now()}`

const port = Number(process.env.DOCTOPDF_E2E_PORT ?? 38080)
let tempDir = ''

async function runDocker(args: string[]) {
  const process = Bun.spawn({
    cmd: ['docker', ...args],
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ])

  if (exitCode !== 0) {
    throw new Error(`docker ${args.join(' ')} failed:\n${stderr || stdout}`)
  }

  return stdout.trim()
}

async function extractTextWithContainer(
  pdfPath: string,
  targetContainer = containerName,
) {
  const fileName = pdfPath.split('/').at(-1)
  if (!fileName) {
    throw new Error(`Invalid pdf path: ${pdfPath}`)
  }

  const containerPath = `/tmp/${fileName}`
  await runDocker(['cp', pdfPath, `${targetContainer}:${containerPath}`])
  return await runDocker([
    'exec',
    targetContainer,
    'pdftotext',
    containerPath,
    '-',
  ])
}

function documentForm(
  endpoint: string,
  files: Array<{
    name: string
    type: string
    bytes: Uint8Array
    delimiters?: Delimiters
  }>,
  variables: Record<string, string>,
) {
  const form = new FormData()
  const zip = endpoint === '/render-zip' ? new PizZip() : undefined
  const documents = files.map(({ name, type, bytes, delimiters }) => {
    if (zip) {
      const file = `docs/${name}`
      zip.file(file, bytes)
      return { file, type, delimiters }
    }
    form.set(name, new File([bytes], name))
    return { field: name, type, delimiters }
  })
  form.set('manifest', JSON.stringify({ variables, documents }))
  if (zip) {
    form.set(
      'archive',
      new File([zip.generate({ type: 'arraybuffer' })], 'bundle.zip'),
    )
  }
  return form
}

async function verifyMixedDocuments(
  endpoint: string,
  targetContainer: string,
  targetPort: number,
) {
  const form = documentForm(
    endpoint,
    [
      {
        name: 'cover.docx',
        type: 'docx',
        bytes: await fixtureBytes('simple-template.docx'),
      },
      {
        name: 'invoice.html',
        type: 'html',
        bytes: await fixtureBytes('html/invoice.html'),
      },
      {
        name: 'summary.md',
        type: 'markdown',
        bytes: await fixtureBytes('markdown/simple.md'),
      },
    ],
    { title: 'Quarterly Review', customerName: 'Acme' },
  )
  const response = await fetch(`http://127.0.0.1:${targetPort}${endpoint}`, {
    method: 'POST',
    body: form,
  })
  expect(response.status).toBe(200)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const pdf = await PDFDocument.load(bytes)
  expect(pdf.getPageCount()).toBe(4)
  for (const page of pdf.getPages().slice(1, 3)) {
    // A5 in PDF points, allowing for print rounding.
    expect(Math.abs(page.getWidth() - 420)).toBeLessThan(2)
    expect(Math.abs(page.getHeight() - 595)).toBeLessThan(2)
  }
  const pdfPath = join(tempDir, 'ordered.pdf')
  await writeFile(pdfPath, bytes)
  const pages = (
    await extractTextWithContainer(pdfPath, targetContainer)
  ).split('\f')
  expect(pages[0]).toContain('Simple fixture')
  expect(pages[1]).toContain('Summer trail guide')
  expect(pages[1]).toContain('€2,040.00')
  expect(pages[2]).toContain('Work log')
  expect(pages[2]).toContain('36 hours')
  expect(pages[3]).toContain('Prepared for Acme')

  const images = await runDocker([
    'exec',
    targetContainer,
    'pdfimages',
    '-list',
    '/tmp/ordered.pdf',
  ])
  // The landscape includes an embedded PNG of the treeline on both pages.
  const treelines = images.matchAll(/^\s*(\d+)\s+\d+\s+image\s+640\s+200\b/gm)
  expect(Array.from(treelines, (match) => match[1])).toEqual(['2', '3'])
}

async function verifyHtmlIsolation(targetContainer: string) {
  const script = await Bun.file(
    join(repoRoot, 'tests/e2e/probes/html.ts'),
  ).text()
  expect(
    await runDocker(['exec', targetContainer, 'bun', '--eval', script]),
  ).toContain('verified')
}

describe('docker e2e', () => {
  beforeAll(async () => {
    tempDir = await mkdtemp('/tmp/doctopdf-e2e-')

    if (!suppliedImage) await runDocker(['build', '-t', imageTag, '.'])
    await runDocker([
      'run',
      '--detach',
      '--rm',
      '--name',
      containerName,
      '-p',
      `${port}:3000`,
      imageTag,
    ])

    await waitForHttp(`http://127.0.0.1:${port}/healthz`, 60000)
  }, 600000)

  afterAll(async () => {
    try {
      await runDocker(['rm', '-f', containerName])
    } catch {
      // ignore cleanup failures
    }
    await cleanupDir(tempDir)
  })

  test('render returns a merged pdf from docx and markdown fixtures', async () => {
    const form = new FormData()
    form.set(
      'manifest',
      JSON.stringify({
        variables: {
          title: 'Quarterly Review',
          subtitle: 'Q1 2026',
          customerName: 'Acme',
        },
        theme: 'default',
        outputName: 'review.pdf',
        documents: [
          { field: 'cover', type: 'docx' },
          { field: 'summary', type: 'markdown' },
        ],
      }),
    )
    form.set(
      'cover',
      new File(
        [await fixtureBytes('multi-field-template.docx')],
        'multi-field-template.docx',
      ),
    )
    form.set(
      'summary',
      new File([await fixtureText('markdown/rich.md')], 'rich.md', {
        type: 'text/markdown',
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/render`, {
      method: 'POST',
      body: form,
    })

    expect(response.status).toBe(200)
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect(await parsePdfPageCount(bytes)).toBeGreaterThanOrEqual(2)

    const pdfPath = join(tempDir, 'render.pdf')
    await writeFile(pdfPath, bytes)

    const text = await extractTextWithContainer(pdfPath)
    expect(text).toContain('Quarterly Review')
    expect(text).toContain('Prepared for Acme')
  }, 120000)

  test('render-zip returns a merged pdf from archive fixtures', async () => {
    const zipPath = join(tempDir, 'bundle.zip')
    await createZipFromFiles(
      [
        { source: 'multi-field-template.docx', pathInZip: 'docs/cover.docx' },
        { source: 'markdown/simple.md', pathInZip: 'docs/summary.md' },
      ],
      zipPath,
    )

    const form = new FormData()
    form.set(
      'manifest',
      JSON.stringify({
        variables: {
          title: 'Zip Review',
          customerName: 'Acme',
        },
        documents: [
          { file: 'docs/cover.docx', type: 'docx' },
          { file: 'docs/summary.md', type: 'markdown' },
        ],
      }),
    )
    form.set(
      'archive',
      new File([await Bun.file(zipPath).arrayBuffer()], 'bundle.zip', {
        type: 'application/zip',
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/render-zip`, {
      method: 'POST',
      body: form,
    })

    expect(response.status).toBe(200)
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect(await parsePdfPageCount(bytes)).toBeGreaterThanOrEqual(2)

    const pdfPath = join(tempDir, 'render-zip.pdf')
    await writeFile(pdfPath, bytes)

    const text = await extractTextWithContainer(pdfPath)
    expect(text).toContain('Zip Review')
    expect(text).toContain('Prepared for Acme')
  }, 120000)

  test.each(['/render', '/render-zip'])(
    '%s preserves HTML print layout and page order between DOCX and Markdown',
    (endpoint) => verifyMixedDocuments(endpoint, containerName, port),
    120000,
  )

  test(
    'standalone HTML uses A4 and blocks scripts, network and local files',
    () => verifyHtmlIsolation(containerName),
    30000,
  )

  describe('Fagus with Chromium unavailable', () => {
    const name = `${containerName}-fagus`
    let fagusPort: number

    beforeAll(async () => {
      fagusPort = await getFreePort()
      await runDocker([
        'run',
        '--detach',
        '--rm',
        '--name',
        name,
        '-p',
        `${fagusPort}:3000`,
        '-e',
        'HTML_RENDERER=fagus',
        '-e',
        'CHROMIUM_PATH=/does-not-exist',
        '-e',
        'MARKDOWN_TIMEOUT_MS=2000',
        '-e',
        'MARKDOWN_IDLE_MS=1000',
        imageTag,
      ])
      await waitForHttp(`http://127.0.0.1:${fagusPort}/healthz`, 60000)
    }, 90000)

    afterAll(async () => {
      await runDocker(['rm', '-f', name])
    })

    test.each(['/render', '/render-zip'])(
      '%s preserves mixed document layout and order',
      (endpoint) => verifyMixedDocuments(endpoint, name, fagusPort),
      120000,
    )

    test(
      'standalone HTML is isolated and defaults to A4',
      () => verifyHtmlIsolation(name),
      30000,
    )

    test('a stalled worker times out, recovers and closes on idle', async () => {
      const script = await Bun.file(
        join(repoRoot, 'tests/e2e/probes/fagus.ts'),
      ).text()
      expect(
        await runDocker(['exec', name, 'bun', '--eval', script]),
      ).toContain('verified')
    }, 30000)
  })

  test('an unknown HTML renderer stops the service at startup', async () => {
    await expect(
      runDocker([
        'run',
        '--rm',
        '-e',
        'HTML_RENDERER=unknown',
        imageTag,
        'timeout',
        '10s',
        'bun',
        'run',
        'src/main.ts',
      ]),
    ).rejects.toThrow(/Application failed[\s\S]*HTML_RENDERER/)
  }, 30000)

  test('render-zip returns 400 when a manifest file is missing from the archive', async () => {
    const zipPath = join(tempDir, 'bundle-missing-member.zip')
    await createZipFromFiles(
      [{ source: 'multi-field-template.docx', pathInZip: 'docs/cover.docx' }],
      zipPath,
    )

    const form = new FormData()
    form.set(
      'manifest',
      JSON.stringify({
        variables: {
          title: 'Broken Zip Review',
        },
        documents: [
          { file: 'docs/cover.docx', type: 'docx' },
          { file: 'docs/missing.md', type: 'markdown' },
        ],
      }),
    )
    form.set(
      'archive',
      new File([await Bun.file(zipPath).arrayBuffer()], 'bundle.zip', {
        type: 'application/zip',
      }),
    )

    const response = await fetch(`http://127.0.0.1:${port}/render-zip`, {
      method: 'POST',
      body: form,
    })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain(
      'Missing file "docs/missing.md" in zip archive',
    )
  }, 120000)

  test('environment and document delimiters render through the real pipeline for both endpoints', async () => {
    const configuredContainer = `${containerName}-delimiters`
    const configuredPort = await getFreePort()
    await runDocker([
      'run',
      '--detach',
      '--rm',
      '--name',
      configuredContainer,
      '-p',
      `${configuredPort}:3000`,
      '-e',
      'DOCX_DELIMITER_START=[',
      '-e',
      'DOCX_DELIMITER_END=]',
      '-e',
      'MARKDOWN_DELIMITER_START=[[',
      '-e',
      'MARKDOWN_DELIMITER_END=]]',
      imageTag,
    ])

    try {
      await waitForHttp(`http://127.0.0.1:${configuredPort}/healthz`, 60000)
      const files = [
        {
          name: 'environment.docx',
          type: 'docx',
          bytes: await docxWithDelimiters({ start: '[', end: ']' }),
        },
        {
          name: 'override.docx',
          type: 'docx',
          bytes: await fixtureBytes('simple-template.docx'),
          delimiters: { start: '{', end: '}' },
        },
        {
          name: 'environment.md',
          type: 'markdown',
          bytes: new TextEncoder().encode('# [[customerName]]'),
        },
        {
          name: 'override.md',
          type: 'md',
          bytes: new TextEncoder().encode('# {subtitle}'),
          delimiters: { start: '{', end: '}' },
        },
      ]

      for (const endpoint of ['/render', '/render-zip']) {
        const form = documentForm(endpoint, files, {
          title: 'E2E-CONFIGURED-TITLE',
          customerName: 'MD-ENV-MARKER',
          subtitle: 'MD-OVERRIDE-MARKER',
        })

        const response = await fetch(
          `http://127.0.0.1:${configuredPort}${endpoint}`,
          { method: 'POST', body: form },
        )
        expect(response.status).toBe(200)
        const bytes = new Uint8Array(await response.arrayBuffer())
        expect(await parsePdfPageCount(bytes)).toBeGreaterThanOrEqual(4)
        const pdfPath = join(tempDir, `configured-${endpoint.slice(1)}.pdf`)
        await writeFile(pdfPath, bytes)
        const text = await extractTextWithContainer(
          pdfPath,
          configuredContainer,
        )

        expect(text.match(/E2E-CONFIGURED-TITLE/g)).toHaveLength(2)
        expect(text).toContain('MD-ENV-MARKER')
        expect(text).toContain('MD-OVERRIDE-MARKER')
        expect(text).not.toContain('{title}')
        expect(text).not.toContain('[title]')
        expect(text).not.toContain('[[customerName]]')
        expect(text).not.toContain('{subtitle}')
      }
    } finally {
      await runDocker(['rm', '-f', configuredContainer])
    }
  }, 120000)

  test.each([
    ['incomplete', ['DOCX_DELIMITER_START=[[']],
    ['empty', ['DOCX_DELIMITER_START=', 'DOCX_DELIMITER_END=']],
  ] as const)(
    '%s environment delimiters stop the service at startup',
    async (_name, environment) => {
      await expect(
        runDocker([
          'run',
          '--rm',
          ...environment.flatMap((value) => ['-e', value]),
          imageTag,
        ]),
      ).rejects.toThrow('DELIMITER')
    },
    120000,
  )
  test('real Chromium cancels stalled pages, recovers, and closes when idle', async () => {
    const script = (
      await Bun.file(join(repoRoot, 'tests/e2e/probes/browser.ts')).text()
    ).replaceAll('../../../src/', './src/')
    expect(
      await runDocker(['exec', containerName, 'bun', '--eval', script]),
    ).toContain('verified')
  }, 30000)

  test('real LibreOffice timeout cleans up the process group and workspace', async () => {
    await runDocker([
      'cp',
      join(repoRoot, 'tests/fixtures/simple-template.docx'),
      `${containerName}:/tmp/converter-input.docx`,
    ])
    const script = (
      await Bun.file(join(repoRoot, 'tests/e2e/probes/converter.ts')).text()
    ).replaceAll('../../../src/', './src/')
    expect(
      await runDocker(['exec', containerName, 'bun', '--eval', script]),
    ).toContain('verified')
  }, 15000)

  test('HTTP disconnect stops rendering and removes its workspace', async () => {
    const abort = new AbortController()
    const task = fetch(`http://127.0.0.1:${port}/render`, {
      method: 'POST',
      body: stalledMarkdownForm(),
      signal: abort.signal,
    }).catch(() => undefined)
    try {
      await waitForJobs(containerName, true)
      await Bun.sleep(200)
      abort.abort()
      await task
      await waitForJobs(containerName, false)
      const response = await fetch(`http://127.0.0.1:${port}/render`, {
        method: 'POST',
        body: stalledMarkdownForm('# Recovery'),
      })
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    } finally {
      abort.abort()
      await task
    }
  }, 30000)

  test('container reaps subprocess zombies after DOCX and Markdown conversions', async () => {
    const form = new FormData()
    form.set(
      'manifest',
      JSON.stringify({
        variables: { title: 'Zombie Check' },
        documents: [
          { field: 'doc', type: 'docx' },
          { field: 'md', type: 'markdown' },
        ],
      }),
    )
    form.set(
      'doc',
      new File(
        [await fixtureBytes('simple-template.docx')],
        'simple-template.docx',
      ),
    )
    form.set('md', new File(['# {{title}}'], 'check.md'))

    const response = await fetch(`http://127.0.0.1:${port}/render`, {
      method: 'POST',
      body: form,
    })
    expect(response.status).toBe(200)
    await response.arrayBuffer()

    let zombies: string[] = []
    for (let attempt = 0; attempt < 20; attempt++) {
      zombies = await listZombies(containerName)
      if (zombies.length === 0) break
      await Bun.sleep(100)
    }
    expect(zombies).toEqual([])
  }, 60000)

  test.each(['SIGINT', 'SIGTERM'])(
    '%s interrupts remaining work after the drain deadline and exits cleanly',
    async (signal) => {
      const name = `${containerName}-shutdown`
      const shutdownPort = await getFreePort()
      const abort = new AbortController()
      let request: Promise<unknown> | undefined
      try {
        await runDocker([
          'run',
          '-d',
          '--name',
          name,
          '-p',
          `${shutdownPort}:3000`,
          '-e',
          'SHUTDOWN_TIMEOUT_MS=100',
          '-e',
          'MARKDOWN_CLOSE_TIMEOUT_MS=100',
          imageTag,
        ])
        await waitForHttp(`http://127.0.0.1:${shutdownPort}/healthz`, 10000)
        request = fetch(`http://127.0.0.1:${shutdownPort}/render`, {
          method: 'POST',
          body: stalledMarkdownForm(),
          signal: abort.signal,
        }).catch(() => undefined)
        await waitForJobs(name, true)
        await runDocker(['kill', `--signal=${signal}`, name])
        expect(await runDocker(['wait', name])).toBe('0')
        await request
      } finally {
        abort.abort()
        await runDocker(['rm', '-f', name])
        await request
      }
    },
    30000,
  )
})

function stalledMarkdownForm(text = '<script>while(true){}</script>') {
  const form = new FormData()
  form.set(
    'manifest',
    JSON.stringify({ documents: [{ field: 'body', type: 'md' }] }),
  )
  form.set('body', new File([text], 'body.md'))
  return form
}

async function waitForJobs(container: string, present: boolean) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const entries = await runDocker([
      'exec',
      container,
      'bun',
      '--eval',
      "import {readdir} from 'node:fs/promises'; console.log((await readdir('/tmp', {withFileTypes:true})).filter(e=>e.isDirectory() && e.name.startsWith('doctopdf-') && !e.name.startsWith('doctopdf-lo-profile-')).length)",
    ])
    if (Number(entries) > 0 === present) return
    await Bun.sleep(100)
  }
  throw new Error(
    `Job directories did not become ${present ? 'present' : 'empty'}`,
  )
}

async function listZombies(container: string): Promise<string[]> {
  const output = await runDocker([
    'exec',
    container,
    'bun',
    '--eval',
    "import { readdirSync, readFileSync } from 'node:fs'; const zombies = []; for (const pid of readdirSync('/proc')) { if (!/^\\d+$/.test(pid)) continue; try { const status = readFileSync('/proc/' + pid + '/status', 'utf8'); if (status.match(/^State:\\s+(\\S+)/m)?.[1] === 'Z') zombies.push(pid + ':' + (status.match(/^Name:\\s+(.+)/m)?.[1] ?? '?')); } catch {} } console.log(JSON.stringify(zombies))",
  ])
  return JSON.parse(output)
}
