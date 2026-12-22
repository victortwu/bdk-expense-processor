/**
 * F4 (bdk-expense-processor#19, REQ-OBS-4) unit contract: `promptHash`, `timedModelCall`, and how
 * `toDecisionRecord` carries `llm`. Spec .kiro/specs/expense-observability/spec.md section 6.
 * Expected hashes come from node:crypto here, never from the implementation.
 */
import { createHash } from 'node:crypto'
import {
  toDecisionRecord,
  toOverrideTrace,
  type DecisionTrace,
  type LlmCallTrace,
  type LlmTraceSink,
} from '../../lambdas/shared/expense/decisionRecord'
import { timedModelCall } from '../../lambdas/shared/aws/timedModelCall'
import { promptHash } from '../../lambdas/shared/utils/promptHash'

const sha16 = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16)

const MODEL = 'synthetic-model-id'
const PROMPT = 'SYNTHETIC-SYSTEM-PROMPT-3F8 classify this'

afterEach(() => jest.useRealTimers())

describe('F4 promptHash: first 16 hex chars of SHA-256 of the effective prompt', () => {
  it('known vectors (abc, empty string)', () => {
    expect(promptHash('abc')).toBe('ba7816bf8f01cfea')
    expect(promptHash('')).toBe('e3b0c44298fc1c14')
  })

  it('hashes UTF-8 bytes (multi-byte text, surrogate pairs)', () => {
    const s = 'caf\u00e9 \u{1F600} \u4e2d\u6587'
    expect(promptHash(s)).toBe(sha16(s))
  })

  it('null and undefined never throw and give a 16-hex string (treated as the empty prompt)', () => {
    expect(promptHash(null)).toBe(sha16(''))
    expect(promptHash(undefined)).toBe(sha16(''))
  })

  it('is stable and sensitive to a one-character change (and to whitespace)', () => {
    expect(promptHash(PROMPT)).toBe(promptHash(PROMPT))
    expect(promptHash(PROMPT)).not.toBe(promptHash(`${PROMPT} `))
    expect(promptHash(PROMPT)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('a 1 MB prompt hashes without throwing', () => {
    expect(promptHash('x'.repeat(1_000_000))).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('F4 timedModelCall: measures one call, records once, never alters the call', () => {
  it('success: returns the SAME result object, records exactly {modelId, promptHash, latencyMs, parseFailed:false} with latency from a fake clock', async () => {
    jest.useFakeTimers()
    const result = { body: 'r' }
    const record = jest.fn()
    const send = jest.fn(
      () => new Promise<typeof result>((res) => setTimeout(() => res(result), 250)),
    )

    const pending = timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send, record })
    await jest.advanceTimersByTimeAsync(250)

    await expect(pending).resolves.toBe(result)
    expect(send).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][0]).toStrictEqual({
      modelId: MODEL,
      promptHash: sha16(PROMPT),
      latencyMs: 250,
      parseFailed: false,
    })
  })

  it('latency is per call: two sequential calls each record their own latency', async () => {
    jest.useFakeTimers()
    const record = jest.fn()
    const slow = (ms: number) => () => new Promise<string>((res) => setTimeout(() => res('x'), ms))

    const a = timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send: slow(100), record })
    await jest.advanceTimersByTimeAsync(100)
    await a
    const b = timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send: slow(900), record })
    await jest.advanceTimersByTimeAsync(900)
    await b

    expect(record.mock.calls.map((c) => c[0].latencyMs)).toEqual([100, 900])
  })

  it('isParseFailed(result) true -> parseFailed true; the result is still returned unchanged', async () => {
    const result = { text: 'not json' }
    const record = jest.fn()
    const out = await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: async () => result,
      record,
      isParseFailed: (r) => r.text === 'not json',
    })
    expect(out).toBe(result)
    expect(record.mock.calls[0][0].parseFailed).toBe(true)
    expect('errorName' in record.mock.calls[0][0]).toBe(false)
  })

  it('isParseFailed false or absent -> parseFailed false', async () => {
    const record = jest.fn()
    await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: async () => 'ok',
      record,
      isParseFailed: () => false,
    })
    expect(record.mock.calls[0][0].parseFailed).toBe(false)
  })

  it('throttling: rethrows the IDENTICAL error object (name, message, stack untouched); trace has errorName only, never the message', async () => {
    jest.useFakeTimers()
    const err = Object.assign(new Error('Rate exceeded SYNTHETIC-DOC-TEXT'), {
      name: 'ThrottlingException',
    })
    const snapshot = { name: err.name, message: err.message, stack: err.stack }
    const record = jest.fn()
    const send = () => new Promise<never>((_, rej) => setTimeout(() => rej(err), 100))

    const pending = timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send, record })
    const caught = pending.catch((e) => e)
    await jest.advanceTimersByTimeAsync(100)

    expect(await caught).toBe(err)
    expect({ name: err.name, message: err.message, stack: err.stack }).toEqual(snapshot)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record.mock.calls[0][0]).toStrictEqual({
      modelId: MODEL,
      promptHash: sha16(PROMPT),
      latencyMs: 100,
      parseFailed: false,
      errorName: 'ThrottlingException',
    })
    expect(JSON.stringify(record.mock.calls[0][0])).not.toContain('SYNTHETIC-DOC-TEXT')
  })

  it.each([
    ['a string', 'plain string rejection'],
    ['undefined', undefined],
    ['null', null],
    ['a plain object', { name: 'NotAnError', message: 'x' }],
  ])(
    'rejection with %s: rethrown as the same value; errorName is UnknownError (no crash reading .name)',
    async (_l, value) => {
      const record = jest.fn()
      const send = () => Promise.reject(value)
      const caught = await timedModelCall({
        modelId: MODEL,
        systemPrompt: PROMPT,
        send,
        record,
      }).catch((e) => ({ e }))
      expect((caught as { e: unknown }).e).toBe(value)
      expect(record.mock.calls[0][0].errorName).toBe('UnknownError')
    },
  )

  it('errorName is capped at the first 64 chars of a 5000-char error name', async () => {
    const long = 'E'.repeat(40) + 'F'.repeat(4960)
    const err = Object.assign(new Error('x'), { name: long })
    const record = jest.fn()
    await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: () => Promise.reject(err),
      record,
    }).catch(() => undefined)
    const name = record.mock.calls[0][0].errorName as string
    expect(name.length).toBeLessThanOrEqual(64)
    expect(name).toBe(long.slice(0, 64))
  })

  it('an Error whose name is not a string records UnknownError', async () => {
    const err = Object.assign(new Error('x'), { name: 42 as unknown as string })
    const record = jest.fn()
    await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: () => Promise.reject(err),
      record,
    }).catch(() => undefined)
    expect(record.mock.calls[0][0].errorName).toBe('UnknownError')
  })

  it('an Error whose name getter throws is still rethrown as the same object, trace records UnknownError', async () => {
    const err = new Error('x')
    Object.defineProperty(err, 'name', {
      get() {
        throw new Error('getter boom')
      },
    })
    const record = jest.fn()
    const caught = await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: () => Promise.reject(err),
      record,
    }).catch((e) => e)
    expect(caught).toBe(err)
    expect(record.mock.calls[0][0].errorName).toBe('UnknownError')
  })

  it('an Error with an empty name records UnknownError (a failed call never looks like a success)', async () => {
    const err = Object.assign(new Error('x'), { name: '' })
    const record = jest.fn()
    await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: () => Promise.reject(err),
      record,
    }).catch(() => undefined)
    expect(record.mock.calls[0][0].errorName).toBe('UnknownError')
  })

  it('a synchronous throw inside send is rethrown unchanged and recorded', async () => {
    const err = new TypeError('sync boom')
    const record = jest.fn()
    const send = (): Promise<never> => {
      throw err
    }
    const caught = await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send,
      record,
    }).catch((e) => e)
    expect(caught).toBe(err)
    expect(record.mock.calls[0][0].errorName).toBe('TypeError')
  })

  it('null and empty system prompt: call proceeds, result returned, promptHash is a 16-hex string', async () => {
    for (const systemPrompt of [null, undefined, '']) {
      const record = jest.fn()
      const out = await timedModelCall({
        modelId: MODEL,
        systemPrompt,
        send: async () => 7,
        record,
      })
      expect(out).toBe(7)
      expect(record.mock.calls[0][0].promptHash).toBe(sha16(''))
    }
  })

  it('record throws (sync): the result is still returned unchanged and nothing throws', async () => {
    const result = { r: 1 }
    const record = jest.fn(() => {
      throw new RangeError('record boom')
    })
    await expect(
      timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send: async () => result, record }),
    ).resolves.toBe(result)
    expect(record).toHaveBeenCalled()
  })

  it('record throws while send rejected: the ORIGINAL error is rethrown, not the record error', async () => {
    const err = Object.assign(new Error('original'), { name: 'ThrottlingException' })
    const record = jest.fn(() => {
      throw new RangeError('record boom')
    })
    const caught = await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: () => Promise.reject(err),
      record,
    }).catch((e) => e)
    expect(caught).toBe(err)
  })

  it('record rejects asynchronously: a rejection handler IS attached to the returned promise, result returned', async () => {
    const p = Promise.reject(new Error('late record failure'))
    const thenSpy = jest.spyOn(p, 'then')
    const sink: LlmTraceSink = () => p
    const out = await timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: async () => 'ok',
      record: sink,
    })
    expect(out).toBe('ok')
    expect(thenSpy.mock.calls.some((c) => typeof c[1] === 'function')).toBe(true)
  })

  it('record hangs (never-resolving promise): the call still returns promptly (record is not awaited)', async () => {
    const call = timedModelCall({
      modelId: MODEL,
      systemPrompt: PROMPT,
      send: async () => 'ok',
      record: () => new Promise(() => undefined),
    })
    const winner = await Promise.race([call, new Promise((r) => setTimeout(() => r('HUNG'), 1000))])
    expect(winner).toBe('ok')
  })

  it('isParseFailed throws: the result is still returned and nothing throws', async () => {
    const record = jest.fn()
    await expect(
      timedModelCall({
        modelId: MODEL,
        systemPrompt: PROMPT,
        send: async () => 'ok',
        record,
        isParseFailed: () => {
          throw new Error('predicate boom')
        },
      }),
    ).resolves.toBe('ok')
  })

  it('isParseFailed throws: record is STILL called once with modelId, promptHash, latencyMs and parseFailed false', async () => {
    const record = jest.fn()
    await expect(
      timedModelCall({
        modelId: MODEL,
        systemPrompt: PROMPT,
        send: async () => 'ok',
        record,
        isParseFailed: () => {
          throw new Error('predicate boom')
        },
      }),
    ).resolves.toBe('ok')
    expect(record).toHaveBeenCalledTimes(1)
    const t = record.mock.calls[0][0]
    expect(t.modelId).toBe(MODEL)
    expect(t.promptHash).toBe(sha16(PROMPT))
    expect(typeof t.latencyMs).toBe('number')
    expect(t.parseFailed).toBe(false)
  })

  it('promptHash path throws (createHash fails): the call result is still returned and send ran exactly once', async () => {
    const spy = jest
      .spyOn(require('node:crypto') as typeof import('node:crypto'), 'createHash')
      .mockImplementation(() => {
        throw new RangeError('hash boom')
      })
    const send = jest.fn(async () => 'ok')
    try {
      await expect(
        timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send, record: jest.fn() }),
      ).resolves.toBe('ok')
      expect(spy).toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('does not retry or re-invoke send, even when send rejects', async () => {
    const send = jest.fn(() => Promise.reject(new Error('x')))
    await timedModelCall({ modelId: MODEL, systemPrompt: PROMPT, send, record: jest.fn() }).catch(
      () => undefined,
    )
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('F4 toDecisionRecord carries llm (pure builder)', () => {
  const T: LlmCallTrace = {
    modelId: MODEL,
    promptHash: sha16(PROMPT),
    latencyMs: 12,
    parseFailed: false,
  }
  const base = {
    committed: true,
    documentId: 'DOC-F4',
    tenantId: 'bdk',
    intent: {
      result: {
        financialIntent: 'bill',
        referencedInvoiceNumbers: [],
        intentConfidence: 'high',
        intentRationale: 'r',
      },
      source: 'model',
    },
  }
  const record = (extra: Record<string, unknown>) =>
    toDecisionRecord({ ...base, ...extra } as unknown as DecisionTrace) as unknown as Record<
      string,
      unknown
    >

  it('llm.intent and llm.line_items are copied into the record as given', () => {
    const r = record({ llm: { intent: T, line_items: { ...T, parseFailed: true } } })
    expect(r.llm).toStrictEqual({ intent: T, line_items: { ...T, parseFailed: true } })
  })

  it('only the calls that happened appear: llm.intent alone has no line_items key', () => {
    const r = record({ llm: { intent: T } })
    expect(r.llm).toStrictEqual({ intent: T })
    expect('line_items' in (r.llm as object)).toBe(false)
  })

  it('errorName is kept and nothing else is added', () => {
    const r = record({ llm: { intent: { ...T, errorName: 'ThrottlingException' } } })
    expect((r.llm as { intent: unknown }).intent).toStrictEqual({
      ...T,
      errorName: 'ThrottlingException',
    })
  })

  it('no llm on the trace, or an empty llm map: the record has NO llm key (never undefined, never {})', () => {
    expect('llm' in record({})).toBe(false)
    expect('llm' in record({ llm: {} })).toBe(false)
  })

  it('stores only {modelId, promptHash, latencyMs, parseFailed, errorName?} per call: extra keys (message etc.) are dropped, clean shape and key order unchanged', () => {
    const dirty = {
      ...T,
      errorName: 'ThrottlingException',
      message: 'SYNTHETIC-DOC-TEXT',
      stack: 'SYNTHETIC-DOC-TEXT stack',
      extra: { nested: 'SYNTHETIC-DOC-TEXT' },
    }
    const r = record({
      llm: { intent: dirty, line_items: { ...T, message: 'SYNTHETIC-DOC-TEXT' } },
    })
    const llm = r.llm as Record<string, Record<string, unknown>>
    expect(llm.intent).toStrictEqual({ ...T, errorName: 'ThrottlingException' })
    expect(llm.line_items).toStrictEqual(T)
    expect(JSON.stringify(r.llm)).not.toContain('SYNTHETIC-DOC-TEXT')
    const clean = record({ llm: { intent: T } }).llm as { intent: object }
    expect(Object.keys(clean.intent)).toEqual(Object.keys(T))
  })

  it('toOverrideTrace documentProfileHash equals promptHash(documentProfile) for the same string', () => {
    const profile = 'SYNTHETIC-PROFILE-9A1 vendor layout'
    const o = toOverrideTrace({
      ...base,
      overrideInputs: { noInvoiceNumber: false, documentProfile: profile },
    } as unknown as DecisionTrace)
    expect(o?.documentProfileHash).toBe(promptHash(profile))
  })
})
