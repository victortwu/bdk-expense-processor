/**
 * F4 (bdk-expense-processor#19, REQ-OBS-4) handler-level contract: `llm.intent` and `llm.line_items`
 * ({ modelId, promptHash, latencyMs, parseFailed, errorName? }) on the stored `DOC#id/decision` item.
 *
 * Real path through test/helpers/handlerHarness.ts: Parsely detail -> vendor rule (in-memory table)
 * -> REAL classifyIntent -> REAL decideBooking -> REAL applyRules / catalogReconcile / extractLineItems.
 * Stubbed boundaries only: Bedrock (at the client, one stub that answers BOTH calls and records what
 * was sent), DynamoDB (fakeTable), S3, EventBridge, QBO via global.fetch (unstubbed URL throws). All
 * text is synthetic. Contract: spec .kiro/specs/expense-observability/spec.md sections 0, 1 (D2, D3, D6), 2, 6.
 *
 * Expected values are derived from what the Bedrock stub RECEIVED (model id, system prompt text, the
 * extraction text minus the document) and node:crypto, never from the implementation.
 *
 * Seam assumptions (see the report): the two Bedrock calls go through `timedModelCall` exported by
 * lambdas/shared/aws/timedModelCall.ts and are looked up on the module object at call time (so
 * `jest.spyOn(module, 'timedModelCall')` intercepts them). Nothing else is assumed about how the
 * trace reaches the handler.
 */
import { createHash } from 'node:crypto'
import {
  DETAIL,
  DOC_ID,
  DOC_PK,
  BILL_TEXT,
  RULE,
  bedrockMock,
  ddbMock,
  UpdateCommand,
  InvokeModelCommand,
  installHarnessHooks,
  resetMocks,
  setup,
  invoke,
  bill,
  purchasePosts,
  decisionItem,
  decisionUpdates,
  runFingerprint,
  obsFailureLogs,
  type FakeTable,
  type Item,
} from '../helpers/handlerHarness'

installHarnessHooks()

const sha16 = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16)

const PROFILE = 'SYNTHETIC-PROFILE-4M2 Bills from this vendor say Amount Due; receipts say Paid.'
const CUSTOM_EXTRACT = 'SYNTHETIC-EXTRACT-PROMPT-4C1 Return grandTotal and nonFoodItems as JSON.'
const MODEL_OUT_MARKER = 'SYNTHETIC-MODEL-OUT-8P1'
const DOC_MARKER = 'SYNTHETIC-DOC-MARKER-5K2'
const ERR_MARKER = 'SYNTHETIC-ERR-MSG-2D9'

const CATALOG: Item = { ...RULE, ruleType: 'catalog_reconcile', config: {} }
const CATALOG_CUSTOM: Item = { ...CATALOG, config: { extractionPrompt: CUSTOM_EXTRACT } }
const GOOD_EXTRACTION = { grandTotal: 100, tax: 0, deliveryFee: 0, nonFoodItems: [] }

// ── one Bedrock stub that answers both calls and keeps what was sent ──
type Say = string | Record<string, unknown> | Error
const encode = (say: string | Record<string, unknown>) =>
  new TextEncoder().encode(
    JSON.stringify({
      output: {
        message: { content: [{ text: typeof say === 'string' ? say : JSON.stringify(say) }] },
      },
    }),
  )

/** The intent call is the one whose payload has a top-level `system`; the extraction call has none. */
const stubModel = (o: { intent?: Say; extraction?: Say; delayMs?: number } = {}) => {
  const intent = o.intent ?? bill()
  const extraction = o.extraction ?? GOOD_EXTRACTION
  bedrockMock.on(InvokeModelCommand).callsFake(async (input: { body: string }) => {
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs))
    const say = JSON.parse(input.body).system ? intent : extraction
    if (say instanceof Error) throw say
    return { body: encode(say) } as never
  })
}

interface Sent {
  kind: 'intent' | 'extraction'
  modelId: string
  /** intent: the system prompt text. extraction: the whole user message text. */
  text: string
}
const sent = (): Sent[] =>
  bedrockMock.commandCalls(InvokeModelCommand).map((c) => {
    const input = c.args[0].input as { modelId: string; body: string }
    const body = JSON.parse(input.body)
    return body.system
      ? { kind: 'intent', modelId: input.modelId, text: body.system[0].text as string }
      : {
          kind: 'extraction',
          modelId: input.modelId,
          text: body.messages[0].content[0].text as string,
        }
  })
const last = (kind: Sent['kind']): Sent => {
  const all = sent().filter((s) => s.kind === kind)
  if (all.length === 0) throw new Error(`no ${kind} call reached the Bedrock stub`)
  return all[all.length - 1]
}
/** The extraction system prompt actually sent = the sent text minus the `\n\n---\n\n<document>` tail. */
const extractionPrompt = (s: Sent, doc = BILL_TEXT): string => {
  const tail = `\n\n---\n\n${doc}`
  expect(s.text.endsWith(tail)).toBe(true)
  return s.text.slice(0, s.text.length - tail.length)
}

interface Call {
  modelId: unknown
  promptHash: unknown
  latencyMs: unknown
  parseFailed: unknown
  errorName?: unknown
}
const llmOf = (table: FakeTable) =>
  (decisionItem(table) as { llm?: { intent?: Call; line_items?: Call } } | undefined)?.llm
const hasLlmKey = (table: FakeTable) => !!decisionItem(table) && 'llm' in decisionItem(table)!

/** Exactly the contract shape for a clean call; latency checked as a sane number, not by value. */
const expectCall = (
  call: Call | undefined,
  want: { modelId: string; prompt: string; parseFailed?: boolean },
) => {
  expect(call).toBeDefined()
  const { latencyMs, ...rest } = call as Call
  expect(rest).toStrictEqual({
    modelId: want.modelId,
    promptHash: sha16(want.prompt),
    parseFailed: want.parseFailed ?? false,
  })
  expect(typeof latencyMs).toBe('number')
  expect(Number.isFinite(latencyMs)).toBe(true)
  expect(latencyMs as number).toBeGreaterThanOrEqual(0)
}

const booked = async (rule: Item, say: Parameters<typeof stubModel>[0] = {}) => {
  const table = setup({ rule })
  stubModel(say)
  await invoke()
  return table
}

describe('F4 AC1: llm.intent is recorded for the intent call (real handler, real classifyIntent)', () => {
  it('1. no profile: {modelId, promptHash, latencyMs, parseFailed:false} from what the stub received', async () => {
    const table = await booked(RULE)
    const intent = last('intent')

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(intent.modelId.length).toBeGreaterThan(0)
    expectCall(llmOf(table)?.intent, { modelId: intent.modelId, prompt: intent.text })
    // an amount_range vendor makes no extraction call: the key is absent, not undefined
    expect(sent().filter((s) => s.kind === 'extraction')).toHaveLength(0)
    expect('line_items' in llmOf(table)!).toBe(false)
  })

  it('2. a vendor documentProfile changes the hash; the hash is of the full prompt that was sent', async () => {
    const plain = await booked(RULE)
    const plainSent = last('intent')
    const plainHash = llmOf(plain)?.intent?.promptHash
    expect(plainHash).toBe(sha16(plainSent.text))

    resetMocks()
    const withProfile = await booked({ ...RULE, documentProfile: PROFILE })
    const profileSent = last('intent')
    expect(profileSent.text).toContain(PROFILE)
    expectCall(llmOf(withProfile)?.intent, {
      modelId: profileSent.modelId,
      prompt: profileSent.text,
    })
    expect(llmOf(withProfile)?.intent?.promptHash).not.toBe(plainHash)
  })

  it('3. the record is part of the single decision write (one UpdateCommand, llm in its SET)', async () => {
    await booked(RULE)
    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(Object.values(updates[0].ExpressionAttributeNames ?? {})).toContain('llm')
  })

  it('4. latencyMs measures the model call (stub delayed 40 ms)', async () => {
    const table = await booked(RULE, { delayMs: 40 })
    const ms = llmOf(table)?.intent?.latencyMs as number
    expect(ms).toBeGreaterThanOrEqual(20)
    expect(ms).toBeLessThan(5000)
  })

  it.each([
    ['reminder (informational)', bill({ financialIntent: 'reminder' }), 'skipped'],
    ['low confidence (needs_review)', bill({ intentConfidence: 'low' }), 'needs_input'],
  ])('5. a non-booking outcome still records llm.intent: %s', async (_n, model, status) => {
    const table = await booked(RULE, { intent: model })
    expect(table.get(DOC_PK, 'state')?.status).toBe(status)
    expect(purchasePosts()).toBe(0)
    expectCall(llmOf(table)?.intent, {
      modelId: last('intent').modelId,
      prompt: last('intent').text,
    })
  })

  it('6. no model call (document has no extracted text): no llm key at all, and no Bedrock call', async () => {
    const table = setup({ text: '' })
    stubModel()
    await invoke()
    expect(sent()).toHaveLength(0)
    expect(hasLlmKey(table)).toBe(false)
  })
})

describe('F4 AC2: llm.line_items for a catalog_reconcile document', () => {
  it('7. both calls recorded; line_items hash = hash of the extraction prompt actually sent (document excluded)', async () => {
    const table = await booked(CATALOG)
    const ext = last('extraction')
    const prompt = extractionPrompt(ext)

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(purchasePosts()).toBe(1)
    expect(prompt.length).toBeGreaterThan(0)
    expectCall(llmOf(table)?.line_items, { modelId: ext.modelId, prompt })
    expectCall(llmOf(table)?.intent, {
      modelId: last('intent').modelId,
      prompt: last('intent').text,
    })
    // the document text is NOT part of the hashed prompt
    expect(llmOf(table)?.line_items?.promptHash).not.toBe(sha16(ext.text))
    expect(llmOf(table)?.line_items?.promptHash).not.toBe(llmOf(table)?.intent?.promptHash)
  })

  it('8. a rule with a custom extractionPrompt hashes that effective prompt (custom text + the appended note)', async () => {
    const dflt = await booked(CATALOG)
    const defaultHash = llmOf(dflt)?.line_items?.promptHash

    resetMocks()
    const table = await booked(CATALOG_CUSTOM)
    const ext = last('extraction')
    const prompt = extractionPrompt(ext)
    expect(prompt).toContain(CUSTOM_EXTRACT)
    expectCall(llmOf(table)?.line_items, { modelId: ext.modelId, prompt })
    expect(llmOf(table)?.line_items?.promptHash).not.toBe(defaultHash)
  })

  it('9. the same document text hashes the same prompt: the hash does not depend on the document', async () => {
    const a = await booked(CATALOG)
    resetMocks()
    const t = setup({ rule: CATALOG, text: `${BILL_TEXT} extra synthetic line` })
    stubModel()
    await invoke()
    expect(llmOf(a)?.line_items?.promptHash).toMatch(/^[0-9a-f]{16}$/)
    expect(llmOf(t)?.line_items?.promptHash).toBe(llmOf(a)?.line_items?.promptHash)
  })

  it('10. non-financial document with a catalog rule: only line_items (the intent gate did not run)', async () => {
    const table = setup({ rule: CATALOG })
    stubModel()
    await invoke({ ...DETAIL, documentType: 'other' })
    expect(sent().filter((s) => s.kind === 'intent')).toHaveLength(0)
    const llm = llmOf(table)!
    expectCall(llm.line_items, {
      modelId: last('extraction').modelId,
      prompt: extractionPrompt(last('extraction')),
    })
    expect('intent' in llm).toBe(false)
  })

  it('11. catalog vendor whose intent is a non-bill: extraction never runs, so no line_items key', async () => {
    const table = await booked(CATALOG, { intent: bill({ financialIntent: 'reminder' }) })
    expect(sent().filter((s) => s.kind === 'extraction')).toHaveLength(0)
    expect(llmOf(table)?.intent).toBeDefined()
    expect('line_items' in llmOf(table)!).toBe(false)
  })
})

describe('F4 AC3: parse failures are recorded and change nothing about the outcome', () => {
  const UNPARSEABLE = `this is not json ${MODEL_OUT_MARKER}`

  it('12. unparseable intent output: parseFailed true; outcome is the unchanged low-confidence review, no QBO call', async () => {
    const table = await booked(RULE, { intent: UNPARSEABLE })

    // outcome identical to today (asserted first: it holds before and after F4)
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(decisionItem(table)?.decidedBy).toMatchObject({
      stage: 'intent',
      action: 'review',
      reasonCode: 'low_intent_confidence', // the fallback is unknown/low: the confidence floor trips first
      guard: 'confidence_floor',
      outcome: 'needs_review',
    })
    expect(purchasePosts()).toBe(0)
    expect([...table.store.keys()].filter((k) => k.endsWith('|marker'))).toEqual([])
    // the new fact
    expectCall(llmOf(table)?.intent, {
      modelId: last('intent').modelId,
      prompt: last('intent').text,
      parseFailed: true,
    })
  })

  it.each([
    ['empty model text', ''],
    ['truncated JSON in a fence', '```json\n{"financialIntent": "bill", '],
    ['the JSON literal null (parser falls back)', 'null'],
  ])(
    '13. intent output that falls back to unparseable: %s -> parseFailed true, no booking',
    async (_n, out) => {
      const table = await booked(RULE, { intent: out })
      expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
      expect(purchasePosts()).toBe(0)
      expect(llmOf(table)?.intent?.parseFailed).toBe(true)
    },
  )

  it('14. well-formed output is NOT a parse failure: fenced JSON, and JSON with an unknown enum value', async () => {
    const fenced = await booked(RULE, { intent: `\`\`\`json\n${JSON.stringify(bill())}\n\`\`\`` })
    expect(fenced.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(llmOf(fenced)?.intent?.parseFailed).toBe(false)

    resetMocks()
    const bogus = await booked(RULE, {
      intent: { financialIntent: 'bogus', intentConfidence: 'high' },
    })
    expect(bogus.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(llmOf(bogus)?.intent?.parseFailed).toBe(false) // it parsed; decideBooking maps it to unknown
  })

  it.each([
    ['not json', UNPARSEABLE],
    ['the JSON literal null', 'null'],
    ['empty model text', ''],
  ])(
    '15. unparseable extraction output (%s): line_items.parseFailed true, intent clean, outcome is the unchanged math_error review',
    async (_n, out) => {
      const table = await booked(CATALOG, { extraction: out })

      expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
      expect(decisionItem(table)?.decidedBy).toMatchObject({
        stage: 'rules',
        action: 'review',
        reasonCode: 'rules_math_error',
      })
      expect(purchasePosts()).toBe(0)
      expect(llmOf(table)?.intent?.parseFailed).toBe(false)
      expectCall(llmOf(table)?.line_items, {
        modelId: last('extraction').modelId,
        prompt: extractionPrompt(last('extraction')),
        parseFailed: true,
      })
    },
  )

  it('16. parse-failure runs are otherwise identical to a clean run of the same shape (same stored state fields besides the llm flag)', async () => {
    const table16 = await booked(RULE, { intent: UNPARSEABLE })
    const badTable = table16
    const badState = JSON.stringify(badTable.get(DOC_PK, 'state'), (k, v) =>
      k === 'updatedAt' || k === 'createdAt' ? undefined : v,
    )
    resetMocks()
    // today's fallback result is exactly this model answer
    const same = await booked(RULE, {
      intent: {
        financialIntent: 'unknown',
        intentConfidence: 'low',
        intentRationale: 'unparseable_model_output',
      },
    })
    const sameState = JSON.stringify(same.get(DOC_PK, 'state'), (k, v) =>
      k === 'updatedAt' || k === 'createdAt' ? undefined : v,
    )
    expect(badState).toBe(sameState)
    expect(llmOf(same)?.intent?.parseFailed).toBe(false)
    expect(llmOf(table16)?.intent?.parseFailed).toBe(true)
  })
})

describe('F4 AC4: Bedrock throttling is unchanged and leaves no record', () => {
  const throttle = () =>
    Object.assign(new Error(`Rate exceeded ${ERR_MARKER}`), { name: 'ThrottlingException' })

  it('17. intent call throttled: the record fails with the identical error; nothing booked; no decision item (nothing is committed)', async () => {
    const table = setup({ rule: RULE })
    stubModel({ intent: throttle() })

    await expect(invoke()).rejects.toMatchObject({
      name: 'ThrottlingException',
      message: `Rate exceeded ${ERR_MARKER}`,
    })

    expect(purchasePosts()).toBe(0)
    expect(sent()).toHaveLength(1) // no retry added by our code
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DOC_PK, 'state')).toBeUndefined()
    expect(obsFailureLogs()).toHaveLength(0)
    expect(JSON.stringify([...table.store.values()])).not.toContain(ERR_MARKER)
  })

  it('18. extraction call throttled (intent succeeded): identical error; nothing booked; no decision item', async () => {
    const table = setup({ rule: CATALOG })
    stubModel({ extraction: throttle() })

    await expect(invoke()).rejects.toMatchObject({
      name: 'ThrottlingException',
      message: `Rate exceeded ${ERR_MARKER}`,
    })

    expect(purchasePosts()).toBe(0)
    expect(sent().map((s) => s.kind)).toEqual(['intent', 'extraction'])
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DOC_PK, 'state')).toBeUndefined()
  })

  it('19. after a throttled delivery, the redelivery records a clean llm trace with no errorName', async () => {
    const table = setup({ rule: RULE })
    stubModel({ intent: throttle() })
    await expect(invoke()).rejects.toMatchObject({ name: 'ThrottlingException' })

    stubModel()
    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expectCall(llmOf(table)?.intent, {
      modelId: last('intent').modelId,
      prompt: last('intent').text,
    })
    expect(JSON.stringify(decisionItem(table))).not.toContain(ERR_MARKER)
  })
})

describe('F4 AC5: a failing trace, record callback or decision write never changes the booking', () => {
  const okFingerprint = async (rule: Item) => {
    const t = await booked(rule)
    const fp = runFingerprint(t)
    expect(fp.posts).toBe(1)
    expect(fp.markers.length).toBeGreaterThan(0)
    expect(t.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(obsFailureLogs()).toHaveLength(0)
    return { fp, t }
  }

  it('20. the decision write rejects: booking (POST, CHARGE# marker, DOC# state, events) identical; one WARN with errorName only', async () => {
    const { fp: a, t: okTable } = await okFingerprint(CATALOG)

    resetMocks()
    const failTable = setup({ rule: CATALOG })
    stubModel()
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(
      Object.assign(new Error(`write boom ${ERR_MARKER}`), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )

    await expect(invoke()).resolves.toBeUndefined()

    expect(failTable.get(DOC_PK, 'decision')).toBeUndefined()
    expect(runFingerprint(failTable)).toEqual(a)
    expect(obsFailureLogs()).toEqual([
      ['Observability write failed', { errorName: 'ProvisionedThroughputExceededException' }],
    ])
    expect(llmOf(okTable)).toBeDefined() // the success run really records llm
  })

  // Rejecting promises handed to the wrapper, each with a spy on `then` (Promise.resolve(p).catch(...)
  // calls p.then(undefined, fn) on the same object), so a missing rejection handler is detectable.
  const rejecting: Array<{ then: jest.SpyInstance }> = []
  const rejectingRecord = (): Promise<never> => {
    const p = Promise.reject(new RangeError(`record boom ${ERR_MARKER}`))
    rejecting.push({ then: jest.spyOn(p, 'then') })
    return p
  }
  it.each([
    [
      'throws synchronously',
      () => {
        throw new RangeError(`record boom ${ERR_MARKER}`)
      },
    ],
    ['rejects asynchronously', rejectingRecord],
  ])(
    '21. the llm record callback %s on BOTH calls: booking identical, no rejection, error text never stored',
    async (_n, boom) => {
      const { fp: a, t: okTable } = await okFingerprint(CATALOG)

      rejecting.length = 0
      resetMocks()
      const failTable = setup({ rule: CATALOG })
      stubModel()
      const mod = require('../../lambdas/shared/aws/timedModelCall') as {
        timedModelCall: (opts: { record: unknown } & Record<string, unknown>) => Promise<unknown>
      }
      const real = mod.timedModelCall
      const spy = jest
        .spyOn(mod, 'timedModelCall')
        .mockImplementation((opts) => real({ ...opts, record: boom }))
      const unhandled = jest.fn()
      process.on('unhandledRejection', unhandled)

      try {
        await expect(invoke()).resolves.toBeUndefined()
        await new Promise((r) => setTimeout(r, 20))
      } finally {
        process.off('unhandledRejection', unhandled)
      }

      expect(spy).toHaveBeenCalledTimes(2) // both Bedrock calls go through the wrapper
      expect(unhandled).not.toHaveBeenCalled()
      if (_n === 'rejects asynchronously') {
        // deterministic: a rejection handler WAS attached to every rejecting promise
        expect(rejecting).toHaveLength(2)
        for (const r of rejecting)
          expect(r.then.mock.calls.some((c) => typeof c[1] === 'function')).toBe(true)
      }
      expect(runFingerprint(failTable)).toEqual(a)
      expect(failTable.get(DOC_PK, 'state')?.status).toBe('submitted')
      expect(JSON.stringify([...failTable.store.values()])).not.toContain(ERR_MARKER)
      for (const l of obsFailureLogs())
        expect(l).toEqual(['Observability write failed', { errorName: expect.any(String) }])
      expect(obsFailureLogs().length).toBeLessThanOrEqual(1)
      expect(llmOf(okTable)).toBeDefined() // the success run really records llm
    },
  )

  it('22. hashing fails (createHash throws): booking identical, no rejection', async () => {
    const { fp: a, t: okTable } = await okFingerprint(CATALOG)

    resetMocks()
    const failTable = setup({ rule: CATALOG })
    stubModel()
    const spy = jest
      .spyOn(require('node:crypto') as typeof import('node:crypto'), 'createHash')
      .mockImplementation(() => {
        throw new RangeError('hash boom')
      })

    await expect(invoke()).resolves.toBeUndefined()

    expect(spy).toHaveBeenCalled()
    expect(runFingerprint(failTable)).toEqual(a)
    expect(failTable.get(DOC_PK, 'state')?.status).toBe('submitted')
    for (const l of obsFailureLogs())
      expect(l).toEqual(['Observability write failed', { errorName: 'RangeError' }])
    expect(llmOf(okTable)).toBeDefined() // the success run really records llm
  })

  it('23. regression: exactly one intent call and one extraction call per run, same model id (no retry or extra call added)', async () => {
    await booked(CATALOG)
    const first = sent()
    expect(first.map((s) => s.kind)).toEqual(['intent', 'extraction'])
    expect(first.map((s) => s.modelId)).toEqual([first[0].modelId, first[0].modelId])
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(2)
  })
})

describe('F4 AC6: no document text, model output or error message in the stored llm object', () => {
  const ALLOWED = ['modelId', 'promptHash', 'latencyMs', 'parseFailed', 'errorName']

  it('24. markers in the document, the profile, the custom prompt and unparseable model output never reach llm; only whitelisted keys', async () => {
    const text = `${BILL_TEXT} ${DOC_MARKER}`
    const table = setup({
      rule: { ...CATALOG_CUSTOM, documentProfile: PROFILE },
      text,
    })
    stubModel({ intent: bill(), extraction: `not json ${MODEL_OUT_MARKER} ${DOC_MARKER}` })
    await invoke()

    const llm = llmOf(table)!
    expect(llm.line_items?.parseFailed).toBe(true)
    const json = JSON.stringify(llm)
    for (const m of [
      DOC_MARKER,
      MODEL_OUT_MARKER,
      'SYNTHETIC-PROFILE-4M2',
      'SYNTHETIC-EXTRACT-PROMPT-4C1',
      'SYNTHETIC-TEXT-7Q3',
      'Amount Due',
    ]) {
      expect(json).not.toContain(m)
    }
    expect(Object.keys(llm).sort()).toEqual(['intent', 'line_items'])
    for (const call of [llm.intent, llm.line_items]) {
      expect(Object.keys(call as object).every((k) => ALLOWED.includes(k))).toBe(true)
      expect((call as Call).promptHash).toMatch(/^[0-9a-f]{16}$/)
    }
  })

  it('25. unparseable INTENT output text is not stored in llm either (the rationale fallback is not copied)', async () => {
    const table = await booked(RULE, { intent: `garbage ${MODEL_OUT_MARKER}` })
    expect(llmOf(table)?.intent?.parseFailed).toBe(true)
    expect(JSON.stringify(llmOf(table))).not.toContain(MODEL_OUT_MARKER)
    expect(JSON.stringify(llmOf(table))).not.toContain('unparseable_model_output')
  })
})

describe('F4 AC7: size bound', () => {
  it('26. worst case (100k profile, 100k custom prompt, 100k document, worst-case intent): record and update < 8 KB, llm < 1 KB', async () => {
    const table = setup({
      rule: {
        ...CATALOG,
        documentProfile: 'P'.repeat(100_000),
        config: { extractionPrompt: 'E'.repeat(100_000) },
      },
      text: `${'D'.repeat(100_000)}`,
    })
    stubModel({
      intent: bill({
        intentRationale: 'R'.repeat(5000),
        invoiceNumber: 'I'.repeat(200),
        // Only repeats of the own number: distinct references would short-circuit in decideBooking
        // (multiple_invoice_references) before extractLineItems runs, so line_items would never be recorded.
        referencedInvoiceNumbers: Array.from({ length: 200 }, () => 'I'.repeat(200)),
      }),
    })
    await invoke()

    const item = decisionItem(table)!
    expect(llmOf(table)?.intent).toBeDefined()
    expect(llmOf(table)?.line_items).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(llmOf(table)))).toBeLessThan(1024)
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
    expect(Buffer.byteLength(JSON.stringify(decisionUpdates()[0]))).toBeLessThan(8 * 1024)
  })
})

describe('F4 AC8: redelivery replaces llm as a whole (spec D3)', () => {
  it('27. run 1 had intent parse failure + no profile; run 2 is clean with a profile: no field of run 1 survives', async () => {
    const table = setup({ rule: RULE })
    stubModel({ intent: `garbage ${MODEL_OUT_MARKER}` })
    await invoke()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(llmOf(table)?.intent?.parseFailed).toBe(true)
    const run1Prompt = last('intent').text

    table.store.set('RULE#franz-bakery|v0', { ...RULE, documentProfile: PROFILE })
    stubModel()
    await invoke()

    expect(decisionUpdates()).toHaveLength(2)
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expectCall(llmOf(table)?.intent, {
      modelId: last('intent').modelId,
      prompt: last('intent').text,
    })
    expect(llmOf(table)?.intent?.promptHash).not.toBe(sha16(run1Prompt))
    expect(llmOf(table)?.intent?.parseFailed).toBe(false)
  })

  it('28. run 1 recorded intent + line_items (extraction unparseable); run 2 is an amount_range vendor with no extraction: llm = {intent} only, line_items gone', async () => {
    const table = setup({ rule: CATALOG })
    stubModel({ extraction: 'not json' })
    await invoke()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(llmOf(table)?.line_items?.parseFailed).toBe(true)

    table.store.set('RULE#franz-bakery|v0', { ...RULE })
    stubModel()
    await invoke()

    expect(Object.keys(llmOf(table)!)).toEqual(['intent'])
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
  })

  it('29. redelivery after a booked run makes no model call and leaves the stored llm untouched', async () => {
    const table = await booked(CATALOG)
    const before = JSON.stringify(decisionItem(table))
    const calls = sent().length

    await invoke()

    expect(sent()).toHaveLength(calls)
    expect(decisionUpdates()).toHaveLength(1)
    expect(JSON.stringify(decisionItem(table))).toBe(before)
  })

  it('30. an older decision item without llm (and with a human action) gains llm and keeps its other fields', async () => {
    const humanActions = [{ action: 'skip', at: '2026-01-01T00:00:00.000Z' }]
    const table = setup({
      rule: RULE,
      seed: [{ pk: DOC_PK, sk: 'decision', documentId: DOC_ID, tenantId: 'bdk', humanActions }],
    })
    stubModel()
    await invoke()

    const item = decisionItem(table) as Item
    expect(item.humanActions).toEqual(humanActions)
    expect(llmOf(table)?.intent).toBeDefined()
  })
})
