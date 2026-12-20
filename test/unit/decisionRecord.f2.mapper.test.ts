/**
 * F2 (#17): the decidedBy mapper must be total and safe for outcomes the real decideBooking cannot
 * produce today but a future edit could: unknown reason strings (-> 'other'), prototype-key
 * lookalikes, a missing reason, and rules `needsInputType` values applyRules does not emit yet
 * (unmatched_items, new_vendor, review, undefined). Whatever it is given, booking is unaffected.
 *
 * Same real handler, harness and stubs as decisionRecord.f2.test.ts, but decideBooking and
 * applyRules are wrapped so a test can force their answer for one run (default: the real function).
 */
jest.mock('../../lambdas/event-handler/intent/decideBooking', () => {
  const actual = jest.requireActual('../../lambdas/event-handler/intent/decideBooking')
  return { __actual: actual.decideBooking, decideBooking: jest.fn() }
})
jest.mock('../../lambdas/event-handler/rules/engine', () => {
  const actual = jest.requireActual('../../lambdas/event-handler/rules/engine')
  return { ...actual, __actualApply: actual.applyRules, applyRules: jest.fn() }
})

import {
  DOC_PK,
  RULE,
  ddbMock,
  ebMock,
  installHarnessHooks,
  setup,
  invoke,
  modelSays,
  bill,
  purchasePosts,
  decisionItem,
  decisionUpdates,
  obsFailureLogs,
  PutEventsCommand,
} from '../helpers/handlerHarness'

installHarnessHooks()

/* eslint-disable @typescript-eslint/no-explicit-any */
const decideMod = jest.requireMock('../../lambdas/event-handler/intent/decideBooking') as any
const rulesMod = jest.requireMock('../../lambdas/event-handler/rules/engine') as any

const REASONS = [
  'bill',
  'duplicate_charge',
  'low_intent_confidence',
  'reminder',
  'statement',
  'unknown_intent',
  'receipt_for_booked_charge',
  'receipt_without_recorded_bill',
  'multiple_invoice_references',
  'non_positive_amount',
  'possible_duplicate_fallback_key',
  'vendor_not_found',
  'rules_math_error',
  'rules_pick_expense_account',
  'rules_unmatched_items',
  'rules_new_vendor',
  'auto_submit_off',
  'rules_ready',
  'other',
]

beforeEach(() => {
  // harness afterEach runs jest.restoreAllMocks(); re-arm the pass-through every test.
  decideMod.decideBooking.mockReset().mockImplementation(decideMod.__actual)
  rulesMod.applyRules.mockReset().mockImplementation(rulesMod.__actualApply)
})

const forceOutcome = (outcome: unknown) => decideMod.decideBooking.mockReturnValue(outcome)
const forceRules = (result: unknown) => rulesMod.applyRules.mockResolvedValue(result)

describe('F2 mapper: unknown or hostile reason strings map to "other" and never affect booking', () => {
  it.each([
    ['a brand-new reason string', 'brand_new_reason_xyz'],
    ['empty string', ''],
    ['prototype key "constructor"', 'constructor'],
    ['prototype key "toString"', 'toString'],
    ['prototype key "__proto__"', '__proto__'],
    ['prototype key "hasOwnProperty"', 'hasOwnProperty'],
    ['a very long string', 'x'.repeat(10_000)],
  ])('needs_review with %s -> reasonCode other, action review, no guard', async (_n, reason) => {
    const table = setup()
    modelSays(bill())
    forceOutcome({ action: 'needs_review', reason })

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(purchasePosts()).toBe(0)
    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'intent',
      action: 'review',
      reasonCode: 'other',
      outcome: 'needs_review',
    })
    expect(obsFailureLogs()).toHaveLength(0)
    // the raw string must not leak into the stored decidedBy (bounded enum, never document text)
    expect(JSON.stringify(decisionItem(table)!.decidedBy)).not.toContain('xxxx')
  })

  it('informational with an unknown reason -> action skip, reasonCode other', async () => {
    const table = setup()
    modelSays(bill())
    forceOutcome({ action: 'informational', reason: 'newly_invented' })

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('skipped')
    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'intent',
      action: 'skip',
      reasonCode: 'other',
      outcome: 'informational',
    })
  })

  it.each([
    ['undefined reason', undefined],
    ['null reason', null],
    ['numeric reason', 42],
    ['object reason', { nested: true }],
  ])(
    'needs_review with %s: the handler still books/records identically (mapper cannot break it)',
    async (_n, reason) => {
      // baseline: a normal needs_review
      const base = setup()
      modelSays(bill())
      forceOutcome({ action: 'needs_review', reason: 'unknown_intent' })
      await invoke()
      const baseState = JSON.stringify(base.get(DOC_PK, 'state'), (k, v) =>
        k === 'updatedAt' || k === 'createdAt' || k === 'validationErrors' || k === 'failureReason'
          ? undefined
          : v,
      )
      const baseEvents = ebMock.commandCalls(PutEventsCommand).length

      // This run: reason is not a string. The state text derived from it is existing behaviour; only the
      // observability side is under test, so compare status/events and the decidedBy validity.
      ddbMock.reset()
      ebMock.reset()
      ebMock.on(PutEventsCommand).resolves({})
      const table = setup()
      modelSays(bill())
      forceOutcome({ action: 'needs_review', reason })
      await invoke()

      expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
      expect(
        JSON.stringify(table.get(DOC_PK, 'state'), (k, v) =>
          k === 'updatedAt' ||
          k === 'createdAt' ||
          k === 'validationErrors' ||
          k === 'failureReason'
            ? undefined
            : v,
        ),
      ).toBe(baseState)
      expect(ebMock.commandCalls(PutEventsCommand).length).toBe(baseEvents)
      expect(purchasePosts()).toBe(0)
      const d = decisionItem(table)?.decidedBy as { reasonCode?: string } | undefined
      // either mapped to 'other' or (acceptable) not written; never garbage, never a thrown handler
      if (d) expect(REASONS).toContain(d.reasonCode)
      expect(decisionUpdates().length).toBeLessThanOrEqual(1)
    },
  )

  it('an outcome with an unknown action string cannot produce a decidedBy outside the enums', async () => {
    const table = setup()
    modelSays(bill())
    forceOutcome({ action: 'quarantine', reason: 'whatever' })

    await invoke()

    const d = decisionItem(table)?.decidedBy as Record<string, unknown> | undefined
    if (d) {
      expect(['vendor', 'intent', 'rules']).toContain(d.stage)
      expect(['auto', 'review', 'skip', 'hold']).toContain(d.action)
      expect(REASONS).toContain(d.reasonCode)
    }
    // existing fail-safe in mapOutcomeToState: review state, never a booking
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(purchasePosts()).toBe(0)
  })
})

describe('F2 mapper: rules needsInputType values the real applyRules does not emit today', () => {
  it.each([
    ['unmatched_items', 'rules_unmatched_items'],
    ['new_vendor', 'rules_new_vendor'],
    ['math_error', 'rules_math_error'],
    ['pick_expense_account', 'rules_pick_expense_account'],
  ])('gate book + applyRules needs_input(%s) -> stage rules, review, %s', async (type, code) => {
    const table = setup()
    modelSays(bill())
    forceRules({
      status: 'needs_input',
      needsInputType: type,
      validationErrors: [{ field: 'x', reason: 'synthetic' }],
    })

    await invoke()

    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'rules',
      action: 'review',
      reasonCode: code,
      outcome: 'book',
    })
    expect(purchasePosts()).toBe(0)
  })

  it.each([
    ['undefined (amount_range out of range, simpleVendor amount<=0 emit this today)', undefined],
    ['"review" (in the ExpenseState type, never emitted)', 'review'],
    ['an unknown string', 'something_new'],
    ['a prototype key', 'constructor'],
  ])(
    'needsInputType %s -> stage rules, review, reasonCode inside the enum, booking unchanged',
    async (_n, type) => {
      const table = setup()
      modelSays(bill())
      forceRules({ status: 'needs_input', needsInputType: type, validationErrors: [] })

      await invoke()

      expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
      expect(purchasePosts()).toBe(0)
      const d = decisionItem(table)!.decidedBy as Record<string, unknown>
      expect(d).toMatchObject({ stage: 'rules', action: 'review', outcome: 'book' })
      expect(REASONS).toContain(d.reasonCode)
    },
  )

  it('non-financial document + forced unmatched_items: stage rules, no outcome key', async () => {
    const table = setup({ rule: { ...RULE } })
    modelSays(bill())
    forceRules({ status: 'needs_input', needsInputType: 'unmatched_items', validationErrors: [] })

    await invoke({ ...(await import('../helpers/handlerHarness')).DETAIL, documentType: 'other' })

    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'rules',
      action: 'review',
      reasonCode: 'rules_unmatched_items',
    })
  })
})
