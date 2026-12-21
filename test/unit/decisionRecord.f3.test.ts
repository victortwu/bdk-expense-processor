/**
 * F3 (bdk-expense-processor#18, REQ-OBS-3): `overrides` { noInvoiceNumberApplied, invoiceNumberChanged,
 * documentProfileHash? } is stored on the `DOC#id/decision` item, in the same single SET as
 * intent / decidedBy, only when the intent gate ran (financial document with a resolved vendor).
 *
 * Real path through test/helpers/handlerHarness.ts: Parsely detail -> vendor rule seeded at its slug
 * key -> REAL classifyIntent (Bedrock stubbed at the client) -> REAL decideBooking -> REAL applyRules.
 * QBO is a global.fetch stub that throws on any unstubbed URL. All text synthetic.
 *
 * Contract: spec .kiro/specs/expense-observability/spec.md section 5 (+ D2, D3, D6).
 * The expected hash is computed here with node:crypto, independently of the implementation.
 *
 * Export names ASSUMED (only for the throwing-builder negative): `toOverrideTrace` on
 * lambdas/shared/expense/decisionRecord. Everything else goes through the handler.
 */
import { createHash } from 'node:crypto'
import * as decisionRecordModule from '../../lambdas/shared/expense/decisionRecord'
import * as classifyIntentModule from '../../lambdas/event-handler/intent/classifyIntent'
import {
  DETAIL,
  DOC_PK,
  RULE,
  VENDOR_ID,
  bedrockMock,
  ddbMock,
  UpdateCommand,
  installHarnessHooks,
  resetMocks,
  setup,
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
  type FakeTable,
  type Item,
} from '../helpers/handlerHarness'

installHarnessHooks()

const sha16 = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16)

const PROFILE =
  'SYNTHETIC-PROFILE-9Z4 Statements from this vendor list prior balances; bills say Amount Due.'
const FOOTER = 'FOOTER-777'
/** CenturyLink-like: no invoice number on the page, a repeating footer code the model mistakes for one. */
const NO_INV_RULE: Item = { ...RULE, noInvoiceNumber: true }
const AMT_PREFIX = `CHARGE#${VENDOR_ID}#AMT#`

const overridesOf = (table: FakeTable) => decisionItem(table)?.['overrides' as never] as unknown
const hasOverridesKey = (table: FakeTable) =>
  !!decisionItem(table) && 'overrides' in decisionItem(table)!
const markers = (table: FakeTable) => [...table.store.keys()].filter((k) => k.endsWith('|marker'))

/** Spy that records the profile argument the handler passes to the real classifyIntent. */
const spyClassify = () => jest.spyOn(classifyIntentModule, 'classifyIntent')

describe('F3 AC1: noInvoiceNumberApplied / invoiceNumberChanged (real handler, real stages)', () => {
  it('1. noInvoiceNumber rule + footer code returned: applied+changed true; booking is the unchanged AMT-key booking', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ invoiceNumber: FOOTER, referencedInvoiceNumbers: [] }))

    await invoke()

    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
    })
    // existing behaviour preserved
    expect(purchasePosts()).toBe(1)
    const state = table.get(DOC_PK, 'state')!
    expect(state.status).toBe('submitted')
    expect(state.invoiceNumber ?? undefined).toBeUndefined()
    expect(markers(table).some((k) => k.startsWith(AMT_PREFIX))).toBe(true)
    expect(markers(table).some((k) => k.includes(FOOTER))).toBe(false)
  })

  it('2. noInvoiceNumber rule, model returned NO number: applied true, changed false', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ invoiceNumber: undefined, referencedInvoiceNumbers: [] }))

    await invoke()

    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: false,
    })
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
  })

  it('2b. noInvoiceNumber rule, model returned only referenced numbers: changed true', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ invoiceNumber: undefined, referencedInvoiceNumbers: ['REF-9'] }))

    await invoke()

    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
    })
  })

  it('2c. noInvoiceNumber rule, model returned an invoice number AND references: changed true', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ invoiceNumber: FOOTER, referencedInvoiceNumbers: ['REF-9', 'REF-10'] }))

    await invoke()

    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
    })
  })

  it.each([
    ['flag absent', RULE],
    ['flag false', { ...RULE, noInvoiceNumber: false }],
  ])(
    '3. rule with %s, model returned a number: both false (override did not run)',
    async (_n, rule) => {
      const table = setup({ rule })
      modelSays(bill({ invoiceNumber: 'INV-1001' }))

      await invoke()

      expect(overridesOf(table)).toStrictEqual({
        noInvoiceNumberApplied: false,
        invoiceNumberChanged: false,
      })
      // the number is used as before
      expect(markers(table)).toContain(`CHARGE#${VENDOR_ID}#INV#INV-1001|marker`)
    },
  )

  it('3b. flag absent and the model returned no number: both false', async () => {
    const table = setup()
    modelSays(bill({ invoiceNumber: undefined }))
    await invoke()
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: false,
      invoiceNumberChanged: false,
    })
  })

  it('4. the gate ran but did not book (reminder, noInvoiceNumber rule): overrides still recorded', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ financialIntent: 'reminder', invoiceNumber: FOOTER }))

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('skipped')
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
    })
  })

  it('4b. gate needs_review (low confidence) and a fallback AMT-key match (review, possible_duplicate_fallback_key): overrides recorded', async () => {
    const t1 = setup({ rule: NO_INV_RULE })
    modelSays(bill({ intentConfidence: 'low', invoiceNumber: undefined }))
    await invoke()
    expect(t1.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(overridesOf(t1)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: false,
    })

    resetMocks()
    const t2 = setup({
      rule: NO_INV_RULE,
      seed: [chargeMarker(`${AMT_PREFIX}475.65#2026-07-25`)],
    })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()
    // An amount+date key match is only a hint: review, never a skip (decideBooking step 5).
    expect(t2.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(t2.get(DOC_PK, 'state')?.validationErrors).toEqual([
      { field: 'intent', reason: 'possible_duplicate_fallback_key' },
    ])
    expect(overridesOf(t2)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
    })
  })
})

describe('F3 AC2: documentProfileHash', () => {
  it('5. profile present: hash = first 16 lowercase hex of SHA-256(UTF-8) of the string passed to classifyIntent', async () => {
    const table = setup({ rule: { ...RULE, documentProfile: PROFILE } })
    const spy = spyClassify()
    modelSays(bill())

    await invoke()

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][1]).toBe(PROFILE)
    const o = overridesOf(table) as Record<string, unknown>
    expect(o.documentProfileHash).toBe(sha16(PROFILE))
    expect(o.documentProfileHash).toMatch(/^[0-9a-f]{16}$/)
    expect(o).toStrictEqual({
      noInvoiceNumberApplied: false,
      invoiceNumberChanged: false,
      documentProfileHash: sha16(PROFILE),
    })
  })

  it('5b. multibyte profile is hashed over its UTF-8 bytes, exact string (no trim or normalisation)', async () => {
    const profile = `  Ünïcödé 日本語 🧾 profile\n\t trailing space `
    const table = setup({ rule: { ...RULE, documentProfile: profile } })
    modelSays(bill())
    await invoke()
    expect((overridesOf(table) as { documentProfileHash: string }).documentProfileHash).toBe(
      sha16(profile),
    )
  })

  it('5c. whitespace-only profile is a non-empty string passed to classifyIntent: hash present', async () => {
    const profile = '   '
    const table = setup({ rule: { ...RULE, documentProfile: profile } })
    const spy = spyClassify()
    modelSays(bill())
    await invoke()
    expect(spy.mock.calls[0][1]).toBe(profile)
    expect((overridesOf(table) as { documentProfileHash: string }).documentProfileHash).toBe(
      sha16(profile),
    )
  })

  it('5d. two different profiles give two different hashes; the same profile gives the same hash', async () => {
    const hashFor = async (profile: string) => {
      resetMocks()
      const t = setup({ rule: { ...RULE, documentProfile: profile } })
      modelSays(bill())
      await invoke()
      return (overridesOf(t) as { documentProfileHash: string }).documentProfileHash
    }
    const a = await hashFor('SYNTHETIC profile A')
    const b = await hashFor('SYNTHETIC profile B')
    const a2 = await hashFor('SYNTHETIC profile A')
    expect(a).not.toBe(b)
    expect(a).toBe(a2)
  })

  it.each([
    ['no profile (attribute absent)', RULE],
    ['empty-string profile', { ...RULE, documentProfile: '' }],
  ])('6. %s: no hash key at all', async (_n, rule) => {
    const table = setup({ rule })
    modelSays(bill())
    await invoke()
    const o = overridesOf(table) as Record<string, unknown>
    expect(o).toStrictEqual({ noInvoiceNumberApplied: false, invoiceNumberChanged: false })
    expect('documentProfileHash' in o).toBe(false)
  })

  it('6b. missing extracted text (model never called) with a profile: overrides present, NO hash', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    const spy = spyClassify()
    modelSays(bill())

    await invoke({ ...DETAIL, extractedTextUri: undefined })

    expect(spy).not.toHaveBeenCalled()
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0)
    const o = overridesOf(table) as Record<string, unknown>
    expect(o).toStrictEqual({ noInvoiceNumberApplied: true, invoiceNumberChanged: false })
    expect('documentProfileHash' in o).toBe(false)
  })
})

describe('F3 AC3: overrides is absent unless the intent gate ran', () => {
  it('7. vendor not found: decision exists (decidedBy), no overrides key', async () => {
    const table = setup({ rule: null })
    modelSays(bill())
    await invoke({ ...DETAIL, vendorName: 'totally-unknown-vendor' })
    expect(decisionItem(table)?.decidedBy).toMatchObject({ reasonCode: 'vendor_not_found' })
    expect(hasOverridesKey(table)).toBe(false)
  })

  it('8. non-financial document with a noInvoiceNumber + profile rule: decision exists, no overrides key, no model call', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    const spy = spyClassify()
    modelSays(bill())
    await invoke({ ...DETAIL, documentType: 'other' })
    expect(spy).not.toHaveBeenCalled()
    expect(decisionItem(table)?.decidedBy).toBeDefined()
    expect(hasOverridesKey(table)).toBe(false)
  })

  it('9. ruleVersion is never stored (deferred to E4), in any record kind', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    modelSays(bill())
    await invoke()
    expect('ruleVersion' in (overridesOf(table) as object)).toBe(false)
    expect('ruleVersion' in decisionItem(table)!).toBe(false)
    expect(JSON.stringify(decisionUpdates())).not.toContain('ruleVersion')
  })
})

describe('F3: one write, flat SET, no document or profile text', () => {
  it('10. intent, decidedBy and overrides land in the same single UpdateCommand; no undefined values', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()

    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    const names = Object.values(updates[0].ExpressionAttributeNames as Record<string, string>)
    expect(names).toEqual(expect.arrayContaining(['intent', 'decidedBy', 'overrides']))
    expect(JSON.stringify(updates[0].ExpressionAttributeValues)).not.toContain('undefined')
    const ov = Object.entries(updates[0].ExpressionAttributeValues as Record<string, unknown>).find(
      ([k]) => k === ':overrides',
    )?.[1] as Record<string, unknown>
    expect(ov).toBeDefined()
    expect(Object.values(ov).every((v) => v !== undefined && v !== null)).toBe(true)
    expect(Object.keys(ov).sort()).toEqual([
      'documentProfileHash',
      'invoiceNumberChanged',
      'noInvoiceNumberApplied',
    ])
    expect(table.get(DOC_PK, 'state')?.sk).toBe('state')
  })

  it('11. neither the profile text nor the document text appears in the overrides (only the hash)', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()
    const json = JSON.stringify(overridesOf(table))
    expect(json).not.toContain('SYNTHETIC-PROFILE-9Z4')
    expect(json).not.toContain('Amount Due')
    expect(json).not.toContain('SYNTHETIC-TEXT-7Q3')
    expect(json).toContain(sha16(PROFILE))
  })

  it('12. worst case (100k-char profile, worst-case intent): record < 8 KB, profile reduced to the 16-char hash', async () => {
    const profile = 'P'.repeat(100_000)
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: profile } })
    modelSays(
      bill({
        intentRationale: 'R'.repeat(5000),
        invoiceNumber: 'I'.repeat(200),
        referencedInvoiceNumbers: Array.from({ length: 200 }, (_, i) => `${i}-`.padEnd(200, 'x')),
      }),
    )
    await invoke()
    const item = decisionItem(table)!
    expect(
      (item['overrides' as never] as { documentProfileHash: string }).documentProfileHash,
    ).toBe(sha16(profile))
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
    expect(Buffer.byteLength(JSON.stringify(decisionUpdates()[0]))).toBeLessThan(8 * 1024)
  })
})

describe('F3: redelivery rewrites overrides as a whole', () => {
  it('13. run 1 with profile + flag (needs_input), run 2 rule has neither: no stale hash, both flags false', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    modelSays(bill({ intentConfidence: 'low', invoiceNumber: FOOTER }))
    await invoke()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
      documentProfileHash: sha16(PROFILE),
    })

    table.store.set('RULE#franz-bakery|v0', { ...RULE })
    modelSays(bill())
    await invoke()

    expect(decisionUpdates()).toHaveLength(2)
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: false,
      invoiceNumberChanged: false,
    })
    expect('documentProfileHash' in (overridesOf(table) as object)).toBe(false)
  })

  it('13b. run 1 without profile, run 2 with a new profile: hash is the new one', async () => {
    const table = setup()
    modelSays(bill({ intentConfidence: 'low' }))
    await invoke()
    expect('documentProfileHash' in (overridesOf(table) as object)).toBe(false)

    table.store.set('RULE#franz-bakery|v0', { ...RULE, documentProfile: PROFILE })
    modelSays(bill())
    await invoke()
    expect((overridesOf(table) as { documentProfileHash: string }).documentProfileHash).toBe(
      sha16(PROFILE),
    )
  })

  it('13d. redelivery after a booked run writes nothing more: overrides unchanged', async () => {
    const table = setup({ rule: { ...NO_INV_RULE, documentProfile: PROFILE } })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()
    const first = JSON.stringify(decisionItem(table))
    await invoke()
    expect(decisionUpdates()).toHaveLength(1)
    expect(JSON.stringify(decisionItem(table))).toBe(first)
  })
})

describe('F3 mandatory negatives: a failing override or hash builder never affects the booking', () => {
  const booked = async (rule: Item) => {
    const t = setup({ rule })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()
    return t
  }
  const RULE_FULL: Item = { ...NO_INV_RULE, documentProfile: PROFILE }

  it('14. override builder throws: same POST, marker, state, events as the success run; no rejection; at most one WARN with errorName only', async () => {
    const ok = await booked(RULE_FULL)
    const a = runFingerprint(ok)
    expect(overridesOf(ok)).toBeDefined() // the success run really records overrides
    expect(a.posts).toBe(1)
    expect(obsFailureLogs()).toHaveLength(0)

    resetMocks()
    const failTable = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    const spy = jest
      .spyOn(decisionRecordModule as never, 'toOverrideTrace')
      .mockImplementation(() => {
        throw new TypeError('override boom SYNTHETIC-TEXT')
      })

    await expect(invoke()).resolves.toBeUndefined()

    expect(spy).toHaveBeenCalled() // the real handler reached the mocked export
    expect(runFingerprint(failTable)).toEqual(a)
    expect(obsFailureLogs().length).toBeLessThanOrEqual(1)
    for (const l of obsFailureLogs())
      expect(l).toEqual(['Observability write failed', { errorName: 'TypeError' }])
    // whatever was or was not written, the throw text never reaches the table
    expect(JSON.stringify([...failTable.store.values()])).not.toContain('override boom')
  })

  it('15. SHA-256 (createHash) throws: booking identical to the success run; no rejection', async () => {
    const ok = await booked(RULE_FULL)
    const a = runFingerprint(ok)
    expect(a.posts).toBe(1)
    expect((overridesOf(ok) as { documentProfileHash?: string }).documentProfileHash).toBe(
      sha16(PROFILE),
    )

    resetMocks()
    const failTable = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    const spy = jest
      .spyOn(require('node:crypto') as typeof import('node:crypto'), 'createHash')
      .mockImplementation(() => {
        throw new RangeError('hash boom')
      })

    await expect(invoke()).resolves.toBeUndefined()

    expect(spy).toHaveBeenCalled() // the hash path was exercised by the real handler
    expect(runFingerprint(failTable)).toEqual(a)
    expect(failTable.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(obsFailureLogs().length).toBeLessThanOrEqual(1)
    for (const l of obsFailureLogs())
      expect(l).toEqual(['Observability write failed', { errorName: 'RangeError' }])
  })

  it('16. the decision write rejects (DynamoDB): booking identical, one WARN', async () => {
    const ok = await booked(RULE_FULL)
    const a = runFingerprint(ok)

    resetMocks()
    const failTable = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(
      Object.assign(new Error('boom SYNTHETIC-TEXT'), {
        name: 'ProvisionedThroughputExceededException',
      }),
    )

    await expect(invoke()).resolves.toBeUndefined()
    expect(failTable.get(DOC_PK, 'decision')).toBeUndefined()
    expect(runFingerprint(failTable)).toEqual(a)
    expect(obsFailureLogs()).toHaveLength(1)
  })
})
