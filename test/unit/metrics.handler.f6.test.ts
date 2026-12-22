/**
 * F6 (bdk-expense-processor#21, REQ-OBS-6), event handler. Contract: spec section 7a (D8-D12, D14).
 *
 * Real path through test/helpers/handlerHarness.ts (Parsely detail -> vendor rule -> REAL classifyIntent
 * with Bedrock stubbed at the client -> REAL decideBooking -> bookExpense; QBO = throwing fetch stub).
 * EMF lines are read from the real Powertools output (test/helpers/emf.ts); Powertools is NOT mocked
 * for the main assertions. Failure injection spies on Metrics.prototype (the emitter boundary of D9).
 * Synthetic data only. Every scenario first asserts the stored decision (passes before the change), then
 * the metric (fails before the change), so a red run shows the right reason.
 *
 * Emission points (D8): decision metrics from the event-handler `finally` (same DecisionRecord as
 * toDecisionRecord, emitted even when the DynamoDB write fails); ModelLatency / ParseFailure /
 * ModelThrottled from the LLM trace sink at call completion (also for runs that never commit).
 * Pinned: one 'Metrics emission failed' WARN per failing emitMetrics call (a run has at most two:
 * LLM sink + finally), never an 'Observability write failed' log, never a changed outcome.
 */
import { captureEmf, setKey, type EmfCapture } from '../helpers/emf'
import { Metrics } from '@aws-lambda-powertools/metrics'
import * as bookExpenseModule from '../../lambdas/shared/booking/bookExpense'
import * as pointsModule from '../../lambdas/shared/metrics/points'
import {
  DETAIL,
  DOC_ID,
  DOC_PK,
  RULE,
  VENDOR_ID,
  REASONS,
  bedrockMock,
  ddbMock,
  fetchCalls,
  UpdateCommand,
  InvokeModelCommand,
  installHarnessHooks,
  resetMocks,
  setup,
  stateItem,
  chargeMarker,
  invoke,
  modelSays,
  bill,
  decisionItem,
  purchasePosts,
  runFingerprint,
  obsFailureLogs,
  type Item,
} from '../helpers/handlerHarness'
import { logger } from '../../lambdas/shared/utils/logger'

installHarnessHooks()

let emf: EmfCapture
let warnSpy: jest.SpyInstance
beforeEach(() => {
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'Beta-BDK-ExpenseProcessor-EventHandler'
  emf = captureEmf()
  warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  emf.stop()
  delete process.env.AWS_LAMBDA_FUNCTION_NAME
})

const ISO = /\d{4}-\d\d-\d\dT[\d:.]+Z/g
const ROLLUP = 'Service,Environment'
const INV_KEY = `CHARGE#${VENDOR_ID}#INV#INV-1001`
const emissionWarns = () => warnSpy.mock.calls.filter((c) => c[0] === 'Metrics emission failed')

/** Total of one metric in one dimension set (by keys), optionally restricted by dimension values. */
const total = (name: string, set: string, where: Record<string, string> = {}): number =>
  emf
    .metrics(name)
    .filter((m) => setKey(m) === set)
    .filter((m) => Object.entries(where).every(([k, v]) => m.dims[k] === v))
    .reduce((a, m) => a + m.value, 0)

const qboRejectsPurchases = () => {
  const base = global.fetch as jest.Mock
  global.fetch = jest.fn(async (input: unknown, init?: { method?: string }) => {
    if (String(input).includes('/purchases') && init?.method === 'POST') {
      fetchCalls.push({
        url: String(input),
        method: 'POST',
        ddbCallsBefore: ddbMock.calls().length,
      })
      return {
        ok: false,
        status: 500,
        json: async () => ({}),
        text: async () => JSON.stringify({ error: { message: 'SYNTHETIC qbo down' } }),
      }
    }
    return base(input, init)
  }) as unknown as typeof fetch
}

const sentModelId = (): string =>
  (bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input as { modelId: string }).modelId

// ── a Bedrock stub that answers both LLM calls (for catalog_reconcile rules) ──
const CATALOG: Item = { ...RULE, ruleType: 'catalog_reconcile', config: {} }
const encode = (say: string | Record<string, unknown>) =>
  new TextEncoder().encode(
    JSON.stringify({
      output: {
        message: { content: [{ text: typeof say === 'string' ? say : JSON.stringify(say) }] },
      },
    }),
  )
const stubBoth = (extraction: string | Record<string, unknown>) =>
  bedrockMock.on(InvokeModelCommand).callsFake(async (input: { body: string }) => {
    const say = JSON.parse(input.body).system ? bill() : extraction
    return { body: encode(say) } as never
  })

describe('F6 handler: decision metrics (D11, D12)', () => {
  it('1. booked run: BookingDecision in four sets, LedgerWriteAttempted=1, ModelLatency for intent; nothing else', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(decisionItem(table)?.decidedBy).toMatchObject({ action: 'auto', reasonCode: 'bill' })

    const bd = emf.metrics('BookingDecision')
    expect(bd.map(setKey).sort()).toEqual(
      [ROLLUP, `${ROLLUP},Action`, `${ROLLUP},Action,ReasonCode`, `${ROLLUP},Vendor,Action`].sort(),
    )
    expect(total('BookingDecision', ROLLUP)).toBe(1)
    expect(total('BookingDecision', `${ROLLUP},Action`, { Action: 'auto' })).toBe(1)
    expect(
      total('BookingDecision', `${ROLLUP},Action,ReasonCode`, {
        Action: 'auto',
        ReasonCode: 'bill',
      }),
    ).toBe(1)
    expect(
      total('BookingDecision', `${ROLLUP},Vendor,Action`, {
        Vendor: 'franz-bakery',
        Action: 'auto',
      }),
    ).toBe(1)
    for (const m of bd) {
      expect(m.unit).toBe('Count')
      expect(m.line.namespace).toBe('ExpenseProcessor')
      expect(m.dims.Service).toBe('event-handler')
      expect(m.dims.Environment).toBe('beta')
    }

    expect(total('LedgerWriteAttempted', ROLLUP)).toBe(1)
    expect(emf.metrics('LedgerWriteFailed')).toHaveLength(0)

    const lat = emf.metrics('ModelLatency')
    expect(lat).toHaveLength(1)
    expect(setKey(lat[0])).toBe(`${ROLLUP},LlmCall,ModelId`)
    expect(lat[0].dims).toMatchObject({ LlmCall: 'intent', ModelId: sentModelId() })
    expect(lat[0].unit).toBe('Milliseconds')
    expect(Number.isFinite(lat[0].value) && lat[0].value >= 0).toBe(true)

    const emitted = new Set(emf.metrics().map((m) => m.name))
    expect([...emitted].sort()).toEqual(['BookingDecision', 'LedgerWriteAttempted', 'ModelLatency'])
    for (const l of emf.lines()) expect(l.dimensionSets.flat()).not.toContain('service')
  })

  it('2. review run (low confidence): BookingDecision Action=review ReasonCode=low_intent_confidence and GuardFired{confidence_floor}; no ledger metric', async () => {
    const table = setup()
    modelSays(bill({ intentConfidence: 'low' }))

    await invoke()

    expect(decisionItem(table)?.decidedBy).toMatchObject({
      action: 'review',
      reasonCode: 'low_intent_confidence',
      guard: 'confidence_floor',
    })
    expect(purchasePosts()).toBe(0)

    expect(total('BookingDecision', `${ROLLUP},Action`, { Action: 'review' })).toBe(1)
    expect(
      total('BookingDecision', `${ROLLUP},Action,ReasonCode`, {
        Action: 'review',
        ReasonCode: 'low_intent_confidence',
      }),
    ).toBe(1)
    expect(total('GuardFired', `${ROLLUP},Guard`, { Guard: 'confidence_floor' })).toBe(1)
    expect(emf.metrics('LedgerWriteAttempted')).toHaveLength(0)
    expect(emf.metrics('DuplicateSkipped')).toHaveLength(0)
  })

  it('3. duplicate skip: DuplicateSkipped=1, GuardFired{dedup}, BookingDecision Action=skip ReasonCode=duplicate_charge; no ledger metric', async () => {
    const table = setup({ seed: [chargeMarker(INV_KEY)] })
    modelSays(bill())

    await invoke()

    expect(decisionItem(table)?.decidedBy).toMatchObject({
      action: 'skip',
      reasonCode: 'duplicate_charge',
    })
    expect(purchasePosts()).toBe(0)

    expect(total('DuplicateSkipped', ROLLUP)).toBe(1)
    expect(total('GuardFired', `${ROLLUP},Guard`, { Guard: 'dedup' })).toBe(1)
    expect(
      total('BookingDecision', `${ROLLUP},Action,ReasonCode`, {
        Action: 'skip',
        ReasonCode: 'duplicate_charge',
      }),
    ).toBe(1)
    expect(emf.metrics('LedgerWriteAttempted')).toHaveLength(0)
  })

  it('4. QBO answers 500: LedgerWriteFailed=1 and LedgerWriteAttempted=1 in the same rollup set; BookingDecision still Action=auto', async () => {
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()

    await expect(invoke()).resolves.toBeUndefined()

    expect(table.get(DOC_PK, 'state')?.status).toBe('failed')
    expect(decisionItem(table)?.['ledger' as never]).toMatchObject({ result: 'failed' })

    expect(total('LedgerWriteFailed', ROLLUP)).toBe(1)
    expect(total('LedgerWriteAttempted', ROLLUP)).toBe(1)
    expect(total('BookingDecision', `${ROLLUP},Action`, { Action: 'auto' })).toBe(1)
  })

  it('5. no vendor rule: Vendor "Other", ReasonCode vendor_not_found, no ModelLatency (no LLM call)', async () => {
    const table = setup({ rule: null })
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'totally-unknown-vendor' })

    expect(decisionItem(table)?.decidedBy).toMatchObject({ reasonCode: 'vendor_not_found' })
    expect(
      total('BookingDecision', `${ROLLUP},Vendor,Action`, { Vendor: 'Other', Action: 'review' }),
    ).toBe(1)
    expect(
      total('BookingDecision', `${ROLLUP},Action,ReasonCode`, { ReasonCode: 'vendor_not_found' }),
    ).toBe(1)
    expect(emf.metrics('ModelLatency')).toHaveLength(0)
  })

  it('6. free-text vendor name finds the rule by slug: Vendor is the slug, never the free text (regression: slug vs free-text lookup)', async () => {
    const table = setup()
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'Franz  Bakery' })

    expect(decisionItem(table)?.['vendorKey' as never]).toBe('franz-bakery')
    const vendors = emf
      .metrics('BookingDecision')
      .map((m) => m.dims.Vendor)
      .filter(Boolean)
    expect(vendors).toEqual(['franz-bakery'])
    expect(emf.text()).not.toContain('Franz')
  })

  it('7. hold (autoSubmit off): Action=hold ReasonCode=auto_submit_off; no ledger metric', async () => {
    const table = setup({ rule: { ...RULE, autoSubmit: false } })
    modelSays(bill())

    await invoke()

    expect(decisionItem(table)?.decidedBy).toMatchObject({
      action: 'hold',
      reasonCode: 'auto_submit_off',
    })
    expect(
      total('BookingDecision', `${ROLLUP},Action,ReasonCode`, {
        Action: 'hold',
        ReasonCode: 'auto_submit_off',
      }),
    ).toBe(1)
    expect(emf.metrics('LedgerWriteAttempted')).toHaveLength(0)
  })

  it('8. rule with noInvoiceNumber where the model still returned a number: NoInvoiceNumberOverride=1', async () => {
    const table = setup({ rule: { ...RULE, noInvoiceNumber: true } })
    modelSays(bill())

    await invoke()

    expect(decisionItem(table)?.['overrides' as never]).toMatchObject({
      invoiceNumberChanged: true,
    })
    expect(total('NoInvoiceNumberOverride', ROLLUP)).toBe(1)
  })

  it('9. without the override flag no NoInvoiceNumberOverride', async () => {
    setup()
    modelSays(bill())

    await invoke()

    expect(emf.metrics('NoInvoiceNumberOverride')).toHaveLength(0)
  })
})

describe('F6 handler: LLM metrics (D8)', () => {
  it('10. unparseable model output: ParseFailure{LlmCall=intent}=1 (and ModelLatency)', async () => {
    const table = setup()
    modelSays('SYNTHETIC this is not json')

    await invoke()

    expect(
      (decisionItem(table) as { llm?: { intent?: { parseFailed: boolean } } }).llm?.intent
        ?.parseFailed,
    ).toBe(true)
    expect(total('ParseFailure', `${ROLLUP},LlmCall`, { LlmCall: 'intent' })).toBe(1)
    expect(emf.metrics('ModelLatency')).toHaveLength(1)
  })

  it('11. catalog rule, both calls: ModelLatency for intent AND line_items; a clean extraction has no ParseFailure', async () => {
    setup({ rule: CATALOG })
    stubBoth({ grandTotal: 100, tax: 0, deliveryFee: 0, nonFoodItems: [] })

    await invoke()

    const calls = emf
      .metrics('ModelLatency')
      .map((m) => m.dims.LlmCall)
      .sort()
    expect(calls).toEqual(['intent', 'line_items'])
    expect(emf.metrics('ParseFailure')).toHaveLength(0)
  })

  it('12. catalog rule, unparseable extraction: ParseFailure{LlmCall=line_items}=1, none for intent', async () => {
    const table = setup({ rule: CATALOG })
    stubBoth('SYNTHETIC not json at all')

    await invoke()

    expect(
      (decisionItem(table) as { llm?: { line_items?: { parseFailed: boolean } } }).llm?.line_items
        ?.parseFailed,
    ).toBe(true)
    expect(total('ParseFailure', `${ROLLUP},LlmCall`, { LlmCall: 'line_items' })).toBe(1)
    expect(total('ParseFailure', `${ROLLUP},LlmCall`, { LlmCall: 'intent' })).toBe(0)
  })

  it('13. Bedrock throttles the intent call: ModelThrottled{ModelId}=1 is emitted although nothing commits, and the SQS error is the identical error', async () => {
    const table = setup()
    const err = Object.assign(new Error('Rate exceeded SYNTHETIC-ERR-MSG'), {
      name: 'ThrottlingException',
    })
    bedrockMock.on(InvokeModelCommand).rejects(err)

    await expect(invoke()).rejects.toMatchObject({
      name: 'ThrottlingException',
      message: 'Rate exceeded SYNTHETIC-ERR-MSG',
    })

    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(purchasePosts()).toBe(0)
    expect(total('ModelThrottled', `${ROLLUP},ModelId`, { ModelId: sentModelId() })).toBe(1)
    expect(total('ModelThrottled', ROLLUP)).toBe(1) // the set the Prod alarm reads
    expect(emf.metrics('ModelLatency')).toHaveLength(1) // the failed call still has a latency
    expect(emf.metrics('BookingDecision')).toHaveLength(0) // no decision was committed
    expect(emf.text()).not.toContain('SYNTHETIC-ERR-MSG')
  })

  it('14. a non-throttle Bedrock error emits ModelLatency but no ModelThrottled and no ParseFailure', async () => {
    setup()
    bedrockMock
      .on(InvokeModelCommand)
      .rejects(Object.assign(new Error('SYNTHETIC denied'), { name: 'AccessDeniedException' }))

    await expect(invoke()).rejects.toMatchObject({ name: 'AccessDeniedException' })

    expect(emf.metrics('ModelLatency')).toHaveLength(1)
    expect(emf.metrics('ModelThrottled')).toHaveLength(0)
    expect(emf.metrics('ParseFailure')).toHaveLength(0)
  })

  it('15. throttled twice (SQS redelivery): ModelThrottled counts each delivery (2), nothing double-counted within one', async () => {
    setup()
    bedrockMock
      .on(InvokeModelCommand)
      .rejects(Object.assign(new Error('x'), { name: 'ThrottlingException' }))

    await expect(invoke()).rejects.toBeDefined()
    await expect(invoke()).rejects.toBeDefined()

    expect(total('ModelThrottled', `${ROLLUP},ModelId`)).toBe(2)
    expect(total('ModelThrottled', ROLLUP)).toBe(2)
  })
})

describe('F6 handler: isolation (a metric never alters a booking)', () => {
  it('16. the decision write rejects: decision metrics are STILL emitted, ObservabilityWriteFailed=1, fingerprint identical to the clean run', async () => {
    const okTable = setup()
    modelSays(bill())
    await invoke()
    const expected = runFingerprint(okTable)
    expect(emf.metrics('ObservabilityWriteFailed')).toHaveLength(0)

    resetMocks()
    emf.clear()
    const table = setup()
    modelSays(bill())
    ddbMock
      .on(UpdateCommand, { Key: { sk: 'decision' } })
      .rejects(Object.assign(new Error('SYNTHETIC boom'), { name: 'ThrottlingException' }))

    await expect(invoke()).resolves.toBeUndefined()

    expect(runFingerprint(table)).toEqual(expected)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(obsFailureLogs()).toHaveLength(1)

    expect(total('BookingDecision', ROLLUP)).toBe(1)
    expect(total('LedgerWriteAttempted', ROLLUP)).toBe(1)
    expect(total('ObservabilityWriteFailed', ROLLUP)).toBe(1)
    expect(emf.metrics('ObservabilityWriteFailed')[0].dims).toMatchObject({
      Service: 'event-handler',
      Environment: 'beta',
    })
    expect(emf.metrics('ObservabilityWriteFailed')[0].unit).toBe('Count')
  })

  it('17. a clean run emits no ObservabilityWriteFailed', async () => {
    setup()
    modelSays(bill())

    await invoke()

    expect(emf.metrics('ObservabilityWriteFailed')).toHaveLength(0)
  })

  it.each([
    ['publishStoredMetrics', 'publishStoredMetrics'],
    ['setDefaultDimensions', 'setDefaultDimensions'],
    ['addMetric', 'addMetric'],
  ] as const)(
    '18. Metrics.%s throws on every call: run fingerprint, stored decision and outcome identical to a clean run; bounded warns; no Observability log',
    async (_n, method) => {
      const okTable = setup()
      modelSays(bill())
      await invoke()
      const expected = runFingerprint(okTable)
      const okDecision = JSON.stringify(decisionItem(okTable)).replace(
        /\d{4}-\d\d-\d\dT[\d:.]+Z/g,
        '<ts>',
      )

      resetMocks()
      emf.clear()
      warnSpy.mockClear()
      const table = setup()
      modelSays(bill())
      jest.spyOn(Metrics.prototype, method as never).mockImplementation((() => {
        throw Object.assign(new Error('SYNTHETIC-SECRET'), { name: 'SyntheticMetricsError' })
      }) as never)

      await expect(invoke()).resolves.toBeUndefined()

      expect(runFingerprint(table)).toEqual(expected)
      expect(JSON.stringify(decisionItem(table)).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<ts>')).toBe(
        okDecision,
      )
      expect(emf.lines()).toHaveLength(0)
      const warns = emissionWarns()
      expect(warns.length).toBeGreaterThanOrEqual(1)
      expect(warns.length).toBeLessThanOrEqual(2) // LLM sink + finally, one WARN per failed emission
      for (const w of warns) expect(w[1]).toEqual({ errorName: 'SyntheticMetricsError' })
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('SYNTHETIC-SECRET')
      expect(obsFailureLogs()).toHaveLength(0)
    },
  )

  it('19. emission failing on a FAILED booking and on a throttled intent call changes neither the booking nor the SQS error', async () => {
    // failed booking
    const okTable = setup()
    modelSays(bill())
    qboRejectsPurchases()
    await invoke()
    const expected = runFingerprint(okTable)

    resetMocks()
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw new Error('SYNTHETIC')
    })
    await expect(invoke()).resolves.toBeUndefined()
    expect(runFingerprint(table)).toEqual(expected)

    // throttled
    resetMocks()
    setup()
    const err = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
    bedrockMock.on(InvokeModelCommand).rejects(err)
    await expect(invoke()).rejects.toBe(err)
  })

  it('20. a metric emitter that blocks synchronously on a throwing sink cannot fail the run (stdout throws)', async () => {
    const table = setup()
    modelSays(bill())
    emf.stop()
    jest.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('SYNTHETIC sink down')
    })
    jest.spyOn(process.stdout, 'write').mockImplementation((() => {
      throw new Error('SYNTHETIC sink down')
    }) as never)

    await expect(invoke()).resolves.toBeUndefined()

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(purchasePosts()).toBe(1)
  })
})

describe('F6 handler: paths that must emit nothing', () => {
  it('21. redelivery of an already-submitted record emits nothing (no second count)', async () => {
    setup()
    modelSays(bill())
    await invoke()
    expect(total('BookingDecision', ROLLUP)).toBe(1)
    emf.clear()

    await invoke()

    expect(emf.lines()).toHaveLength(0)
    expect(purchasePosts()).toBe(1)
  })

  it('22. human-hold skip path emits nothing', async () => {
    setup({ seed: [stateItem({ bookingOwner: 'human' })] })
    modelSays(bill())

    await invoke()

    expect(emf.lines()).toHaveLength(0)
    expect(purchasePosts()).toBe(0)
  })

  it('23. state already terminal (submitted) with a prior decision: nothing emitted, no new decision', async () => {
    setup({ seed: [stateItem({ status: 'submitted' })] })
    modelSays(bill())

    await invoke()

    expect(emf.lines()).toHaveLength(0)
  })
})

describe('F6 handler: no document text, ids or amounts in any metric (REQ-OBS-6)', () => {
  const PROFILE = 'SYNTHETIC-PROFILE-4M2 Bills say Amount Due'
  const NEEDLES = [
    'SYNTHETIC',
    'INV-1001',
    '475.65',
    'Franz Bakery',
    'Franz',
    DOC_ID,
    String(DETAIL.tenantId),
    'Invoice',
    'Open Balance',
  ]
  interface S {
    name: string
    run: () => Promise<unknown>
  }
  const scenarios: S[] = [
    {
      name: 'booked with a documentProfile',
      run: async () => {
        setup({ rule: { ...RULE, documentProfile: PROFILE } })
        modelSays(bill({ intentRationale: 'SYNTHETIC rationale INV-1001' }))
        await invoke()
      },
    },
    {
      name: 'review with hostile rationale',
      run: async () => {
        setup()
        modelSays(
          bill({ intentConfidence: 'low', intentRationale: 'SYNTHETIC $475.65 Franz Bakery' }),
        )
        await invoke()
      },
    },
    {
      name: 'duplicate skip',
      run: async () => {
        setup({ seed: [chargeMarker(INV_KEY)] })
        modelSays(bill())
        await invoke()
      },
    },
    {
      name: 'failed booking',
      run: async () => {
        setup()
        modelSays(bill())
        qboRejectsPurchases()
        await invoke()
      },
    },
    {
      name: 'unparseable model output',
      run: async () => {
        setup()
        modelSays('SYNTHETIC INV-1001 not json')
        await invoke()
      },
    },
    {
      name: 'throttled with a hostile message',
      run: async () => {
        setup()
        bedrockMock
          .on(InvokeModelCommand)
          .rejects(Object.assign(new Error('SYNTHETIC INV-1001'), { name: 'ThrottlingException' }))
        await invoke().catch(() => undefined)
      },
    },
    {
      name: 'vendor not found',
      run: async () => {
        setup({ rule: null })
        modelSays(bill())
        await invoke({ ...DETAIL, vendorName: 'SYNTHETIC unknown vendor Franz' })
      },
    },
    {
      name: 'decision write rejected',
      run: async () => {
        setup()
        modelSays(bill())
        ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('SYNTHETIC boom'))
        await invoke()
      },
    },
  ]

  it.each(scenarios)(
    '24. $name: EMF lines carry only the contract namespace, dims and numbers',
    async (s) => {
      await s.run()

      expect(emf.lines().length).toBeGreaterThan(0)
      const text = emf.text()
      for (const needle of NEEDLES) expect(text).not.toContain(needle)
      for (const l of emf.lines()) {
        expect(l.namespace).toBe('ExpenseProcessor')
        expect(l.dims.Service).toBe('event-handler')
        expect(l.dims.Environment).toBe('beta')
        expect(l.dimensionSets).toHaveLength(1)
        expect(l.dimensionSets[0].slice(0, 2)).toEqual(['Service', 'Environment'])
        expect(l.dimensionSets.flat()).not.toContain('service')
        const allowed = new Set([
          'Service',
          'Environment',
          'Action',
          'ReasonCode',
          'Guard',
          'LlmCall',
          'ModelId',
          'Vendor',
        ])
        for (const d of l.dimensionSets[0]) expect(allowed.has(d)).toBe(true)
        for (const v of Object.values(l.values)) {
          for (const n of Array.isArray(v) ? v : [v])
            expect(Number.isFinite(n) && n >= 0).toBe(true)
        }
        for (const [k, v] of Object.entries(l.dims)) {
          expect(v).not.toBe('')
          if (k === 'ReasonCode') expect(REASONS).toContain(v)
          if (k === 'Action') expect(['auto', 'review', 'skip', 'hold']).toContain(v)
          if (k === 'Guard')
            expect(['confidence_floor', 'multi_invoice', 'non_positive_amount', 'dedup']).toContain(
              v,
            )
          if (k === 'LlmCall') expect(['intent', 'line_items']).toContain(v)
          if (k === 'Vendor') expect(['franz-bakery', 'Other']).toContain(v)
        }
      }
    },
  )
})

describe('F6 handler: a run that throws after the commit emits no decision metrics (redelivery counts)', () => {
  const DECISION_METRICS = [
    'BookingDecision',
    'GuardFired',
    'LedgerWriteAttempted',
    'LedgerWriteFailed',
    'DuplicateSkipped',
    'NoInvoiceNumberOverride',
  ]
  const throwers: [string, () => jest.SpyInstance, string][] = [
    [
      'reportOutcome throws (duplicate without existingPurchaseId)',
      () =>
        jest
          .spyOn(bookExpenseModule, 'bookExpense')
          .mockResolvedValue({ kind: 'duplicate' } as never),
      'Charge reserved by another in-flight booking',
    ],
    [
      'bookExpense rejects',
      () =>
        jest
          .spyOn(bookExpenseModule, 'bookExpense')
          .mockRejectedValue(new Error('SYNTHETIC-BOOK-BOOM')),
      'SYNTHETIC-BOOK-BOOM',
    ],
  ]

  it.each(throwers)(
    '25. %s: the throwing delivery emits no decision metric; the stored decision is as in F5; the redelivery counts exactly once',
    async (_n, arm, message) => {
      const table = setup()
      modelSays(bill())
      const spy = arm()

      await expect(invoke()).rejects.toThrow(message)

      // decision RECORD: unchanged vs F5 (written, committed, no ledger)
      const first = decisionItem(table)
      expect(first?.decidedBy).toMatchObject({ action: 'auto', reasonCode: 'bill' })
      expect(Object.keys(first ?? {})).not.toContain('ledger')
      // metrics: none of the decision family
      for (const name of DECISION_METRICS) expect(emf.metrics(name)).toHaveLength(0)
      // LLM metrics are still emitted at call time
      expect(emf.metrics('ModelLatency')).toHaveLength(1)

      // redelivery with the mock restored
      spy.mockRestore()
      await invoke()

      expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
      expect(total('BookingDecision', ROLLUP)).toBe(1)
      expect(total('BookingDecision', `${ROLLUP},Action`, { Action: 'auto' })).toBe(1)
      expect(total('LedgerWriteAttempted', ROLLUP)).toBe(1)
      expect(purchasePosts()).toBe(1)
    },
  )

  it('documented gap: a throw after a terminal state undercounts', async () => {
    // KNOWN LIMITATION, recorded in spec D11 (.kiro/specs/expense-observability/spec.md): decision metrics
    // are emitted only by a run that completes. A run that throws AFTER the state already reached a
    // terminal status writes its decision record but emits no decision metrics, and the SQS redelivery
    // hits the idempotency skip (terminal state) and emits none either. Pinned, not fixed: a fix would
    // have to emit before the throw and could then double count on the ordinary redelivery path (25).
    const table = setup()
    modelSays(bill())
    jest.spyOn(bookExpenseModule, 'bookExpense').mockImplementation(async () => {
      // the booking path leaves the document terminal before reportOutcome runs
      table.store.set(`${DOC_PK}|state`, {
        ...table.store.get(`${DOC_PK}|state`)!,
        status: 'skipped',
      })
      return { kind: 'duplicate', existingPurchaseId: 'X' } as never
    })
    // reportOutcome's duplicate branch then calls repo.transition: make that write reject
    ddbMock
      .on(UpdateCommand, {
        ExpressionAttributeValues: { ':failureReason': 'Duplicate of QBO purchase X' },
      })
      .rejects(new Error('SYNTHETIC-TRANSITION-BOOM'))

    await expect(invoke()).rejects.toThrow('SYNTHETIC-TRANSITION-BOOM')

    expect(decisionItem(table)?.decidedBy).toMatchObject({ action: 'auto', reasonCode: 'bill' })
    for (const name of DECISION_METRICS) expect(emf.metrics(name)).toHaveLength(0)

    // SQS redelivery: terminal state, idempotency skip
    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('skipped')
    expect(total('BookingDecision', ROLLUP)).toBe(0)
    for (const name of DECISION_METRICS) expect(emf.metrics(name)).toHaveLength(0)
    expect(purchasePosts()).toBe(0)
  })

  it('26. a throttled-then-thrown run still emits ModelLatency/ModelThrottled and no decision metric (unchanged)', async () => {
    setup()
    bedrockMock
      .on(InvokeModelCommand)
      .rejects(Object.assign(new Error('x'), { name: 'ThrottlingException' }))

    await expect(invoke()).rejects.toBeDefined()

    expect(emf.metrics('ModelLatency')).toHaveLength(1)
    expect(total('ModelThrottled', ROLLUP)).toBe(1)
    for (const name of DECISION_METRICS) expect(emf.metrics(name)).toHaveLength(0)
  })
})

describe('F6 handler: metrics emission and the decision write are independent steps', () => {
  it('27. decisionPoints throws: the decision record is STILL written and the booking is identical to a clean run', async () => {
    const okTable = setup()
    modelSays(bill())
    await invoke()
    const expected = runFingerprint(okTable)
    const okDecision = JSON.stringify(decisionItem(okTable)).replace(ISO, '<ts>')

    resetMocks()
    emf.clear()
    const table = setup()
    modelSays(bill())
    jest.spyOn(pointsModule, 'decisionPoints').mockImplementation(() => {
      throw new Error('SYNTHETIC points bug')
    })

    await expect(invoke()).resolves.toBeUndefined()

    expect(decisionItem(table)).toBeDefined()
    expect(JSON.stringify(decisionItem(table)).replace(ISO, '<ts>')).toBe(okDecision)
    expect(runFingerprint(table)).toEqual(expected)
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(purchasePosts()).toBe(1)
    expect(emf.metrics('BookingDecision')).toHaveLength(0)
  })
})
