/**
 * INTENT + INVOICE-NUMBER EVAL SET, DETERMINISTIC HALF (REQ-OBS-7, issue #22).
 *
 * (a) validates the synthetic manifest (test/eval/fixtures/cases.ts) and
 * (b) checks every case's labels against the REAL parseIntentResponse + hasNegativeTotal +
 *     decideBooking, fed the stubbed model output and the rule override.
 * The real-Bedrock half is F8. No network, no AWS, no QBO.
 *
 * RED STATE: test/eval/fixtures/cases.ts does not exist yet. The green step is to write it
 * (`export const EVAL_CASES: EvalCase[]`, header comment "SYNTHETIC") with at least the case ids
 * in REQUIRED_CASE_IDS.
 *
 * Drift note: the rule override and negative-Total handling live in the unexported runIntentGate
 * (lambdas/event-handler/index.ts). `applyPipeline` below mirrors them; F8 covers the handler itself.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseIntentResponse } from '../../lambdas/event-handler/intent/classifyIntent'
import { decideBooking } from '../../lambdas/event-handler/intent/decideBooking'
import { hasNegativeTotal } from '../../lambdas/event-handler/intent/hasNegativeTotal'
import { chargeKey, hasRuleKey, ruleKey } from '../../lambdas/shared/keys'
import type { EvalCase, HardCase } from './fixtures/types'

/** Exact ids the green worker must provide, and the hard case each one covers. */
export const REQUIRED_CASE_IDS: Record<string, HardCase[]> = {
  // CenturyLink: rule has noInvoiceNumber; footer code repeats on every email; model returns it.
  'centurylink-footer-code-bill': ['repeating-footer-code'],
  // Liberty Mutual: autopay-scheduled reminder, never books.
  'liberty-mutual-autopay-reminder': ['autopay-reminder'],
  // Restaurant Depot: multi-line receipt with a positive printed Total (books).
  'restaurant-depot-multiline-positive-total': ['multiline-receipt-positive-total'],
  // Restaurant Depot: multi-line credit/return with a negative printed Total (review).
  'restaurant-depot-multiline-negative-total': ['multiline-receipt-negative-total'],
  // Same bill appears twice in one text (email body + attachment). Neutral vendor.
  'neutral-email-body-attachment-duplicate': ['email-body-attachment-duplicate'],
  // Model repeats the bill's own invoice number in referencedInvoiceNumbers. Neutral vendor.
  'neutral-own-number-in-references': ['own-number-in-references'],
  // Coverage of the remaining lifecycle labels (receipt, statement). Neutral vendor.
  'neutral-receipt-for-booked-bill': [],
  'neutral-statement': [],
}

const ALL_HARD_CASES: HardCase[] = [
  'repeating-footer-code',
  'autopay-reminder',
  'multiline-receipt-positive-total',
  'multiline-receipt-negative-total',
  'email-body-attachment-duplicate',
  'own-number-in-references',
]
const LABELS = ['bill', 'reminder', 'receipt', 'statement'] as const

const CASES_FILE = join(__dirname, 'fixtures', 'cases.ts')

let cases: EvalCase[] = []
let loadError: unknown
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  cases = (require('./fixtures/cases') as { EVAL_CASES: EvalCase[] }).EVAL_CASES
} catch (e) {
  loadError = e
}

const modelText = (c: EvalCase): string =>
  typeof c.modelOutput === 'string' ? c.modelOutput : JSON.stringify(c.modelOutput)

/** Mirror of runIntentGate: classify (parse), apply noInvoiceNumber, negative Total, decide. */
const applyPipeline = (c: EvalCase) => {
  const classified = parseIntentResponse(modelText(c))
  const intent = c.rule.noInvoiceNumber
    ? { ...classified, invoiceNumber: undefined, referencedInvoiceNumbers: [] }
    : classified
  const amount = hasNegativeTotal(c.extractedText) ? -Math.abs(c.storedAmount) : c.storedAmount
  const booked = new Set(c.bookedChargeKeys ?? [])
  const outcome = decideBooking({
    intent: intent.financialIntent,
    intentConfidence: intent.intentConfidence,
    vendorId: c.vendorId,
    invoiceNumber: intent.invoiceNumber,
    referencedInvoiceNumbers: intent.referencedInvoiceNumbers,
    amount,
    documentDate: c.documentDate,
    lookupCharge: (k) => (booked.has(k) ? { qboPurchaseId: 'synthetic-purchase' } : undefined),
    confidenceFloor: 'medium',
  })
  return { classified, intent, outcome }
}

describe('eval set manifest', () => {
  it('fixture module test/eval/fixtures/cases.ts loads and exports a non-empty EVAL_CASES', () => {
    if (loadError) throw loadError
    expect(Array.isArray(cases)).toBe(true)
    expect(cases.length).toBeGreaterThan(0)
  })

  it('is marked SYNTHETIC in its header comment', () => {
    const head = readFileSync(CASES_FILE, 'utf-8').slice(0, 600)
    expect(head).toMatch(/^\s*\/\*\*?[\s\S]*SYNTHETIC/)
  })

  it('has unique, kebab-case ids', () => {
    const ids = cases.map((c) => c.id)
    expect(cases.length).toBeGreaterThan(0)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  })

  it('contains every required hard-case id, tagged with its hard case', () => {
    const byId = new Map(cases.map((c) => [c.id, c]))
    const missing = Object.keys(REQUIRED_CASE_IDS).filter((id) => !byId.has(id))
    expect(missing).toEqual([])
    for (const [id, tags] of Object.entries(REQUIRED_CASE_IDS)) {
      for (const t of tags) expect(byId.get(id)?.hardCases).toContain(t)
    }
  })

  it('covers every hard-case tag and every intent label (bill, reminder, receipt, statement)', () => {
    const tags = new Set(cases.flatMap((c) => c.hardCases))
    expect(ALL_HARD_CASES.filter((t) => !tags.has(t))).toEqual([])
    const labels = new Set(cases.map((c) => c.expected.financialIntent))
    expect(LABELS.filter((l) => !labels.has(l))).toEqual([])
  })

  it('uses the named vendors plus at least one neutral vendor', () => {
    const names = new Set(cases.map((c) => c.vendorName))
    for (const v of ['CenturyLink', 'Liberty Mutual', 'Restaurant Depot']) {
      expect(names).toContain(v)
    }
    expect(names.size).toBeGreaterThanOrEqual(4)
  })

  it('resolves every vendorName through the real ruleKey slug to the declared rule id', () => {
    expect(cases.length).toBeGreaterThan(0)
    for (const c of cases) {
      expect({ id: c.id, ok: hasRuleKey(c.vendorName) }).toEqual({ id: c.id, ok: true })
      expect({ id: c.id, pk: ruleKey(c.vendorName).pk }).toEqual({ id: c.id, pk: c.rule.ruleId })
    }
  })

  it('the CenturyLink case has a noInvoiceNumber rule; footer code is a real hazard without it', () => {
    const c = cases.find((x) => x.id === 'centurylink-footer-code-bill')
    expect(c?.rule.noInvoiceNumber).toBe(true)
    // The model output carries the footer code as invoiceNumber (that is the hazard being tested).
    expect(parseIntentResponse(modelText(c as EvalCase)).invoiceNumber).toBeTruthy()
    // The footer code repeats in the text.
    const code = parseIntentResponse(modelText(c as EvalCase)).invoiceNumber as string
    expect(
      ((c as EvalCase).extractedText.match(new RegExp(code, 'g')) ?? []).length,
    ).toBeGreaterThan(1)
  })

  it('the duplicate case contains the same bill twice in one text', () => {
    const c = cases.find((x) => x.id === 'neutral-email-body-attachment-duplicate')
    const n = parseIntentResponse(modelText(c as EvalCase)).invoiceNumber as string
    expect(n).toBeTruthy()
    expect(
      ((c as EvalCase).extractedText.match(new RegExp(n, 'g')) ?? []).length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('the Restaurant Depot cases are multi-line; one has a positive and one a negative printed Total', () => {
    const pos = cases.find((x) => x.id === 'restaurant-depot-multiline-positive-total')
    const neg = cases.find((x) => x.id === 'restaurant-depot-multiline-negative-total')
    for (const c of [pos, neg]) {
      expect((c?.extractedText ?? '').split('\n').length).toBeGreaterThanOrEqual(8)
    }
    expect(hasNegativeTotal(pos?.extractedText ?? '')).toBe(false)
    expect(hasNegativeTotal(neg?.extractedText ?? '')).toBe(true)
  })

  it('contains no real-looking data: no 11+ digit runs, no non-example emails', () => {
    expect(cases.length).toBeGreaterThan(0)
    const longDigits = /\d(?:[ -]?\d){10,}/ // 11+ digits, even with spaces or hyphens
    const email = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g
    for (const c of cases) {
      const blob = [c.id, c.vendorName, c.extractedText, modelText(c), c.rule.documentProfile ?? '']
        .concat(c.bookedChargeKeys ?? [])
        .join('\n')
      expect({ id: c.id, longDigits: longDigits.test(blob) }).toEqual({
        id: c.id,
        longDigits: false,
      })
      for (const m of blob.matchAll(email)) {
        expect({ id: c.id, domain: m[1] }).toEqual({
          id: c.id,
          domain: expect.stringMatching(/(^|\.)example\.(com|org|net)$/),
        })
      }
    }
  })
})

describe('labels agree with the real parseIntentResponse + decideBooking', () => {
  it('has cases to check', () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it('every case: intent, invoice number after override, action and reason match the labels', () => {
    expect(cases.length).toBeGreaterThan(0)
    const actual = cases.map((c) => {
      const { intent, outcome } = applyPipeline(c)
      return {
        id: c.id,
        financialIntent: intent.financialIntent,
        invoiceNumber: intent.invoiceNumber,
        action: outcome.action,
        reason: 'reason' in outcome ? outcome.reason : undefined,
      }
    })
    const expected = cases.map((c) => ({
      id: c.id,
      financialIntent: c.expected.financialIntent,
      invoiceNumber: c.expected.invoiceNumber,
      action: c.expected.action,
      reason: c.expected.reason,
    }))
    expect(actual).toEqual(expected)
  })

  it('no non-bill case ever books (over-booking gate)', () => {
    expect(cases.length).toBeGreaterThan(0)
    const overbooked = cases
      .filter((c) => c.expected.financialIntent !== 'bill')
      .filter((c) => applyPipeline(c).outcome.action === 'book')
      .map((c) => c.id)
    expect(overbooked).toEqual([])
  })

  it('booking keys: a noInvoiceNumber rule books on the fallback key, never on a footer code', () => {
    const c = cases.find((x) => x.id === 'centurylink-footer-code-bill') as EvalCase
    const { outcome } = applyPipeline(c)
    expect(outcome.action).toBe('book')
    if (outcome.action === 'book') expect(outcome.chargeKey).toMatch(/#AMT#/)
    // Without the override the footer code would be the identity (this is why the rule exists).
    const footer = parseIntentResponse(modelText(c)).invoiceNumber as string
    const wrongKey = chargeKey(c.vendorId, footer)
    const second = decideBooking({
      intent: 'bill',
      intentConfidence: 'high',
      vendorId: c.vendorId,
      invoiceNumber: footer,
      referencedInvoiceNumbers: [],
      amount: c.storedAmount,
      documentDate: c.documentDate,
      lookupCharge: (k) => (k === wrongKey ? { qboPurchaseId: 'p' } : undefined),
      confidenceFloor: 'medium',
    })
    expect(second.action).toBe('skip_duplicate') // a different month's bill would be wrongly skipped
  })
})
