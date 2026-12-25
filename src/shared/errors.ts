import { Data, Effect } from 'effect'

export class InvalidInput extends Data.TaggedError('InvalidInput')<{
  message: string
  cause?: unknown
}> {}

export class ConversionError extends Data.TaggedError('ConversionError')<{
  stage: string
  cause: unknown
}> {}

export class RenderTimeout extends Data.TaggedError('RenderTimeout')<{
  stage: string
  timeoutMs: number
}> {}

export function deadline<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stage: string,
  timeoutMs: number,
) {
  return timeoutMs === 0
    ? effect
    : effect.pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new RenderTimeout({ stage, timeoutMs })),
        }),
      )
}
