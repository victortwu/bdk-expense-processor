/**
 * F5 (bdk-expense-processor#20, REQ-OBS-5), machine path: after `bookReady` the decision record gets
 * `ledger: { result, at }` (result = the `bookExpense` outcome kind) and every machine record gets
 * `vendorKey` (rule slug when a vendor rule was found, else 'Other'), in the SAME single flat-SET
 * UpdateCommand as intent / decidedBy / overrides (D2). A failing write never changes the SQS outcome.
 *
 * Real path through test/helpers/handlerHarness.ts (Parsely detail -> rule -> REAL classifyIntent with
 * Bedrock stubbed -> REAL decideBooking -> bookExpense; QBO = throwing fetch stub). Synthetic data only.
 *
 * Contract: spec .kiro/specs/expense-observability/spec.md section 7 (F5).
 * Seam ASSUMED: only the module namespace of lambdas/shared/booking/bookExpense (spied to force the
 * `duplicate` / `conflict` / `refused` outcomes that need a real race to occur).
 */
import * as bookExpenseModule from '../../lambdas/shared/booking/bookExpense'
import {
  DETAIL,
  DOC_PK,
  RULE,
  ddbMock,
  ebMock,
  PutEventsCommand,
  purchasePosts,
  UpdateCommand,
  installHarnessHooks,
  resetMocks,
  setup,
  invoke,
  modelSays,
  bill,
  decisionItem,
  decisionUpdates,
  runFingerprint,
  obsFailureLogs,
  fetchCalls,
  timeline,
  type FakeTable,
} from '../helpers/handlerHarness'

installHarnessHooks()

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/

/** QBO answers every purchase POST with a 500 (the booking fails; the SQS message is still acked). */
const qboRejectsPurchases = () => {
  const base = global.fetch as jest.Mock
  global.fetch = jest.fn(async (input: unknown, init?: { method?: string }) => {
    if (String(input).includes('/purchases') && init?.method === 'POST') {
      fetchCalls.push({ url: String(input), method: 'POST', ddbCallsBefore: ddbMock.calls().length })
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

const ledgerOf = (table: FakeTable) => decisionItem(table)?.['ledger' as never] as unknown
const keysOf = (table: FakeTable) => Object.keys(decisionItem(table) ?? {})

describe('F5 machine: ledger result of the automatic booking', () => {
  it('1. submitted: ledger { result: "submitted", at: ISO } between run start and end, vendorKey = rule slug', async () => {
    const table = setup()
    modelSays(bill())
    const before = Date.now()

    await invoke()

    const after = Date.now()
    const ledger = ledgerOf(table) as { result: string; at: string }
    expect(Object.keys(ledger).sort()).toEqual(['at', 'result'])
    expect(ledger.result).toBe('submitted')
    expect(ledger.at).toMatch(ISO)
    expect(Date.parse(ledger.at)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(ledger.at)).toBeLessThanOrEqual(after)
    expect(decisionItem(table)!['vendorKey' as never]).toBe('franz-bakery')
  })

  it('2. ledger and vendorKey ride in the SAME single decision UpdateCommand as decidedBy (flat SET, no undefined values)', async () => {
    setup()
    modelSays(bill())

    await invoke()

    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    const values = updates[0].ExpressionAttributeValues as Record<string, unknown>
    expect(values[':ledger']).toMatchObject({ result: 'submitted' })
    expect(values[':vendorKey']).toBe('franz-bakery')
    expect(values[':decidedBy']).toBeDefined()
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    expect(updates[0].UpdateExpression).not.toMatch(/list_append|REMOVE/)
    for (const v of Object.values(values)) expect(v).not.toBeUndefined()
  })

  it('3. the decision write is issued AFTER the QBO purchase POST (never before the ledger write)', async () => {
    setup()
    modelSays(bill())

    await invoke()

    const t = timeline()
    const post = t.findIndex((e) => e.startsWith('FETCH POST') && e.includes('/purchases'))
    const decision = t.findIndex((e) => e.includes(`${DOC_PK}|decision`))
    expect(post).toBeGreaterThanOrEqual(0)
    expect(decision).toBeGreaterThan(post)
  })

  it('4. QBO rejects the booking: ledger.result is "failed" (recorded as such), state failed, message acked', async () => {
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()

    await expect(invoke()).resolves.toBeUndefined()

    expect(table.get(DOC_PK, 'state')?.status).toBe('failed')
    expect(ledgerOf(table)).toMatchObject({ result: 'failed' })
    expect((ledgerOf(table) as { at: string }).at).toMatch(ISO)
  })

  it.each([
    ['duplicate', { kind: 'duplicate', existingPurchaseId: 'EXISTING-1' }],
    ['conflict', { kind: 'conflict', result: { success: true, qboPurchaseId: 'P-9' } }],
    ['refused', { kind: 'refused', reason: 'already_submitted' }],
  ])('5. bookExpense outcome kind %s is recorded verbatim as ledger.result', async (kind, outcome) => {
    const table = setup()
    modelSays(bill())
    jest.spyOn(bookExpenseModule, 'bookExpense').mockResolvedValue(outcome as never)

    await expect(invoke()).resolves.toBeUndefined()

    expect(ledgerOf(table)).toMatchObject({ result: kind })
    expect(decisionUpdates()).toHaveLength(1)
  })

  it('6. no booking attempted: autoSubmit false (hold) -> no ledger key, vendorKey still stored', async () => {
    const table = setup({ rule: { ...RULE, autoSubmit: false } })
    modelSays(bill())

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('ready')
    expect(keysOf(table)).not.toContain('ledger')
    expect(decisionItem(table)!['vendorKey' as never]).toBe('franz-bakery')
  })

  it('7. no booking attempted: intent gate says review -> no ledger key, vendorKey stored', async () => {
    const table = setup()
    modelSays(bill({ financialIntent: 'unknown', intentConfidence: 'low' }))

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(keysOf(table)).not.toContain('ledger')
    expect(decisionItem(table)!['vendorKey' as never]).toBe('franz-bakery')
  })

  it('8. bookExpense throws (charge reserved by another in-flight booking): SQS retry error unchanged, no ledger written', async () => {
    const table = setup()
    modelSays(bill())
    jest
      .spyOn(bookExpenseModule, 'bookExpense')
      .mockResolvedValue({ kind: 'duplicate' } as never) // no existingPurchaseId -> handler throws to retry

    await expect(invoke()).rejects.toThrow('Charge reserved by another in-flight booking')

    expect(keysOf(table)).not.toContain('ledger')
  })
})

describe('F5 machine: vendorKey', () => {
  it('9. vendor not found and no rule: vendorKey is "Other", no ledger', async () => {
    const table = setup({ rule: null })
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'totally-unknown-vendor' })

    expect(decisionItem(table)!['vendorKey' as never]).toBe('Other')
    expect(keysOf(table)).not.toContain('ledger')
  })

  it('10. vendor resolved by fuzzy match (no rule): vendorKey is "Other"', async () => {
    const table = setup({
      rule: null,
      seed: [
        {
          pk: 'CACHE#qbo-vendors',
          sk: 'v0',
          refreshedAt: new Date().toISOString(),
          vendors: [{ id: '55', displayName: 'Franz Bakery' }],
        },
      ],
    })
    modelSays(bill())

    await invoke()

    expect(table.get(DOC_PK, 'state')?.qboVendorRef).toMatchObject({ value: '55' })
    expect(decisionItem(table)!['vendorKey' as never]).toBe('Other')
  })

  it('11. free-text vendor name finds the rule by SLUG: vendorKey is the slug, not the free text (regression: slug vs free-text lookup)', async () => {
    const table = setup({ rule: RULE })
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'Franz  Bakery' })

    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(decisionItem(table)!['vendorKey' as never]).toBe('franz-bakery')
  })
})

describe('F5 machine: isolation (the extra fields never alter the booking)', () => {
  it('12. the decision write rejects after a booked run: same fingerprint as the success run, one WARN, message acked', async () => {
    const okTable = setup()
    modelSays(bill())
    await invoke()
    const expected = runFingerprint(okTable)
    expect(ledgerOf(okTable)).toMatchObject({ result: 'submitted' })

    resetMocks()
    const table = setup()
    modelSays(bill())
    ddbMock
      .on(UpdateCommand, { Key: { sk: 'decision' } })
      .rejects(Object.assign(new Error('SYNTHETIC boom'), { name: 'ThrottlingException' }))

    await expect(invoke()).resolves.toBeUndefined()

    expect(runFingerprint(table)).toEqual(expected)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(obsFailureLogs()).toHaveLength(1)
  })

  it('13. the decision write rejects after a FAILED booking: same fingerprint as the success-write run', async () => {
    const okTable = setup()
    modelSays(bill())
    qboRejectsPurchases()
    await invoke()
    const expected = runFingerprint(okTable)

    resetMocks()
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('SYNTHETIC boom'))

    await expect(invoke()).resolves.toBeUndefined()

    expect(runFingerprint(table)).toEqual(expected)
  })

  it('14. the state item never gains ledger or vendorKey (D1: nothing in Epic F writes the state)', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    const state = table.get(DOC_PK, 'state')!
    expect(state).not.toHaveProperty('ledger')
    expect(state).not.toHaveProperty('vendorKey')
    expect(state).not.toHaveProperty('humanActions')
  })
})

describe('F5 machine: redelivery', () => {
  it('15. redelivery after a booked run writes nothing more: ledger.at unchanged', async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    const first = JSON.stringify(decisionItem(table))

    await invoke()

    expect(decisionUpdates()).toHaveLength(1)
    expect(JSON.stringify(decisionItem(table))).toBe(first)
  })

  it('16. failed booking then a successful reprocess: ledger is replaced as a whole ("submitted"), vendorKey unchanged', async () => {
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()
    await invoke()
    expect(ledgerOf(table)).toMatchObject({ result: 'failed' })

    resetMocks() // clean stubs, same table contents are re-seeded below
    const second = setup({ seed: [...table.store.values()].filter((i) => i.sk !== 'decision' || true) })
    modelSays(bill())
    await invoke()

    expect(second.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(ledgerOf(second)).toMatchObject({ result: 'submitted' })
    expect(decisionItem(second)!['vendorKey' as never]).toBe('franz-bakery')
  })
})

describe('F5 machine: ledger timing and meaning', () => {
  it('17. ledger.at is taken right after bookExpense returns, BEFORE the submission_failed alert is sent', async () => {
    const table = setup()
    modelSays(bill())
    qboRejectsPurchases()
    let alertStart = 0
    ebMock.on(PutEventsCommand).callsFake(async () => {
      alertStart = Date.now()
      await new Promise((r) => setTimeout(r, 400)) // a slow EventBridge
      return {}
    })

    await expect(invoke()).resolves.toBeUndefined()

    expect(alertStart).toBeGreaterThan(0) // the failed booking really alerted
    expect(ledgerOf(table)).toMatchObject({ result: 'failed' })
    const at = Date.parse((ledgerOf(table) as { at: string }).at)
    expect(at).toBeLessThanOrEqual(alertStart + 50) // not after the 400 ms the alert took
  })

  it('18. "ledger" means the LAST booking attempt: a later run that books nothing keeps the earlier ledger while decidedBy is overwritten', async () => {
    const first = setup()
    modelSays(bill())
    qboRejectsPurchases()
    await invoke()
    const before = decisionItem(first) as Record<string, unknown>
    expect(before.ledger).toMatchObject({ result: 'failed' })
    expect((before.decidedBy as { action: string }).action).toBe('auto')

    resetMocks()
    const second = setup({
      rule: { ...RULE, autoSubmit: false }, // this run decides 'hold': no booking attempted
      seed: [...first.store.values()],
    })
    modelSays(bill())
    await invoke()

    const after = decisionItem(second) as Record<string, unknown>
    expect(purchasePosts()).toBe(0)
    expect((after.decidedBy as { action: string }).action).toBe('hold') // overwritten by the later run
    expect(after.ledger).toEqual(before.ledger) // earlier attempt still the "last booking attempt"
  })
})
