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
 * Export names ASSUMED (only for the throwing-builder negatives 14/15): `toOverrideTrace` and
 * `toDecisionRecord` on lambdas/shared/expense/decisionRecord. BRITTLE: the spies work only because
 * ts-jest emits CommonJS, where an in-module call goes through `exports.<name>`; a rename or a switch to
 * ESM output breaks them. They fail loudly (the spy-called assertions), never silently pass.
 * Everything else goes through the handler.
 */
import { createHash } from 'node:crypto'
import * as decisionRecordModule from '../../lambdas/shared/expense/decisionRecord'
import { logger } from '../../lambdas/shared/utils/logger'
import { fallbackChargeKey } from '../../lambdas/shared/keys'
import { parseAmount } from '../../lambdas/shared/utils/parseAmount'
import * as classifyIntentModule from '../../lambdas/event-handler/intent/classifyIntent'
import {
  BILL_TEXT,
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
  nonDecisionSequence,
  commandCounts,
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
const PROFILE_MARKER = 'SYNTHETIC-PROFILE-9Z4'
const FOOTER = 'FOOTER-777'
/** A vendor whose pages carry no invoice number, plus a repeating footer code the model mistakes for one. */
const NO_INV_RULE: Item = { ...RULE, noInvoiceNumber: true }
const RULE_FULL: Item = { ...NO_INV_RULE, documentProfile: PROFILE }
const RULE_STORE_KEY = `${RULE.pk}|${RULE.sk}`
const AMT_PREFIX = `CHARGE#${VENDOR_ID}#AMT#`
/** The amount+date fallback key of DETAIL, derived from DETAIL (not hard-coded). */
const DETAIL_AMT_KEY = fallbackChargeKey(
  VENDOR_ID,
  parseAmount(DETAIL.amounts[0]),
  DETAIL.documentDate as string,
)

type Overrides = {
  noInvoiceNumberApplied: boolean
  invoiceNumberChanged: boolean
  documentProfileHash?: string
}
const overridesOf = (table: FakeTable) =>
  decisionItem(table)?.['overrides'] as Overrides | undefined
const hashOf = (table: FakeTable) => overridesOf(table)?.documentProfileHash
const hasOverridesKey = (table: FakeTable) =>
  !!decisionItem(table) && 'overrides' in decisionItem(table)!
const markers = (table: FakeTable) => [...table.store.keys()].filter((k) => k.endsWith('|marker'))
/** Every logger call of the run (all four levels), serialised. */
const allLogs = () =>
  JSON.stringify(
    (['debug', 'info', 'warn', 'error'] as const).map((l) => jest.spyOn(logger, l).mock.calls),
  )
/** True when no value anywhere in `v` is undefined (JSON.stringify would hide it). */
const hasUndefined = (v: unknown): boolean =>
  v === undefined ||
  (typeof v === 'object' && v !== null && Object.values(v).some((x) => hasUndefined(x)))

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

  it.each([
    [
      '2. noInvoiceNumber rule, model returned NO number: applied true, changed false',
      NO_INV_RULE,
      { invoiceNumber: undefined, referencedInvoiceNumbers: [] },
      'submitted',
      { noInvoiceNumberApplied: true, invoiceNumberChanged: false },
    ],
    [
      '2b. noInvoiceNumber rule, model returned only referenced numbers: changed true',
      NO_INV_RULE,
      { invoiceNumber: undefined, referencedInvoiceNumbers: ['REF-9'] },
      undefined,
      { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
    ],
    [
      '2c. noInvoiceNumber rule, model returned an invoice number AND references: changed true',
      NO_INV_RULE,
      { invoiceNumber: FOOTER, referencedInvoiceNumbers: ['REF-9', 'REF-10'] },
      undefined,
      { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
    ],
    [
      '3b. flag absent and the model returned no number: both false',
      RULE,
      { invoiceNumber: undefined },
      undefined,
      { noInvoiceNumberApplied: false, invoiceNumberChanged: false },
    ],
    [
      '4. the gate ran but did not book (reminder, noInvoiceNumber rule): overrides still recorded',
      NO_INV_RULE,
      { financialIntent: 'reminder', invoiceNumber: FOOTER },
      'skipped',
      { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
    ],
  ])('%s', async (_name, rule, model, status, expected) => {
    const table = setup({ rule })
    modelSays(bill(model))

    await invoke()

    if (status) expect(table.get(DOC_PK, 'state')?.status).toBe(status)
    expect(overridesOf(table)).toStrictEqual(expected)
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

  it.each([
    [
      '4b-i. gate needs_review (low confidence)',
      [] as Item[],
      { intentConfidence: 'low', invoiceNumber: undefined },
      [],
      { noInvoiceNumberApplied: true, invoiceNumberChanged: false },
    ],
    [
      '4b-ii. fallback AMT-key match (review, possible_duplicate_fallback_key; a hint, never a skip, decideBooking step 5)',
      [chargeMarker(DETAIL_AMT_KEY)],
      { invoiceNumber: FOOTER },
      [{ field: 'intent', reason: 'possible_duplicate_fallback_key' }],
      { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
    ],
  ])('%s: overrides recorded', async (_n, seed, model, validationErrors, expected) => {
    const table = setup({ rule: NO_INV_RULE, seed })
    modelSays(bill(model))

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    if (validationErrors.length) {
      expect(table.get(DOC_PK, 'state')?.validationErrors).toEqual(validationErrors)
    }
    expect(overridesOf(table)).toStrictEqual(expected)
  })
})

describe('F3 AC1: malformed or failed model on a noInvoiceNumber + profile rule', () => {
  it('A. model returns "not json": the real parser fallback goes to needs_input; overrides recorded with the hash; nothing booked', async () => {
    const table = setup({ rule: RULE_FULL })
    modelSays('not json')

    await invoke()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: false,
      documentProfileHash: sha16(PROFILE),
    })
    expect(purchasePosts()).toBe(0)
    expect(markers(table)).toEqual([])
  })

  it('B. Bedrock rejects (ThrottlingException): no decision record, the same SQS error as without F3, no profile text in logs', async () => {
    const throttled = () => Object.assign(new Error('throttled'), { name: 'ThrottlingException' })
    // runFingerprint needs a state item; a rejected model leaves none, so compare the raw effects.
    const observed = (t: FakeTable) => ({
      seq: nonDecisionSequence(),
      counts: commandCounts(),
      keys: [...t.store.keys()].sort(),
    })
    const run = async (rule: Item) => {
      const t = setup({ rule })
      bedrockMock.on(InvokeModelCommand).rejects(throttled())
      const error = await invoke().then(
        () => undefined,
        (e: Error) => e,
      )
      return { t, error }
    }

    const base = await run(RULE)
    const baseFp = observed(base.t)
    expect(base.error?.name).toBe('ThrottlingException')
    resetMocks()
    const f3 = await run(RULE_FULL)

    expect(f3.error?.name).toBe(base.error?.name)
    expect(f3.error?.message).toBe(base.error?.message)
    expect(decisionItem(f3.t)).toBeUndefined()
    expect(decisionUpdates()).toHaveLength(0)
    expect(observed(f3.t)).toEqual(baseFp)
    expect(purchasePosts()).toBe(0)
    const logs = allLogs()
    for (const secret of [PROFILE, PROFILE_MARKER, BILL_TEXT]) expect(logs).not.toContain(secret)
  })

  it('C. model returns invoiceNumber "N/A" (cleaned to undefined by the real parser) with the override on: invoiceNumberChanged false', async () => {
    const table = setup({ rule: NO_INV_RULE })
    modelSays(bill({ invoiceNumber: 'N/A', referencedInvoiceNumbers: [] }))

    await invoke()

    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: false,
    })
    expect(decisionItem(table)?.intent).not.toHaveProperty('invoiceNumber')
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
    expect(hashOf(table)).toBe(sha16(PROFILE))
    expect(hashOf(table)).toMatch(/^[0-9a-f]{16}$/)
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: false,
      invoiceNumberChanged: false,
      documentProfileHash: sha16(PROFILE),
    })
  })

  it.each([
    [
      '5b. multibyte profile: hashed over its UTF-8 bytes, exact string (no trim or normalisation)',
      `  Ünïcödé 日本語 🧾 profile\n\t trailing space `,
    ],
    [
      '5c. whitespace-only profile is a non-empty string passed to classifyIntent: hash present',
      '   ',
    ],
  ])('%s', async (_n, profile) => {
    const table = setup({ rule: { ...RULE, documentProfile: profile } })
    const spy = spyClassify()
    modelSays(bill())

    await invoke()

    expect(spy.mock.calls[0][1]).toBe(profile)
    expect(hashOf(table)).toBe(sha16(profile))
  })

  it('5d. two different profiles give two different hashes; the same profile gives the same hash', async () => {
    const hashFor = async (profile: string) => {
      resetMocks()
      const t = setup({ rule: { ...RULE, documentProfile: profile } })
      modelSays(bill())
      await invoke()
      return hashOf(t)
    }
    const a = await hashFor('SYNTHETIC profile A')
    const b = await hashFor('SYNTHETIC profile B')
    const a2 = await hashFor('SYNTHETIC profile A')
    expect(a).toBeDefined()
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
    const o = overridesOf(table)!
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
    const o = overridesOf(table)!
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
    const table = setup({ rule: RULE_FULL })
    const spy = spyClassify()
    modelSays(bill())
    await invoke({ ...DETAIL, documentType: 'other' })
    expect(spy).not.toHaveBeenCalled()
    expect(decisionItem(table)?.decidedBy).toBeDefined()
    expect(hasOverridesKey(table)).toBe(false)
  })

  it('9. ruleVersion is never stored (deferred to E4), in any record kind', async () => {
    const table = setup({ rule: RULE_FULL })
    modelSays(bill())
    await invoke()
    expect('ruleVersion' in overridesOf(table)!).toBe(false)
    expect('ruleVersion' in decisionItem(table)!).toBe(false)
    expect(JSON.stringify(decisionUpdates())).not.toContain('ruleVersion')
  })
})

describe('F3 AC3: stale and pre-F3 decision items (spec D3: flat SET, never REMOVE)', () => {
  const stale = {
    pk: DOC_PK,
    sk: 'decision',
    documentId: DETAIL.documentId,
    tenantId: 'bdk',
    recordedAt: '2026-01-01T00:00:00.000Z',
  }

  it('a. overrides from an earlier run survive a redelivery that stops before the gate (vendor not found)', async () => {
    const earlier = {
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true,
      documentProfileHash: 'aaaaaaaaaaaaaaaa',
    }
    const table = setup({ rule: null, seed: [{ ...stale, overrides: earlier }] })
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'totally-unknown-vendor' })

    expect(decisionUpdates()).toHaveLength(1)
    expect(decisionUpdates()[0].UpdateExpression).not.toMatch(/REMOVE/)
    expect(decisionItem(table)?.decidedBy).toMatchObject({ reasonCode: 'vendor_not_found' }) // this run wrote
    expect(overridesOf(table)).toStrictEqual(earlier)
  })

  it('b. a pre-F3 item (intent + decidedBy, no overrides) gains overrides; foreign fields stay', async () => {
    const table = setup({
      rule: RULE_FULL,
      seed: [
        {
          ...stale,
          intent: { financialIntent: 'unknown', source: 'model' },
          decidedBy: { stage: 'intent', action: 'review', reasonCode: 'other' },
          reviewedBy: 'SYNTHETIC-human',
        },
      ],
    })
    modelSays(bill())

    await invoke()

    const item = decisionItem(table)!
    expect(overridesOf(table)).toStrictEqual({
      noInvoiceNumberApplied: true,
      invoiceNumberChanged: true, // default bill() carries INV-1001, which the override drops
      documentProfileHash: sha16(PROFILE),
    })
    expect(item.reviewedBy).toBe('SYNTHETIC-human')
    expect(item.documentId).toBe(DETAIL.documentId)
    expect(item.intent).toMatchObject({ financialIntent: 'bill' })
    expect(item.decidedBy).toMatchObject({ reasonCode: 'bill' })
  })
})

describe('F3: one write, flat SET, no document or profile text', () => {
  it('10. intent, decidedBy and overrides land in the same single UpdateCommand; no undefined values', async () => {
    const table = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()

    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    const names = Object.values(updates[0].ExpressionAttributeNames as Record<string, string>)
    expect(names).toEqual(expect.arrayContaining(['intent', 'decidedBy', 'overrides']))
    // deep walk: JSON.stringify would silently drop undefined, so it cannot prove their absence
    expect(hasUndefined(updates[0].ExpressionAttributeValues)).toBe(false)
    const ov = (updates[0].ExpressionAttributeValues as Record<string, unknown>)[
      ':overrides'
    ] as Record<string, unknown>
    expect(ov).toBeDefined()
    expect(Object.values(ov).every((v) => v !== null)).toBe(true)
    expect(Object.keys(ov).sort()).toEqual([
      'documentProfileHash',
      'invoiceNumberChanged',
      'noInvoiceNumberApplied',
    ])
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
  })

  it('11. no raw profile or document text is persisted or logged anywhere (only the hash)', async () => {
    const table = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()

    // everything this run persisted, except the vendor rule itself (which legitimately holds the profile)
    const persisted = [...table.store.entries()]
      .filter(([k]) => k !== RULE_STORE_KEY)
      .map(([, v]) => v)
    const surfaces = {
      decisionItem: JSON.stringify(decisionItem(table)),
      decisionUpdates: JSON.stringify(decisionUpdates()),
      otherPersistedItems: JSON.stringify(persisted),
      logs: allLogs(),
    }
    for (const [where, text] of Object.entries(surfaces)) {
      for (const secret of [
        PROFILE,
        PROFILE_MARKER,
        'Amount Due',
        BILL_TEXT,
        'SYNTHETIC-TEXT-7Q3',
      ]) {
        expect({ where, leaks: text.includes(secret) }).toEqual({ where, leaks: false })
      }
    }
    expect(JSON.stringify(overridesOf(table))).toContain(sha16(PROFILE))
    expect(surfaces.logs).toContain('Intent decision') // the log spies really captured the run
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
    expect(hashOf(table)).toBe(sha16(profile))
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
    expect(Buffer.byteLength(JSON.stringify(decisionUpdates()[0]))).toBeLessThan(8 * 1024)
  })
})

describe('F3: redelivery rewrites overrides as a whole', () => {
  it.each([
    [
      '13. run 1 profile + flag (needs_input), run 2 rule has neither: no stale hash, both flags false',
      RULE_FULL,
      { intentConfidence: 'low', invoiceNumber: FOOTER },
      { ...RULE },
      {
        noInvoiceNumberApplied: true,
        invoiceNumberChanged: true,
        documentProfileHash: sha16(PROFILE),
      },
      { noInvoiceNumberApplied: false, invoiceNumberChanged: false },
    ],
    [
      '13b. run 1 without profile, run 2 with a new profile: hash is the new one',
      RULE,
      { intentConfidence: 'low' },
      { ...RULE, documentProfile: PROFILE },
      { noInvoiceNumberApplied: false, invoiceNumberChanged: false },
      {
        noInvoiceNumberApplied: false,
        invoiceNumberChanged: false,
        documentProfileHash: sha16(PROFILE),
      },
    ],
  ])('%s', async (_n, rule1, model1, rule2, expected1, expected2) => {
    const table = setup({ rule: rule1 })
    modelSays(bill(model1))
    await invoke()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(overridesOf(table)).toStrictEqual(expected1)

    table.store.set(RULE_STORE_KEY, rule2)
    modelSays(bill())
    await invoke()

    expect(decisionUpdates()).toHaveLength(2)
    expect(overridesOf(table)).toStrictEqual(expected2)
    expect('documentProfileHash' in overridesOf(table)!).toBe('documentProfileHash' in expected2)
  })

  it('13d. redelivery after a booked run writes nothing more (one POST, one decision write, item unchanged)', async () => {
    // Overlaps the F1/F2 redelivery tests for the decision item; kept because it also pins overrides
    // and now asserts the booking side (no second POST), which makes it a distinct F3 check.
    const table = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    await invoke()
    const first = JSON.stringify(decisionItem(table))
    await invoke()
    expect(purchasePosts()).toBe(1)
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

  /**
   * ACCEPTED BEHAVIOUR: toDecisionRecord builds the whole record in one call, so when the override or hash
   * builder throws, the WHOLE decision record (intent, decidedBy, overrides) is dropped, not just
   * `overrides`. That is all-or-nothing and additive-safe: the booking is untouched and exactly one WARN
   * is logged. Splitting it so intent/decidedBy survive would be a design change, not a test fix.
   */
  it('14. override builder throws: same POST, marker, state, events as the success run; no rejection; no decision item; exactly one WARN with errorName only', async () => {
    const ok = await booked(RULE_FULL)
    const a = runFingerprint(ok)
    expect(overridesOf(ok)).toBeDefined() // the success run really records overrides
    expect(a.posts).toBe(1)
    expect(obsFailureLogs()).toHaveLength(0)

    resetMocks()
    const failTable = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    const spy = jest.spyOn(decisionRecordModule, 'toOverrideTrace').mockImplementation(() => {
      throw new TypeError('override boom SYNTHETIC-TEXT')
    })

    await expect(invoke()).resolves.toBeUndefined()

    // reached through the decision record path: called once, with the trace the handler built
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0].overrideInputs).toEqual({
      noInvoiceNumber: true,
      documentProfile: PROFILE,
    })
    expect(runFingerprint(failTable)).toEqual(a)
    expect(decisionItem(failTable)).toBeUndefined() // all-or-nothing, see above
    expect(decisionUpdates()).toHaveLength(0)
    expect(obsFailureLogs()).toEqual([['Observability write failed', { errorName: 'TypeError' }]])
    // the throw text never reaches the table or the logs
    expect(JSON.stringify([...failTable.store.values()])).not.toContain('override boom')
    expect(allLogs()).not.toContain('override boom')
  })

  it('15. SHA-256 (createHash) throws inside toOverrideTrace: booking identical; no rejection; no decision item (all-or-nothing); exactly one WARN', async () => {
    const ok = await booked(RULE_FULL)
    const a = runFingerprint(ok)
    expect(a.posts).toBe(1)
    expect(hashOf(ok)).toBe(sha16(PROFILE))

    resetMocks()
    const failTable = setup({ rule: RULE_FULL })
    modelSays(bill({ invoiceNumber: FOOTER }))
    const real = createHash
    const cryptoModule = require('node:crypto') as typeof import('node:crypto')
    // Throw only for the call made from the decision record module; leave every other caller alone.
    const hashSpy = jest.spyOn(cryptoModule, 'createHash').mockImplementation(((
      ...args: Parameters<typeof createHash>
    ) => {
      if (new Error().stack?.includes('shared/expense/decisionRecord'))
        throw new RangeError('hash boom')
      return real(...args)
    }) as typeof createHash)
    const traceSpy = jest.spyOn(decisionRecordModule, 'toOverrideTrace')

    await expect(invoke()).resolves.toBeUndefined()

    expect(traceSpy).toHaveBeenCalledTimes(1) // the hash was reached via the decision record path
    expect(hashSpy.mock.results.filter((r) => r.type === 'throw')).toHaveLength(1)
    expect(traceSpy.mock.results[0].type).toBe('throw')
    expect(runFingerprint(failTable)).toEqual(a)
    expect(failTable.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(decisionItem(failTable)).toBeUndefined() // all-or-nothing, see test 14
    expect(obsFailureLogs()).toEqual([['Observability write failed', { errorName: 'RangeError' }]])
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
