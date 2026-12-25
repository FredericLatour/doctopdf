import { Context, Effect, type Fiber, Layer, Scope, Semaphore } from 'effect'
import { ConversionError, deadline, RenderTimeout } from '../shared/errors'
import { cancellable } from './cancellation'
import { launchChromium } from './chromium'
import { RenderConfig, type RenderSettings } from './config'
import { launchFagus } from './fagus'

interface HtmlInput {
  format: 'markdown' | 'html'
  html: string
}

export interface HtmlSession {
  isConnected?: () => boolean
  render: (input: HtmlInput, signal: AbortSignal) => Promise<Uint8Array>
  close: () => Promise<void>
}
type Launchers = Record<
  RenderSettings['htmlRenderer'],
  (config: RenderSettings) => Promise<HtmlSession>
>

export class HtmlRenderer extends Context.Service<
  HtmlRenderer,
  {
    render: (
      input: HtmlInput,
    ) => Effect.Effect<Uint8Array, ConversionError | RenderTimeout>
  }
>()('doctopdf/HtmlRenderer') {
  static get layer() {
    return makeHtmlRendererLayer({
      chromium: launchChromium,
      fagus: launchFagus,
    })
  }
}

export function makeHtmlRendererLayer(launchers: Launchers) {
  return Layer.effect(
    HtmlRenderer,
    Effect.gen(function* () {
      const config = yield* RenderConfig
      const launch = launchers[config.htmlRenderer]
      const stage = config.htmlRenderer === 'chromium' ? 'browser' : 'fagus'
      const failure = (operation: string, cause: unknown) =>
        cause instanceof RenderTimeout
          ? cause
          : new ConversionError({ stage: `${stage}.${operation}`, cause })
      const scope = yield* Scope.Scope
      const gate = yield* Semaphore.make(1)
      let session: HtmlSession | undefined
      let idle: Fiber.Fiber<void, never> | undefined
      let generation = 0
      const close = Effect.suspend(() => {
        const current = session
        session = undefined
        return current
          ? Effect.tryPromise({
              try: current.close,
              catch: (cause) =>
                new ConversionError({ stage: `${stage}.close`, cause }),
            }).pipe(Effect.orDie, Effect.uninterruptible)
          : Effect.void
      })
      yield* Effect.addFinalizer(() => close)
      const render = (input: HtmlInput) =>
        gate.withPermit(
          Effect.gen(function* () {
            generation++
            if (idle) {
              yield* Effect.sync(() => idle?.interruptUnsafe())
              idle = undefined
            }
            if (session?.isConnected?.() === false) yield* close
            // Ownership is recorded inside the uninterruptible acquisition:
            // cancellation must not land between launch completion and assignment.
            const current =
              session ??
              (yield* Effect.tryPromise({
                try: () => launch(config),
                catch: (cause) => failure('launch', cause),
              }).pipe(
                Effect.tap((acquired) =>
                  Effect.sync(() => {
                    session = acquired
                  }),
                ),
                Effect.uninterruptible,
              ))
            return yield* deadline(
              cancellable(
                (signal) => current.render(input, signal),
                (cause) => failure('render', cause),
              ),
              input.format,
              config.markdownTimeoutMs,
            )
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                const expected = ++generation
                if (config.idleMs > 0) {
                  idle = yield* Effect.sleep(config.idleMs).pipe(
                    Effect.andThen(
                      gate.withPermit(
                        Effect.suspend(() =>
                          expected === generation ? close : Effect.void,
                        ),
                      ),
                    ),
                    Effect.catchDefect(() =>
                      Effect.logError('HTML renderer idle cleanup failed'),
                    ),
                    Effect.forkIn(scope),
                  )
                }
              }),
            ),
          ),
        )
      return { render }
    }),
  )
}
