import type { Page } from 'playwright-core'
import { RenderTimeout } from '../shared/errors'
import type { RenderSettings } from './config'
import type { HtmlSession } from './html-renderer'

export async function launchChromium(
  config: RenderSettings,
): Promise<HtmlSession> {
  const { chromium, errors } = await import('playwright-core')
  const launchTimeoutMs = config.markdownTimeoutMs || 30000
  const launchFailed = (cause: unknown): never => {
    if (cause instanceof errors.TimeoutError)
      throw new RenderTimeout({
        stage: 'browser.launch',
        timeoutMs: launchTimeoutMs,
      })
    throw cause
  }
  const server = await chromium
    .launchServer({
      executablePath: config.chromiumPath,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      timeout: launchTimeoutMs,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    })
    .catch(launchFailed)
  // A single owner handles shutdown; a timer escalates stalled graceful closure.
  let closing: Promise<void> | undefined
  const close = () => {
    closing ??= (async () => {
      const timer = setTimeout(() => {
        void server.kill().catch(() => server.process().kill('SIGKILL'))
      }, config.closeTimeoutMs)
      try {
        await server.close()
      } catch (cause) {
        try {
          await server.kill()
        } catch (cleanup) {
          throw new AggregateError([cause, cleanup], 'Browser shutdown failed')
        }
      } finally {
        clearTimeout(timer)
      }
    })()
    return closing
  }
  try {
    const browser = await chromium
      .connect(server.wsEndpoint(), {
        timeout: launchTimeoutMs,
      })
      .catch(launchFailed)
    return {
      isConnected: () => !closing && browser.isConnected(),
      close,
      render: async ({ format, html }, signal) => {
        const abort = () => {
          void close().catch(() => undefined)
        }
        signal.addEventListener('abort', abort, { once: true })
        try {
          signal.throwIfAborted()
          const standalone = format === 'html'
          const context = await browser.newContext(
            standalone
              ? {
                  javaScriptEnabled: false,
                  offline: true,
                  serviceWorkers: 'block',
                }
              : {},
          )
          const outcome = await (async () => {
            const page = await context.newPage()
            if (standalone) {
              await loadHtmlDocument(page, html, config.markdownTimeoutMs)
            } else {
              await page.setContent(html, {
                waitUntil: config.waitUntil,
                timeout: config.markdownTimeoutMs,
              })
            }
            return await page.pdf({
              format: 'A4',
              printBackground: true,
              preferCSSPageSize: standalone,
            })
          })().then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          const timer = setTimeout(abort, config.closeTimeoutMs)
          try {
            await context.close()
          } catch (cleanup) {
            if (!outcome.ok)
              throw new AggregateError(
                [outcome.error, cleanup],
                'Rendering and page cleanup failed',
              )
            throw cleanup
          } finally {
            clearTimeout(timer)
          }
          if (!outcome.ok) throw outcome.error
          return outcome.value
        } catch (cause) {
          if (cause instanceof errors.TimeoutError)
            throw new RenderTimeout({
              stage: 'browser.render',
              timeoutMs: config.markdownTimeoutMs,
            })
          throw cause
        } finally {
          signal.removeEventListener('abort', abort)
          if (closing) await closing
        }
      },
    }
  } catch (error) {
    try {
      await close()
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Browser connection and cleanup failed',
      )
    }
    throw error
  }
}

async function loadHtmlDocument(page: Page, html: string, timeout: number) {
  // Fulfill the document in memory so Chromium enforces the policy before
  // parsing any markup, without rewriting the doctype or using a file URL.
  const url = 'https://document.invalid/'
  await page.context().route('**/*', (route) => route.abort('blockedbyclient'))
  await page.route(
    url,
    (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Content-Security-Policy': [
            'sandbox',
            "default-src 'none'",
            "base-uri 'none'",
            "style-src 'unsafe-inline' data:",
            'img-src data:',
            'font-src data:',
            'media-src data:',
          ].join('; '),
          'X-DNS-Prefetch-Control': 'off',
        },
        body: html,
      }),
    { times: 1 },
  )
  await page.emulateMedia({ media: 'print' })
  await page.goto(url, { waitUntil: 'load', timeout })
}
