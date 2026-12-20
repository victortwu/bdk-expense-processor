/**
 * END-TO-END EVAL, REAL PATH, QBO STUBBED (REQ-OBS-8, issue #23).
 *
 * Every EVAL_CASES case is driven through the REAL event-handler SQS entry point:
 *   Parsely detail -> getVendorRule(vendorName) via the production ruleKey slug -> rule item in an
 *   in-memory table -> REAL classifyIntent + parseIntentResponse (Bedrock stubbed at the client with
 *   the fixture's modelOutput) -> REAL decideBooking -> book / skip / review.
 * The observed outcome is derived from what the handler did (QBO POST count, DOC# state, CHARGE#
 * marker), never from a mirror of its logic.
 *
 * The rule item is seeded at the key the FIXTURE declares (`rule.ruleId`), not at ruleKey(vendorName).
 * The handler then has to find it with its own lookup. That is the check that would have caught the
 * Restaurant Depot rule-lookup bug (vendor slug vs free text): an eval that injects the profile
 * directly cannot see it.
 *
 * Safety: DynamoDB, S3, EventBridge, Bedrock and QBO (global.fetch) are all stubbed; any fetch to a
 * host other than the two stub hosts throws, and every test asserts no such request was attempted.
 * All text is synthetic.
 *
 * Optional real-Bedrock mode: see the gated block at the bottom of this file.
 */
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import {
  DETAIL,
  FakeTable,
  Item,
  bedrockMock,
  fetchCalls,
  installHarnessHooks,
  invoke,
  purchasePosts,
  s3Mock,
  setup,
  InvokeModelCommand,
} from '../helpers/handlerHarness'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { EVAL_CASES } from './fixtures/cases'
import type { EvalCase } from './fixtures/types'

installHarnessHooks()

const STUB_HOSTS = ['https://qbo-service.test', 'https://cognito.test']

type Observed = { action: string; reason?: string }
interface CaseResult {
  id: string
  vendor: string
  expected: Observed
  observed: Observed
  posts: number
  badHosts: string[]
  match: boolean
}

const money = (n: number) => `$${n.toFixed(2)}`
const docIdOf = (c: EvalCase) => `EVAL-${c.id}`

/** The rule item as it would be stored, at the key the fixture declares. */
const ruleItem = (c: EvalCase, pkOverride?: string): Item => ({
  pk: pkOverride ?? c.rule.ruleId,
  sk: 'v0',
  ruleType: c.rule.ruleType,
  config: c.rule.ruleType === 'amount_range' ? { min: 1, max: 100000 } : {},
  // The fixture's vendorId doubles as the rule's QBO vendor id (it is what charge keys are built on).
  qboVendorRef: { value: c.vendorId, name: c.vendorName },
  defaultExpenseAccountRef: { value: '80', name: 'Cost of Goods Sold' },
  autoSubmit: true,
  ...(c.rule.noInvoiceNumber ? { noInvoiceNumber: true } : {}),
  ...(c.rule.documentProfile ? { documentProfile: c.rule.documentProfile } : {}),
})

const detailOf = (c: EvalCase): Record<string, unknown> => ({
  ...DETAIL,
  documentId: docIdOf(c),
  documentType: 'financial',
  subType: 'invoice',
  vendorName: c.vendorName,
  vendorDisplay: c.vendorName,
  documentDate: c.documentDate,
  amounts: [money(c.storedAmount)],
  extractedTextUri: `s3://eval-bucket/${c.id}/extracted.txt`,
  originalUri: undefined,
})

/** Stub Bedrock: the intent call gets the fixture output; the line-item extraction call (catalog_reconcile) a plain total. */
const stubBedrock = (c: EvalCase) => {
  const intent = typeof c.modelOutput === 'string' ? c.modelOutput : JSON.stringify(c.modelOutput)
  const extraction = JSON.stringify({
    grandTotal: c.storedAmount,
    tax: 0,
    deliveryFee: 0,
    nonFoodItems: [],
  })
  bedrockMock.on(InvokeModelCommand).callsFake((input: { body: string }) => {
    const isIntent = 'system' in JSON.parse(input.body)
    const text = isIntent ? intent : extraction
    return {
      body: new TextEncoder().encode(
        JSON.stringify({ output: { message: { content: [{ text }] } } }),
      ),
    }
  })
}

/** What the handler actually did, read from the table and the QBO stub. */
const observe = (table: FakeTable, docId: string): Observed => {
  const state = table.get(`DOC#${docId}`, 'state') as Item | undefined
  if (!state) return { action: 'no_state' }
  const status = String(state.status)
  const failure = String(state.failureReason ?? '')
  const errs = (state.validationErrors as { field: string; reason: string }[] | undefined) ?? []
  if (status === 'submitted') {
    return purchasePosts() === 1
      ? { action: 'book' }
      : { action: `submitted_posts_${purchasePosts()}` }
  }
  if (status === 'skipped') {
    if (failure.startsWith('Duplicate of QBO purchase')) return { action: 'skip_duplicate' }
    const m = failure.match(/^Informational \((.+)\)/)
    if (m) return { action: 'informational', reason: m[1] }
    return { action: 'skipped_other', reason: failure }
  }
  if (status === 'needs_input') {
    const intentErr = errs.find((e) => e.field === 'intent')
    if (intentErr) return { action: 'needs_review', reason: intentErr.reason }
    return { action: `needs_input:${state.needsInputType}`, reason: errs[0]?.reason }
  }
  return { action: `status_${status}`, reason: failure || errs[0]?.reason }
}

/** Run one case through the real handler. `ruleKeyOverride` seeds the rule under a different key. */
export const runCase = async (
  c: EvalCase,
  ruleKeyOverride?: string,
  realModel = false,
): Promise<CaseResult> => {
  // Fresh stubs per case (the harness hook only resets between tests).
  s3Mock.reset()
  if (!realModel) {
    bedrockMock.reset()
    stubBedrock(c)
  }
  const table = setup({
    rule: ruleItem(c, ruleKeyOverride),
    seed: (c.bookedChargeKeys ?? []).map((k) => ({
      pk: k,
      sk: 'marker',
      qboPurchaseId: 'SYN-PRIOR-PURCHASE',
    })),
    text: c.extractedText,
  })
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToString: async () => c.extractedText },
  } as never)
  fetchCalls.length = 0

  await invoke(detailOf(c))

  const observed = observe(table, docIdOf(c))
  const expected: Observed = { action: c.expected.action, reason: c.expected.reason }
  const badHosts = fetchCalls
    .map((f) => f.url)
    .filter((u) => !STUB_HOSTS.some((h) => u.startsWith(h)))
  const posts = purchasePosts()
  return {
    id: c.id,
    vendor: c.vendorName,
    expected,
    observed,
    posts,
    badHosts,
    match:
      observed.action === expected.action &&
      (expected.reason === undefined || observed.reason === expected.reason) &&
      posts === (expected.action === 'book' ? 1 : 0) &&
      badHosts.length === 0,
  }
}

/** Per-vendor roll-up of case results. */
export const vendorReport = (results: CaseResult[]) => {
  const out: Record<
    string,
    { cases: number; booked: number; skipped: number; review: number; mismatches: number }
  > = {}
  for (const r of results) {
    const v = (out[r.vendor] ??= { cases: 0, booked: 0, skipped: 0, review: 0, mismatches: 0 })
    v.cases++
    if (r.observed.action === 'book') v.booked++
    else if (r.observed.action === 'skip_duplicate' || r.observed.action === 'informational')
      v.skipped++
    else v.review++
    if (!r.match) v.mismatches++
  }
  return out
}

const describeMismatches = (rs: CaseResult[]) =>
  rs
    .filter((r) => !r.match)
    .map(
      (r) =>
        `${r.id}: expected ${JSON.stringify(r.expected)} observed ${JSON.stringify(r.observed)} posts=${r.posts}${
          r.badHosts.length ? ` BAD HOSTS ${r.badHosts.join(',')}` : ''
        }`,
    )

describe('e2e eval: real handler, real rule lookup, QBO stubbed', () => {
  const results: CaseResult[] = []

  it.each(EVAL_CASES.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    const r = await runCase(c)
    results.push(r)
    expect(r.badHosts).toEqual([])
    expect(describeMismatches([r])).toEqual([])
  })

  afterAll(() => {
    // One JSON line per vendor.
    // eslint-disable-next-line no-console
    console.log(`E2E EVAL PER-VENDOR ${JSON.stringify(vendorReport(results))}`)
  })

  it('per-vendor report has zero mismatches', async () => {
    const all: CaseResult[] = []
    for (const c of EVAL_CASES) all.push(await runCase(c))
    const report = vendorReport(all)
    expect(Object.values(report).reduce((n, v) => n + v.mismatches, 0)).toBe(0)
    expect(Object.values(report).reduce((n, v) => n + v.cases, 0)).toBe(EVAL_CASES.length)
  }, 60000)
})

describe('e2e eval can fail (negative real-path case)', () => {
  const rd = EVAL_CASES.find(
    (c) => c.id === 'restaurant-depot-multiline-positive-total',
  ) as EvalCase

  it('rule stored under a non-slug key (the old bug shape): handler misses it, falls to new_vendor, eval reports a mismatch', async () => {
    const r = await runCase(rd, `RULE#${rd.vendorName}`) // 'RULE#Restaurant Depot', not the slug
    expect(r.match).toBe(false)
    expect(r.observed.action).toBe('needs_input:new_vendor')
    expect(r.posts).toBe(0)
    const report = vendorReport([r])
    expect(report['Restaurant Depot'].mismatches).toBe(1)
    expect(describeMismatches([r])[0]).toContain('restaurant-depot-multiline-positive-total')
  })

  it('the same case with the rule at the declared slug key matches', async () => {
    expect((await runCase(rd)).match).toBe(true)
  })
})

// ── Optional real-Bedrock mode ───────────────────────────────────────────────────────────────
// OFF by default and skipped in CI. Needs EVAL_REAL_BEDROCK=1 and EVAL_FIXTURE_DIR, a PRIVATE
// directory (outside every repo) holding `{caseId}.txt` real document texts. Only the model call is
// real; DynamoDB, S3, EventBridge and QBO stay stubbed, and QBO is never called.
// MUST run with BETA account credentials only, never Prod. Never commit the fixture directory.
const REAL = process.env.EVAL_REAL_BEDROCK === '1' && !!process.env.EVAL_FIXTURE_DIR
const realDescribe = REAL && !process.env.CI ? describe : describe.skip

realDescribe('e2e eval: REAL Bedrock (Beta credentials only; never QBO)', () => {
  it('refuses Prod-looking credentials', () => {
    expect(`${process.env.AWS_PROFILE ?? ''}`).not.toMatch(/prod/i)
  })

  it('model-driven outcomes match labels, per vendor', async () => {
    const dir = process.env.EVAL_FIXTURE_DIR as string
    const all: CaseResult[] = []
    for (const c of EVAL_CASES) {
      const file = join(dir, `${c.id}.txt`)
      if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf-8')
      bedrockMock.restore() // hand the model call back to the real Bedrock client
      all.push(await runCase({ ...c, extractedText: text }, undefined, true))
    }
    // eslint-disable-next-line no-console
    console.log(`E2E EVAL REAL-BEDROCK PER-VENDOR ${JSON.stringify(vendorReport(all))}`)
    expect(describeMismatches(all)).toEqual([])
  }, 300000)
})
