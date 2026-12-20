/**
 * F2 (bdk-expense-processor#17, REQ-OBS-2): `decidedBy` { stage, action, reasonCode, guard?, outcome? }
 * is stored on the `DOC#id/decision` item, derived from decideBooking's outcome (and the vendor and
 * rules stages) by a pure mapper OUTSIDE decideBooking.
 *
 * Drives the REAL SQS handler on the real path (test/helpers/handlerHarness.ts): Parsely detail ->
 * vendor rule -> REAL classifyIntent + parseIntentResponse (Bedrock stubbed at the client) -> REAL
 * decideBooking -> REAL applyRules -> book / skip / review. QBO is a global.fetch stub that throws on
 * any unstubbed URL. All text synthetic.
 *
 * Contract: spec .kiro/specs/expense-observability/spec.md section 4 (+ D2, D3, D4).
 * The enum literals below are pinned HERE as literals (not imported) so the contract is checked
 * independently of the implementation's exported arrays.
 */
import * as decisionRecordModule from '../../lambdas/shared/expense/decisionRecord'
import {
  DETAIL,
  DOC_ID,
  DOC_PK,
  REASONS,
  RULE,
  VENDOR_ID,
  bedrockMock,
  ddbMock,
  installHarnessHooks,
  resetMocks,
  setup,
  stateItem,
  invoke,
  modelSays,
  bill,
  chargeMarker,
  purchasePosts,
  decisionItem,
  decisionUpdates,
  runFingerprint,
  obsFailureLogs,
  InvokeModelCommand,
  UpdateCommand,
  type FakeTable,
  type Item,
} from '../helpers/handlerHarness'

installHarnessHooks()

const STAGES = ['vendor', 'intent', 'rules']
const ACTIONS = ['auto', 'review', 'skip', 'hold']
const GUARDS = ['confidence_floor', 'multi_invoice', 'non_positive_amount', 'dedup']
const DECIDED_BY_KEYS = ['stage', 'action', 'reasonCode', 'guard', 'outcome']
const hasUndefinedDeep = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.some(hasUndefinedDeep)) ||
  (!!v && typeof v === 'object' && Object.values(v).some(hasUndefinedDeep))

const INV_KEY = `CHARGE#${VENDOR_ID}#INV#INV-1001`
const FALLBACK_KEY = `CHARGE#${VENDOR_ID}#AMT#475.65#2026-07-25`

/** A catalog_reconcile rule: applyRules then calls extractLineItems (same Bedrock stub as the intent). */
const CATALOG_RULE: Item = { ...RULE, ruleType: 'catalog_reconcile', config: {} }
/** A rule type applyRules does not know -> inferStrategy -> simpleVendor -> QBO purchase history (stub: none). */
const INFERRED_RULE: Item = { ...RULE, ruleType: 'inferred', config: {} }
/** Model answer that is a valid intent AND an extraction with no grand total (-> math_error). */
const billWithNoTotal = (over: Record<string, unknown> = {}) => ({
  ...bill(over),
  grandTotal: 0,
  nonFoodItems: [],
})

interface Case {
  name: string
  setup?: { seed?: Item[]; rule?: Item | null }
  detail?: Record<string, unknown>
  model: Record<string, unknown>
  /** Exactly what decidedBy must equal (absent optional keys must be ABSENT, not undefined). */
  expected: Record<string, unknown>
  /** state.status the run commits */
  status: string
  /** the intent gate ran: the record has `intent` */
  gateRan: boolean
}

const cases: Case[] = [
  // ── vendor stage ──
  {
    name: 'vendor not found',
    setup: { rule: null },
    detail: { vendorName: 'totally-unknown-vendor' },
    model: bill(),
    expected: { stage: 'vendor', action: 'review', reasonCode: 'vendor_not_found' },
    status: 'needs_input',
    gateRan: false,
  },
  // ── gate outcomes other than book ──
  {
    name: 'skip_duplicate (primary key marker)',
    setup: { seed: [chargeMarker(INV_KEY)] },
    model: bill(),
    expected: {
      stage: 'intent',
      action: 'skip',
      reasonCode: 'duplicate_charge',
      guard: 'dedup',
      outcome: 'skip_duplicate',
    },
    status: 'skipped',
    gateRan: true,
  },
  {
    name: 'informational: reminder',
    model: bill({ financialIntent: 'reminder' }),
    expected: { stage: 'intent', action: 'skip', reasonCode: 'reminder', outcome: 'informational' },
    status: 'skipped',
    gateRan: true,
  },
  {
    name: 'informational: statement',
    model: bill({ financialIntent: 'statement', invoiceNumber: undefined }),
    expected: {
      stage: 'intent',
      action: 'skip',
      reasonCode: 'statement',
      outcome: 'informational',
    },
    status: 'skipped',
    gateRan: true,
  },
  {
    name: 'informational: receipt for a booked charge',
    setup: { seed: [chargeMarker(`CHARGE#${VENDOR_ID}#INV#INV-A`)] },
    model: bill({
      financialIntent: 'receipt',
      invoiceNumber: undefined,
      referencedInvoiceNumbers: ['INV-A'],
    }),
    expected: {
      stage: 'intent',
      action: 'skip',
      reasonCode: 'receipt_for_booked_charge',
      outcome: 'informational',
    },
    status: 'skipped',
    gateRan: true,
  },
  // ── needs_review reasons ──
  {
    name: 'needs_review: low_intent_confidence (guard confidence_floor)',
    model: bill({ intentConfidence: 'low' }),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'low_intent_confidence',
      guard: 'confidence_floor',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'needs_review: unknown_intent (no guard)',
    model: bill({ financialIntent: 'unknown' }),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'unknown_intent',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'needs_review: receipt_without_recorded_bill (no guard)',
    model: bill({
      financialIntent: 'receipt',
      invoiceNumber: undefined,
      referencedInvoiceNumbers: ['INV-NEVER-BOOKED'],
    }),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'receipt_without_recorded_bill',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'needs_review: multiple_invoice_references (guard multi_invoice)',
    model: bill({ referencedInvoiceNumbers: ['INV-2002'] }),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'multiple_invoice_references',
      guard: 'multi_invoice',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'needs_review: non_positive_amount (guard non_positive_amount)',
    detail: { amounts: ['$0.00'] },
    model: bill(),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'non_positive_amount',
      guard: 'non_positive_amount',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'needs_review: possible_duplicate_fallback_key (guard dedup)',
    setup: { seed: [chargeMarker(FALLBACK_KEY)] },
    model: bill({ invoiceNumber: undefined }),
    expected: {
      stage: 'intent',
      action: 'review',
      reasonCode: 'possible_duplicate_fallback_key',
      guard: 'dedup',
      outcome: 'needs_review',
    },
    status: 'needs_input',
    gateRan: true,
  },
  // ── gate said book; the rules stage decides ──
  {
    name: 'book, rules ready, autoSubmit (booked)',
    model: bill(),
    expected: { stage: 'intent', action: 'auto', reasonCode: 'bill', outcome: 'book' },
    status: 'submitted',
    gateRan: true,
  },
  {
    name: 'book, rules ready, autoSubmit:false (hold)',
    setup: { rule: { ...RULE, autoSubmit: false } },
    model: bill(),
    expected: { stage: 'intent', action: 'hold', reasonCode: 'auto_submit_off', outcome: 'book' },
    status: 'ready',
    gateRan: true,
  },
  {
    name: 'book, rules needs_input: pick_expense_account',
    setup: { rule: INFERRED_RULE },
    model: bill(),
    expected: {
      stage: 'rules',
      action: 'review',
      reasonCode: 'rules_pick_expense_account',
      outcome: 'book',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    // amountRange returns needs_input WITHOUT a needsInputType when the amount is outside min/max
    name: 'book, rules needs_input: amount_range out of range (no needsInputType)',
    setup: { rule: { ...RULE, config: { min: 1000, max: 100000 } } },
    model: bill(),
    expected: {
      stage: 'rules',
      action: 'review',
      reasonCode: 'rules_pick_expense_account',
      outcome: 'book',
    },
    status: 'needs_input',
    gateRan: true,
  },
  {
    name: 'book, rules needs_input: math_error',
    setup: { rule: CATALOG_RULE },
    model: billWithNoTotal(),
    expected: { stage: 'rules', action: 'review', reasonCode: 'rules_math_error', outcome: 'book' },
    status: 'needs_input',
    gateRan: true,
  },
  // ── gate did not run (non-financial document) ──
  {
    name: 'non-financial, rules ready, autoSubmit',
    detail: { documentType: 'other' },
    model: bill(),
    expected: { stage: 'rules', action: 'auto', reasonCode: 'rules_ready' },
    status: 'submitted',
    gateRan: false,
  },
  {
    name: 'non-financial, rules ready, autoSubmit:false',
    setup: { rule: { ...RULE, autoSubmit: false } },
    detail: { documentType: 'other' },
    model: bill(),
    expected: { stage: 'rules', action: 'hold', reasonCode: 'auto_submit_off' },
    status: 'ready',
    gateRan: false,
  },
  {
    name: 'non-financial, rules needs_input: pick_expense_account',
    setup: { rule: INFERRED_RULE },
    detail: { documentType: 'other' },
    model: bill(),
    expected: { stage: 'rules', action: 'review', reasonCode: 'rules_pick_expense_account' },
    status: 'needs_input',
    gateRan: false,
  },
  {
    name: 'non-financial, rules needs_input: math_error',
    setup: { rule: CATALOG_RULE },
    detail: { documentType: 'other' },
    model: billWithNoTotal(),
    expected: { stage: 'rules', action: 'review', reasonCode: 'rules_math_error' },
    status: 'needs_input',
    gateRan: false,
  },
]

const run = async (c: Case): Promise<FakeTable> => {
  const table = setup(c.setup)
  modelSays(c.model)
  await invoke({ ...DETAIL, ...c.detail })
  return table
}

describe('F2 AC1: decidedBy is stored for every decision path (real handler, real stages)', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const table = await run(c)

    expect(table.get(DOC_PK, 'state')?.status).toBe(c.status)

    const item = decisionItem(table)
    expect(item).toBeDefined()
    // toStrictEqual: an optional key that does not apply must be ABSENT (undefined keys would also
    // make the DocumentClient reject the write).
    expect(item!.decidedBy).toStrictEqual(c.expected)

    // F1 interplay: `intent` exists exactly when the gate ran; vendor-not-found and non-financial
    // runs store decidedBy and NO intent attribute.
    expect('intent' in item!).toBe(c.gateRan)
    expect(item!.documentId).toBe(DOC_ID)
    expect(item!.tenantId).toBe('bdk')

    // property: an action and a reason from the fixed enums, nothing else, no null/undefined values
    const d = item!.decidedBy as Record<string, unknown>
    expect(STAGES).toContain(d.stage)
    expect(ACTIONS).toContain(d.action)
    expect(REASONS).toContain(d.reasonCode)
    if ('guard' in d) expect(GUARDS).toContain(d.guard)
    expect(Object.keys(d).filter((k) => !DECIDED_BY_KEYS.includes(k))).toEqual([])
    expect(Object.values(d).every((v) => v !== undefined && v !== null)).toBe(true)

    // raw outcome is stored as the gate said it (absent when the gate did not run)
    expect(d.outcome).toBe(c.expected.outcome)

    // exactly one decision write, a flat SET with no undefined values
    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    expect(hasUndefinedDeep(updates[0].ExpressionAttributeValues)).toBe(false)
    expect(updates[0].ExpressionAttributeNames).toBeDefined()
    expect(JSON.stringify(updates[0])).toContain('decidedBy')
  })

  it('the vendor-not-found run never calls the model and books nothing', async () => {
    await run(cases[0])
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0)
    expect(purchasePosts()).toBe(0)
  })
})

describe('F2: no document text reaches decidedBy', () => {
  it('the model rationale and the invoice number are not copied into decidedBy', async () => {
    const table = setup()
    modelSays(bill({ intentRationale: 'SYNTHETIC-RATIONALE-9Z' }))
    await invoke()
    const stored = JSON.stringify(decisionItem(table)!.decidedBy)
    expect(stored).not.toContain('SYNTHETIC-RATIONALE-9Z')
    expect(stored).not.toContain('INV-1001')
  })
})

describe('F2: redelivery of a still re-processable record overwrites decidedBy completely', () => {
  it('needs_input (low confidence, guard) then reminder: the second decidedBy has NO stale guard', async () => {
    const table = setup()
    modelSays(bill({ intentConfidence: 'low' }))
    await invoke()
    expect(decisionItem(table)!.decidedBy).toMatchObject({ guard: 'confidence_floor' })

    modelSays(bill({ financialIntent: 'reminder' }))
    await invoke()

    expect(decisionUpdates()).toHaveLength(2)
    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'intent',
      action: 'skip',
      reasonCode: 'reminder',
      outcome: 'informational',
    })
  })

  it('vendor_not_found first, vendor later resolvable: decidedBy replaced and intent now present', async () => {
    const table = setup({ rule: null })
    modelSays(bill())
    await invoke({ ...DETAIL, vendorName: 'franz-bakery' }) // no rule, no cached vendor: not found
    expect(decisionItem(table)!.decidedBy).toMatchObject({ reasonCode: 'vendor_not_found' })
    expect('intent' in decisionItem(table)!).toBe(false)

    table.store.set('RULE#franz-bakery|v0', { ...RULE })
    modelSays(bill())
    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'intent',
      action: 'auto',
      reasonCode: 'bill',
      outcome: 'book',
    })
    expect(decisionItem(table)!.intent).toBeDefined()
  })

  it('same message delivered again after a booked run: no second decision write, decidedBy unchanged', async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    const first = JSON.stringify(decisionItem(table))
    await invoke()
    expect(decisionUpdates()).toHaveLength(1)
    expect(JSON.stringify(decisionItem(table))).toBe(first)
  })

  it('a human-held record writes nothing: a prior decidedBy survives', async () => {
    const prior = {
      pk: DOC_PK,
      sk: 'decision',
      documentId: DOC_ID,
      tenantId: 'bdk',
      recordedAt: '2026-01-01T00:00:00.000Z',
      decidedBy: { stage: 'intent', action: 'auto', reasonCode: 'bill', outcome: 'book' },
    }
    const table = setup({ seed: [stateItem({ bookingOwner: 'human' }), prior] })
    modelSays(bill({ financialIntent: 'reminder' }))
    await invoke()
    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DOC_PK, 'decision')).toEqual(prior)
  })
})

describe('F2 mandatory negative: the decision write failing changes nothing else (new record kinds)', () => {
  const byName = (name: string): Case => cases.find((c) => c.name === name)!

  it.each([
    'vendor not found', // a record kind new in F2
    'book, rules ready, autoSubmit:false (hold)',
    'non-financial, rules ready, autoSubmit',
    'book, rules needs_input: math_error',
    'informational: reminder',
  ])('%s: decision write rejects -> identical to the run where it succeeds', async (name) => {
    const c = byName(name)
    const okTable = await run(c)
    const a = runFingerprint(okTable)
    const okPosts = purchasePosts()
    expect(decisionItem(okTable)).toBeDefined()

    resetMocks()
    const failTable = setup(c.setup)
    modelSays(c.model)
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(
      Object.assign(new Error('boom SYNTHETIC-TEXT'), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )
    await invoke({ ...DETAIL, ...c.detail })

    const b = runFingerprint(failTable)
    expect(b.seq).toEqual(a.seq)
    expect(b.counts).toEqual(a.counts)
    expect(b.fetches).toEqual(a.fetches)
    expect(b.state).toBe(a.state)
    expect(b.markers).toEqual(a.markers)
    expect(b.events).toBe(a.events)
    expect(purchasePosts()).toBe(okPosts)
    expect(failTable.get(DOC_PK, 'decision')).toBeUndefined()
    expect(obsFailureLogs()).toHaveLength(1)
    expect(JSON.stringify(obsFailureLogs()[0])).not.toContain('SYNTHETIC-TEXT')
  })
})

describe('F2 mandatory negative: a throwing mapper never affects the booking', () => {
  it.each([
    ['booked (auto)', 'book, rules ready, autoSubmit (booked)'],
    ['vendor not found', 'vendor not found'],
    ['skipped (reminder)', 'informational: reminder'],
  ])(
    'toDecisionRecord throws on a %s run -> same run as the success run, one WARN',
    async (_n, name) => {
      const c = cases.find((x) => x.name === name)!
      const okTable = await run(c)
      const a = runFingerprint(okTable)
      expect(decisionItem(okTable)).toBeDefined()
      expect(obsFailureLogs()).toHaveLength(0)

      resetMocks()
      const failTable = setup(c.setup)
      modelSays(c.model)
      const spy = jest.spyOn(decisionRecordModule, 'toDecisionRecord').mockImplementation(() => {
        throw new TypeError('mapper boom SYNTHETIC-TEXT')
      })

      await expect(invoke({ ...DETAIL, ...c.detail })).resolves.toBeUndefined()

      expect(spy).toHaveBeenCalledTimes(1) // the real handler reached the mocked export
      expect(runFingerprint(failTable)).toEqual(a)
      expect(failTable.get(DOC_PK, 'decision')).toBeUndefined()
      expect(decisionUpdates()).toHaveLength(0)
      expect(obsFailureLogs()).toHaveLength(1)
      expect(obsFailureLogs()[0]).toEqual([
        'Observability write failed',
        { errorName: 'TypeError' },
      ])
    },
  )
})
