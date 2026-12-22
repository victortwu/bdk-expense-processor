import type { LlmTraceSink } from '../expense/decisionRecord'
import { promptHash } from '../utils/promptHash'

export interface TimedModelCallOptions<T> {
  modelId: string
  /** The prompt to fingerprint (hashed, never stored). */
  systemPrompt: string | null | undefined
  /** The model call, unchanged. Its result or error is returned or rethrown as is. */
  send: () => Promise<T>
  /** Observability sink. Not awaited; any failure of it is swallowed. */
  record: LlmTraceSink
  isParseFailed?: (result: T) => boolean
}

/** At most 64 chars of the error's name; a hostile or missing name must not change the call's error. */
const errorNameOf = (err: unknown): string => {
  try {
    if (err instanceof Error && typeof err.name === 'string')
      return err.name.slice(0, 64) || 'UnknownError'
  } catch {
    // fall through
  }
  return 'UnknownError'
}

/** Runs `send` once and records {modelId, promptHash, latencyMs, parseFailed, errorName?}. */
export const timedModelCall = async <T>(opts: TimedModelCallOptions<T>): Promise<T> => {
  const start = performance.now()
  // Never throws and never waits: bookkeeping must not change a model call's outcome.
  const emit = (parseFailed: boolean, errorName?: string): void => {
    try {
      const sunk = opts.record({
        modelId: opts.modelId,
        promptHash: promptHash(opts.systemPrompt),
        latencyMs: Math.round(performance.now() - start),
        parseFailed,
        ...(errorName ? { errorName } : {}),
      })
      Promise.resolve(sunk).catch(() => undefined)
    } catch {
      // swallowed on purpose
    }
  }
  let result: T
  try {
    result = await opts.send()
  } catch (err) {
    emit(false, errorNameOf(err))
    throw err
  }
  let parseFailed = false
  try {
    parseFailed = !!opts.isParseFailed?.(result)
  } catch {
    // a failing predicate must not drop the trace
  }
  emit(parseFailed)
  return result
}
