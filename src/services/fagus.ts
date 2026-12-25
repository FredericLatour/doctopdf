import type { HtmlSession } from './html-renderer'

export async function launchFagus(): Promise<HtmlSession> {
  const { Engine, Fagus } = await import('fagus')
  const engine = new Engine({
    systemFonts: true,
    sansSerif: 'Liberation Sans',
    serif: 'Liberation Serif',
    monospace: 'Liberation Mono',
    // The Effect deadline owns cancellation, including MARKDOWN_TIMEOUT_MS=0.
    // Disable Fagus's shorter document limit and use the longest supported
    // worker response timer (the SDK requires a positive value in seconds).
    timeLimit: 0,
    timeout: (2 ** 31 - 1) / 1000,
  })
  return {
    close: () => engine.close(),
    render: async ({ html }, signal) => {
      // No base directory or resolver: only resources embedded in the input.
      // The SDK stops an aborted worker and starts a fresh one on the next job.
      try {
        const pdf = await Fagus.html(html).render(engine, { signal })
        return pdf.bytes
      } finally {
        if (signal.aborted) await engine.close()
      }
    },
  }
}
