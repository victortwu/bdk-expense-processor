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
 * host other than the two stub hosts throws, and every case asserts none was attempted (fetch calls
 * to any other host are recorded before the throw). All text is synthetic. This eval is stubs-only;
 * the model is never called for real here.
 *
 * A booked case must make exactly one POST /purchases and one POST /purchases/{id}/attachments
 * (the PDF attach path runs against a stubbed original.pdf). Any other outcome makes neither.
 */
import {
  DETAIL,
  FakeTable,
  Item,
  attachmentPosts,
  bedrockMock,
  fetchCalls,
  installHarnessHooks,
  invoke,
  purchasePostCalls,
  purchasePosts,
  s3Mock,
  setup,
  InvokeModelCommand,
} from '../helpers/handlerHarness'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { EVAL_CASES } from './fixtures/cases'
import type { EvalCase } from './fixtures/types'

installHarnessHooks()

const SEEDED_PURCHASE_ID = 'SYN-PRIOR-PURCHASE'
const STUB_HOSTS = ['https://qbo-service.test', 'https://cognito.test']

type Observed = { action: string; reason?: string }
interface CaseResult {
  id: string
  vendor: string
  expected: Observed
  observed: Observed
  posts: number
  attachments: number
  /** Line count of the QBO purchase POST body, when one was made. */
  lines?: number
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
  // The canonical detail carries its own originalUri; point it at this case's synthetic PDF.
  originalUri: `s3://eval-bucket/${c.id}/original.pdf`,
})

/** Stub Bedrock: the intent call gets the fixture output; the line-item extraction call (catalog_reconcile) a plain total. */
const stubBedrock = (c: EvalCase, modelOutput: EvalCase['modelOutput'] = c.modelOutput) => {
  const intent = typeof modelOutput === 'string' ? modelOutput : JSON.stringify(modelOutput)
  const out = c.extractionOutput ?? {
    grandTotal: c.storedAmount,
    tax: 0,
    deliveryFee: 0,
    nonFoodItems: [],
  }
  const extraction = typeof out === 'string' ? out : JSON.stringify(out)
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
    const dup = failure.match(/^Duplicate of QBO purchase (.+)$/)
    if (dup) return { action: 'skip_duplicate', reason: dup[1] }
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

/** The outcome the end-to-end run must show: the post-rules outcome if the case declares one. */
const expectedOf = (c: EvalCase): Observed & { lines?: number } => {
  const f = c.expected.final
  if (f) return { action: f.action, reason: f.reason, lines: f.lines }
  return {
    action: c.expected.action,
    // A duplicate must point at the purchase the case seeded.
    reason: c.expected.action === 'skip_duplicate' ? SEEDED_PURCHASE_ID : c.expected.reason,
  }
}

interface RunOptions {
  /** Seed the rule under this key instead of the one the fixture declares. */
  ruleKeyOverride?: string
  /** Replace the stubbed intent-call model output. */
  modelOutput?: EvalCase['modelOutput']
}

/** Run one case through the real handler. */
const runCase = async (c: EvalCase, opts: RunOptions = {}): Promise<CaseResult> => {
  // Fresh stubs per case (the harness hook only resets between tests).
  s3Mock.reset()
  bedrockMock.reset()
  stubBedrock(c, opts.modelOutput)
  const table = setup({
    rule: ruleItem(c, opts.ruleKeyOverride),
    seed: (c.bookedChargeKeys ?? []).map((k) => ({
      pk: k,
      sk: 'marker',
      qboPurchaseId: SEEDED_PURCHASE_ID,
    })),
    text: c.extractedText,
  })
  // The source PDF the attach path downloads (detail.originalUri).
  s3Mock.on(GetObjectCommand, { Key: `${c.id}/original.pdf` }).resolves({
    Body: { transformToByteArray: async () => new TextEncoder().encode('%PDF-SYNTHETIC') },
  } as never)
  fetchCalls.length = 0

  await invoke(detailOf(c))

  const observed = observe(table, docIdOf(c))
  const exp = expectedOf(c)
  const badHosts = fetchCalls
    .map((f) => f.url)
    .filter((u) => !STUB_HOSTS.some((h) => u.startsWith(h)))
  const posts = purchasePosts()
  const attachments = attachmentPosts()
  const body = purchasePostCalls()[0]?.body
  const lines = body ? (JSON.parse(body).lines as unknown[] | undefined)?.length : undefined
  const booked = exp.action === 'book'
  return {
    id: c.id,
    vendor: c.vendorName,
    expected: { action: exp.action, reason: exp.reason },
    observed,
    posts,
    attachments,
    lines,
    badHosts,
    match:
      observed.action === exp.action &&
      observed.reason === exp.reason &&
      posts === (booked ? 1 : 0) &&
      attachments === (booked ? 1 : 0) &&
      (exp.lines === undefined || lines === exp.lines) &&
      badHosts.length === 0,
  }
}

/** Per-vendor roll-up of case results. */
const vendorReport = (results: CaseResult[]) => {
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
        `${r.id}: expected ${JSON.stringify(r.expected)} observed ${JSON.stringify(r.observed)} posts=${r.posts} attachments=${r.attachments}${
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

  it('every case ran once and the per-vendor report has zero mismatches', () => {
    const report = vendorReport(results)
    // eslint-disable-next-line no-console
    console.log(`E2E EVAL PER-VENDOR ${JSON.stringify(report)}`)
    expect(results.map((r) => r.id)).toEqual(EVAL_CASES.map((c) => c.id))
    expect(Object.values(report).reduce((n, v) => n + v.cases, 0)).toBe(EVAL_CASES.length)
    expect(Object.values(report).reduce((n, v) => n + v.mismatches, 0)).toBe(0)
  })

  it('booked cases made exactly one purchase POST and one attachment POST; the rest made none', () => {
    for (const r of results) {
      const booked = r.observed.action === 'book'
      expect({ id: r.id, posts: r.posts, attachments: r.attachments }).toEqual({
        id: r.id,
        posts: booked ? 1 : 0,
        attachments: booked ? 1 : 0,
      })
    }
  })

  it('every non-book expected outcome that carries a reason declares it', () => {
    const missing = EVAL_CASES.filter((c) => {
      const e = expectedOf(c)
      return e.action !== 'book' && e.action !== 'skip_duplicate' && e.reason === undefined
    }).map((c) => c.id)
    expect(missing).toEqual([])
  })
})

describe('e2e eval can fail (negative real-path cases)', () => {
  const byId = (id: string) => EVAL_CASES.find((c) => c.id === id) as EvalCase
  const rd = byId('restaurant-depot-multiline-positive-total')

  it('rule stored under a non-slug key (the old bug shape): handler misses it, falls to new_vendor, eval reports a mismatch', async () => {
    const r = await runCase(rd, { ruleKeyOverride: `RULE#${rd.vendorName}` }) // not the slug
    expect(r.match).toBe(false)
    expect(r.observed.action).toBe('needs_input:new_vendor')
    expect(r.posts).toBe(0)
    const report = vendorReport([r])
    expect(report['Restaurant Depot'].mismatches).toBe(1)
    expect(describeMismatches([r])[0]).toContain('restaurant-depot-multiline-positive-total')
  })

  it('wrong model outcome: a book case whose model says receipt does not book, and the eval reports a mismatch', async () => {
    const r = await runCase(rd, {
      modelOutput: {
        financialIntent: 'receipt',
        invoiceNumber: 'INV-1001',
        referencedInvoiceNumbers: [],
        intentConfidence: 'high',
        intentRationale: 'Paid receipt.',
      },
    })
    expect(r.match).toBe(false)
    expect(r.observed.action).not.toBe('book')
    expect(r.posts).toBe(0)
    expect(r.attachments).toBe(0)
    expect(vendorReport([r])['Restaurant Depot'].mismatches).toBe(1)
    expect(describeMismatches([r])[0]).toContain('restaurant-depot-multiline-positive-total')
  })

  it('the same case with the rule at the declared slug key and the real model label matches', async () => {
    expect((await runCase(rd)).match).toBe(true)
  })
})
