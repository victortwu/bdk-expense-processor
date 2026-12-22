import type { LlmCallTrace, LlmTraceSink } from '../expense/decisionRecord'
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

/** Never throws and never waits: bookkeeping must not change a model call's outcome. */
const emit = <T>(
  { modelId, systemPrompt, record }: TimedModelCallOptions<T>,
  latencyMs: number,
  extra: () => Pick<LlmCallTrace, 'parseFailed'> & Partial<Pick<LlmCallTrace, 'errorName'>>,
): void => {
  try {
    const sunk = record({ modelId, promptHash: promptHash(systemPrompt), latencyMs, ...extra() })
    Promise.resolve(sunk).catch(() => undefined)
  } catch {
    // swallowed on purpose
  }
}

/** Runs `send` once and records {modelId, promptHash, latencyMs, parseFailed, errorName?}. */
export const timedModelCall = async <T>(opts: TimedModelCallOptions<T>): Promise<T> => {
  const start = performance.now()
  let result: T
  try {
    result = await opts.send()
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start)
    emit(opts, latencyMs, () => ({
      parseFailed: false,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    }))
    throw err
  }
  const latencyMs = Math.round(performance.now() - start)
  emit(opts, latencyMs, () => ({ parseFailed: !!opts.isParseFailed?.(result) }))
  return result
}
