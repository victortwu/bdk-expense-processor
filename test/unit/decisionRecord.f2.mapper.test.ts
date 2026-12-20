/**
 * F2 (#17): through the real handler, forced answers the real decideBooking / applyRules cannot give
 * today still produce a valid decidedBy and leave booking unaffected. The exhaustive mapping of such
 * facts is a pure unit test in decisionRecord.f2.toDecidedBy.test.ts; only two handler rows live here.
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
  installHarnessHooks,
  setup,
  invoke,
  modelSays,
  bill,
  purchasePosts,
  decisionItem,
  obsFailureLogs,
} from '../helpers/handlerHarness'

installHarnessHooks()

/* eslint-disable @typescript-eslint/no-explicit-any */
const decideMod = jest.requireMock('../../lambdas/event-handler/intent/decideBooking') as any
const rulesMod = jest.requireMock('../../lambdas/event-handler/rules/engine') as any

beforeEach(() => {
  // harness afterEach runs jest.restoreAllMocks(); re-arm the pass-through every test.
  decideMod.decideBooking.mockReset().mockImplementation(decideMod.__actual)
  rulesMod.applyRules.mockReset().mockImplementation(rulesMod.__actualApply)
})

describe('F2 mapper through the real handler (forced stage answers)', () => {
  it('needs_review with a reason string nobody defined -> reasonCode other, state needs_input, nothing booked', async () => {
    const table = setup()
    modelSays(bill())
    decideMod.decideBooking.mockReturnValue({
      action: 'needs_review',
      reason: 'brand_new_reason_xyz',
    })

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
  })

  it('gate book + forced applyRules needs_input(unmatched_items) -> rules, review, rules_unmatched_items', async () => {
    const table = setup()
    modelSays(bill())
    rulesMod.applyRules.mockResolvedValue({
      status: 'needs_input',
      needsInputType: 'unmatched_items',
      validationErrors: [{ field: 'x', reason: 'synthetic' }],
    })

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(purchasePosts()).toBe(0)
    expect(decisionItem(table)!.decidedBy).toStrictEqual({
      stage: 'rules',
      action: 'review',
      reasonCode: 'rules_unmatched_items',
      outcome: 'book',
    })
  })
})
