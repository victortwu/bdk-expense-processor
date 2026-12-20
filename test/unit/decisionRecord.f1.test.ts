/**
 * F1 (bdk-expense-processor#16, REQ-OBS-1) — RED-phase tests.
 * Store the Stage-2 intent result on a separate `{pk: DOC#id, sk: 'decision'}` item.
 *
 * Drives the REAL SQS handler on the real path:
 *   Parsely detail.vendorName -> ruleKey slug -> RULE# item (in-memory table) -> REAL classifyIntent +
 *   parseIntentResponse (Bedrock stubbed at the BedrockRuntimeClient boundary) -> REAL decideBooking
 *   -> book / skip / review.
 * Boundaries stubbed: DynamoDB (fakeTable), S3, EventBridge (aws-sdk-client-mock), Bedrock, and
 * QBO via global.fetch (any URL that is not explicitly stubbed THROWS). No real AWS / QBO / Bedrock.
 * All text below is synthetic.
 *
 * Contract (spec .kiro/specs/expense-observability/spec.md sections 0-3, D1/D2/D3/D5/D6).
 */
import { mockClient } from 'aws-sdk-client-mock'
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  GetCommand,
} from '@aws-sdk/lib-dynamodb'
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import type { SQSEvent, Context } from 'aws-lambda'

process.env.TABLE_NAME = 'test-expense-table'
process.env.PROCESSED_BUCKET = 'test-processed-bucket'
process.env.QBO_SERVICE_URL = 'https://qbo-service.test'
process.env.COGNITO_TOKEN_URL = 'https://cognito.test/oauth2/token'
process.env.MACHINE_CLIENT_ID = 'test-client-id'
process.env.MACHINE_CLIENT_SECRET = 'test-client-secret'

import * as keys from '../../lambdas/shared/keys'
import { handler } from '../../lambdas/event-handler/index'
import { logger } from '../../lambdas/shared/utils/logger'
import { installFakeTable } from '../helpers/fakeTable'
import { CANONICAL_DOCUMENT_PROCESSED_DETAIL } from '../fixtures/documentProcessedEvent.contract'

type Item = Record<string, unknown>

const ddbMock = mockClient(DynamoDBDocumentClient)
const ebMock = mockClient(EventBridgeClient)
const s3Mock = mockClient(S3Client)
const bedrockMock = mockClient(BedrockRuntimeClient)

// `decisionKey` does not exist yet (RED). Reach it through the namespace so a missing export is an
// assertion failure in the contract test below, not a compile error that hides every other test.
const decisionKeyFn = (
  keys as unknown as { decisionKey?: (id: string) => { pk: string; sk: string } }
).decisionKey

const DOC_ID = CANONICAL_DOCUMENT_PROCESSED_DETAIL.documentId
const DECISION_PK = `DOC#${DOC_ID}`
const VENDOR_ID = '55'
const BILL_TEXT = 'SYNTHETIC-TEXT-7Q3 Invoice #INV-1001 Status: Open Balance $475.65'

const RULE: Item = {
  pk: 'RULE#franz-bakery',
  sk: 'v0',
  ruleType: 'amount_range',
  config: { min: 1, max: 100000 },
  qboVendorRef: { value: VENDOR_ID, name: 'Franz Bakery' },
  defaultExpenseAccountRef: { value: '80', name: 'Cost of Goods Sold' },
  autoSubmit: true,
}

const sqsEvent = (detail: Record<string, unknown>): SQSEvent =>
  ({
    Records: [
      {
        messageId: 'm1',
        receiptHandle: 'r1',
        body: JSON.stringify({
          source: 'parsely.processing',
          'detail-type': 'DocumentProcessed',
          detail,
        }),
        attributes: {},
        messageAttributes: {},
        md5OfBody: '',
        eventSource: 'aws:sqs',
        eventSourceARN: 'arn:aws:sqs:us-west-2:0:t',
        awsRegion: 'us-west-2',
      },
    ],
  }) as unknown as SQSEvent

const invoke = (detail: Record<string, unknown> = CANONICAL_DOCUMENT_PROCESSED_DETAIL) =>
  handler(sqsEvent(detail), {} as Context, () => {})

/** Model output as the Bedrock Converse-style InvokeModel body the real classifyIntent decodes. */
const modelSays = (modelJson: Record<string, unknown> | string) => {
  const text = typeof modelJson === 'string' ? modelJson : JSON.stringify(modelJson)
  bedrockMock.on(InvokeModelCommand).resolves({
    body: new TextEncoder().encode(
      JSON.stringify({ output: { message: { content: [{ text }] } } }),
    ),
  } as never)
}

const bill = (over: Record<string, unknown> = {}) => ({
  financialIntent: 'bill',
  invoiceNumber: 'INV-1001',
  referencedInvoiceNumbers: [],
  intentConfidence: 'high',
  intentRationale: 'Open balance with remit-to stub',
  ...over,
})

let fetchCalls: { url: string; method?: string }[] = []
const installFetch = () => {
  fetchCalls = []
  const ok = (body: unknown) => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  global.fetch = jest.fn(async (input: unknown, init?: { method?: string }) => {
    const url = String(input)
    fetchCalls.push({ url, method: init?.method })
    if (url.includes('/oauth2/token'))
      return ok({ access_token: 't', expires_in: 3600, token_type: 'Bearer' })
    if (url.includes('/purchases')) return ok({ id: 'P-100', docNumber: 'DOC-100' })
    throw new Error(`UNSTUBBED fetch to ${url} (tests must never reach a real service)`)
  }) as unknown as typeof fetch
}
const purchasePosts = () =>
  fetchCalls.filter((c) => c.url.includes('/purchases') && c.method === 'POST').length

const setup = (opts: { seed?: Item[]; rule?: Item | null; text?: string | null } = {}) => {
  const seed = [...(opts.seed ?? [])]
  if (opts.rule !== null) seed.push(opts.rule ?? RULE)
  const table = installFakeTable(ddbMock, seed)
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToString: async () => opts.text ?? BILL_TEXT },
  } as never)
  return table
}

// ── logging capture ──
let logSpies: jest.SpyInstance[] = []
const obsFailureLogs = (): unknown[][] =>
  logSpies.flatMap((s) => s.mock.calls).filter((c) => c[0] === 'Observability write failed')

// ── DynamoDB call helpers ──
const isDecisionUpdate = (c: { args: unknown[] }) =>
  ((c.args[0] as { input: { Key?: { sk?: string } } }).input.Key?.sk ?? '') === 'decision'
const decisionUpdates = () =>
  ddbMock
    .commandCalls(UpdateCommand)
    .filter(isDecisionUpdate)
    .map((c) => c.args[0].input)
/** Every non-decision DynamoDB command, in order, with timestamps normalised. */
const nonDecisionSequence = () =>
  JSON.parse(
    JSON.stringify(
      ddbMock
        .calls()
        .filter((c) => !(c.args[0] instanceof UpdateCommand && isDecisionUpdate(c)))
        .map((c) => ({
          name: c.args[0].constructor.name,
          input: (c.args[0] as { input: unknown }).input,
        })),
    ).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<ts>'),
  )

const decisionItem = (table: ReturnType<typeof installFakeTable>) =>
  table.get(DECISION_PK, 'decision') as (Item & { intent?: Record<string, unknown> }) | undefined

const hasUndefinedDeep = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.some(hasUndefinedDeep)) ||
  (!!v && typeof v === 'object' && Object.values(v).some(hasUndefinedDeep))

beforeEach(() => {
  ddbMock.reset()
  ebMock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  s3Mock.reset()
  bedrockMock.reset()
  installFetch()
  logSpies = (['debug', 'info', 'warn', 'error'] as const).map((l) =>
    jest.spyOn(logger, l).mockImplementation(() => undefined),
  )
})
afterEach(() => jest.restoreAllMocks())

describe('F1 contract: decisionKey', () => {
  it('shared/keys exports decisionKey(documentId) -> {pk: DOC#id, sk: "decision"}', () => {
    expect(typeof decisionKeyFn).toBe('function')
    expect(decisionKeyFn!(DOC_ID)).toEqual({ pk: DECISION_PK, sk: 'decision' })
  })
})

describe('F1 AC1: intent snapshot is stored (real classifyIntent, real decideBooking)', () => {
  it('1. bill/high with vendor rule: books once AND writes ONE decision SET-Update after booking, source=model', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    // booking unchanged
    expect(purchasePosts()).toBe(1)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('submitted')

    // exactly one decision write, an UpdateCommand SET (never a Put) on the decision key
    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    expect(updates[0].Key).toEqual({ pk: DECISION_PK, sk: 'decision' })
    expect(
      ddbMock
        .commandCalls(PutCommand)
        .filter((c) => (c.args[0].input.Item as Item).sk === 'decision'),
    ).toHaveLength(0)

    // issued AFTER the booking path (it is the last DynamoDB command of the record)
    const all = ddbMock.calls()
    expect(isDecisionUpdate(all[all.length - 1] as never)).toBe(true)

    const item = decisionItem(table)!
    expect(item).toBeDefined()
    expect(item.documentId).toBe(DOC_ID)
    expect(item.tenantId).toBe('bdk')
    expect(new Date(item.recordedAt as string).toISOString()).toBe(item.recordedAt)
    expect(item.intent).toEqual({
      financialIntent: 'bill',
      invoiceNumber: 'INV-1001',
      referencedInvoiceNumbers: [],
      intentConfidence: 'high',
      intentRationale: 'Open balance with remit-to stub',
      source: 'model',
    })
  })

  it('1b. bill but rule amount out of range (needs_input from applyRules): decision still written, no POST', async () => {
    const table = setup({ rule: { ...RULE, config: { min: 1, max: 10 } } })
    modelSays(bill())

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('needs_input')
    expect(decisionItem(table)?.intent).toMatchObject({ financialIntent: 'bill', source: 'model' })
  })

  it('1c. bill with autoSubmit:false (state stays ready): decision written, no POST', async () => {
    const table = setup({ rule: { ...RULE, autoSubmit: false } })
    modelSays(bill())

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('ready')
    expect(decisionItem(table)?.intent).toMatchObject({ financialIntent: 'bill', source: 'model' })
  })

  it('1d. vendor slug path: free-text vendorName "Franz Bakery" resolves RULE# via the slug and is booked', async () => {
    const table = setup()
    modelSays(bill())

    await invoke({ ...CANONICAL_DOCUMENT_PROCESSED_DETAIL, vendorName: 'Franz  Bakery' })

    expect(purchasePosts()).toBe(1)
    expect(decisionItem(table)?.intent).toMatchObject({ financialIntent: 'bill', source: 'model' })
  })

  it.each([
    [
      'reminder',
      { financialIntent: 'reminder', invoiceNumber: 'INV-2', intentRationale: 'autopay scheduled' },
      'skipped',
    ],
    [
      'statement',
      {
        financialIntent: 'statement',
        invoiceNumber: undefined,
        intentRationale: 'monthly summary',
      },
      'skipped',
    ],
    [
      'receipt without a recorded bill',
      {
        financialIntent: 'receipt',
        invoiceNumber: undefined,
        referencedInvoiceNumbers: ['INV-OLD'],
        intentRationale: 'payment received',
      },
      'needs_input',
    ],
    [
      'unknown/low (needs_review)',
      {
        financialIntent: 'unknown',
        intentConfidence: 'low',
        invoiceNumber: undefined,
        intentRationale: 'cannot tell',
      },
      'needs_input',
    ],
    ['bill with medium->low confidence', { intentConfidence: 'low' }, 'needs_input'],
  ])('3. %s: snapshot stored, no QBO POST', async (_n, over, status) => {
    const table = setup()
    modelSays(bill(over))

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe(status)
    const intent = decisionItem(table)?.intent
    expect(intent).toMatchObject({
      financialIntent: bill(over).financialIntent,
      intentConfidence: bill(over).intentConfidence,
      intentRationale: bill(over).intentRationale,
      source: 'model',
    })
    expect(decisionUpdates()).toHaveLength(1)
  })

  it('3b. receipt for an already-booked invoice (skip) stores the snapshot incl. referencedInvoiceNumbers', async () => {
    const table = setup({
      seed: [{ pk: `CHARGE#${VENDOR_ID}#INV#INV-A`, sk: 'marker', qboPurchaseId: 'EXISTING-9' }],
    })
    modelSays({
      financialIntent: 'receipt',
      referencedInvoiceNumbers: ['INV-A'],
      intentConfidence: 'high',
      intentRationale: 'paid',
    })

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('skipped')
    expect(decisionItem(table)?.intent).toMatchObject({
      financialIntent: 'receipt',
      referencedInvoiceNumbers: ['INV-A'],
    })
  })

  it('3c. bill duplicate of an existing charge (skip_duplicate): snapshot stored, no POST', async () => {
    const table = setup({
      seed: [{ pk: `CHARGE#${VENDOR_ID}#INV#INV-1001`, sk: 'marker', qboPurchaseId: 'EXISTING-9' }],
    })
    modelSays(bill())

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(decisionItem(table)?.intent).toMatchObject({
      invoiceNumber: 'INV-1001',
      source: 'model',
    })
  })
})

describe('F1 AC2: snapshot is BEFORE the noInvoiceNumber override (D5)', () => {
  it('2. noInvoiceNumber vendor: decision keeps FOOTER-123 and the reference; DOC# state invoiceNumber unset; books under AMT key', async () => {
    const table = setup({ rule: { ...RULE, noInvoiceNumber: true } })
    modelSays(bill({ invoiceNumber: 'FOOTER-123', referencedInvoiceNumbers: ['REF-9'] }))

    await invoke()

    expect(purchasePosts()).toBe(1)
    const state = table.get(DECISION_PK, 'state')!
    expect(state.status).toBe('submitted')
    expect(state.invoiceNumber ?? undefined).toBeUndefined() // existing behaviour preserved (stored as null today)
    expect(decisionItem(table)?.intent).toMatchObject({
      invoiceNumber: 'FOOTER-123',
      referencedInvoiceNumbers: ['REF-9'],
      source: 'model',
    })
    const markers = [...table.store.keys()].filter((k) => k.includes('|marker'))
    expect(markers.some((k) => k.startsWith(`CHARGE#${VENDOR_ID}#AMT#`))).toBe(true)
    expect(markers.some((k) => k.includes('FOOTER-123'))).toBe(false)
  })
})

describe('F1: fallback and fail-safe sources', () => {
  it('4. no extractedTextUri: source=missing_extracted_text, Bedrock never called, needs_review', async () => {
    const table = setup()
    modelSays(bill()) // must NOT be used
    const { extractedTextUri: _drop, ...noText } = CANONICAL_DOCUMENT_PROCESSED_DETAIL

    await invoke(noText)

    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0)
    expect(purchasePosts()).toBe(0)
    expect(decisionItem(table)?.intent).toMatchObject({
      financialIntent: 'unknown',
      intentConfidence: 'low',
      intentRationale: 'missing_extracted_text',
      referencedInvoiceNumbers: [],
      source: 'missing_extracted_text',
    })
  })

  it('5. malformed (non-JSON) model output: unknown/low fail-safe snapshot, record still written, source=model', async () => {
    const table = setup()
    modelSays('Sorry, I cannot help with that {not json')

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('needs_input')
    expect(decisionItem(table)?.intent).toMatchObject({
      financialIntent: 'unknown',
      intentConfidence: 'low',
      referencedInvoiceNumbers: [],
      source: 'model',
    })
  })

  it('5b. model output with junk invoice number ("N/A") stores no invoiceNumber key', async () => {
    const table = setup()
    modelSays(bill({ invoiceNumber: 'N/A' }))

    await invoke()

    const intent = decisionItem(table)?.intent
    expect(intent).toBeDefined()
    expect(intent!.invoiceNumber).toBeUndefined()
  })
})

describe('F1 AC4 (mandatory negative): the decision write failing changes nothing else', () => {
  const baseline = async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    return {
      seq: nonDecisionSequence(),
      posts: purchasePosts(),
      fetches: fetchCalls.map((c) => `${c.method ?? 'GET'} ${c.url}`),
      state: JSON.stringify(table.get(DECISION_PK, 'state')).replace(
        /\d{4}-\d\d-\d\dT[\d:.]+Z/g,
        '<ts>',
      ),
      markers: [...table.store.keys()].filter((k) => k.includes('|marker')),
      events: ebMock.commandCalls(PutEventsCommand).length,
    }
  }

  const ccf = () =>
    Object.assign(new Error('conditional check failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it.each([
    ['generic Error', () => new Error('ddb exploded: SYNTHETIC-TEXT-7Q3')],
    ['ConditionalCheckFailedException', ccf],
    [
      'ProvisionedThroughputExceededException',
      () =>
        Object.assign(new Error('slow down'), { name: 'ProvisionedThroughputExceededException' }),
    ],
  ])(
    '6. decision UpdateCommand rejects with %s: handler resolves, booking+state+marker identical, logged once',
    async (_n, mkErr) => {
      // run A: decision write succeeds
      const a = await baseline()
      expect(a.posts).toBe(1)
      expect(decisionUpdates()).toHaveLength(1) // (RED: no decision write exists yet)

      // run B: identical input, decision write rejects
      beforeEachReset()
      const table = setup()
      modelSays(bill())
      ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(mkErr())

      await expect(invoke()).resolves.toBeUndefined() // SQS acks

      expect(decisionUpdates().length).toBeGreaterThanOrEqual(1) // it was attempted
      expect(purchasePosts()).toBe(1)
      expect(fetchCalls.map((c) => `${c.method ?? 'GET'} ${c.url}`)).toEqual(a.fetches)
      expect(nonDecisionSequence()).toEqual(a.seq)
      expect(
        JSON.stringify(table.get(DECISION_PK, 'state')).replace(
          /\d{4}-\d\d-\d\dT[\d:.]+Z/g,
          '<ts>',
        ),
      ).toBe(a.state)
      expect([...table.store.keys()].filter((k) => k.includes('|marker'))).toEqual(a.markers)
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(a.events)
      expect(table.get(DECISION_PK, 'decision')).toBeUndefined()

      // logged exactly once, with errorName, never document text
      const logs = obsFailureLogs()
      expect(logs).toHaveLength(1)
      const payload = JSON.stringify(logs[0])
      expect(payload).toContain('errorName')
      expect(payload).not.toContain('SYNTHETIC-TEXT-7Q3') // doc text / error message must not leak
      expect(payload).not.toContain('Open balance with remit-to stub')
    },
  )

  it('6b. a synchronous failure while building the record (e.g. a throwing getter in the stubbed model output path) never fails the handler', async () => {
    // Make the doc client throw synchronously on the decision write (not a rejected promise).
    const table = setup()
    modelSays(bill())
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).callsFake(() => {
      throw new TypeError('sync boom')
    })

    await expect(invoke()).resolves.toBeUndefined()

    expect(purchasePosts()).toBe(1)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('submitted')
    expect(obsFailureLogs()).toHaveLength(1)
  })

  it('6c. on a non-booking outcome (receipt) a failing decision write also leaves state + notifications unchanged', async () => {
    const table = setup()
    modelSays(bill({ financialIntent: 'unknown', intentConfidence: 'low' }))
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('boom'))

    await expect(invoke()).resolves.toBeUndefined()

    expect(table.get(DECISION_PK, 'state')?.status).toBe('needs_input')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1) // pick_expense_account alert still sent
    expect(obsFailureLogs()).toHaveLength(1)
  })
})

/** Reset mocks between the two runs inside one test (same effect as beforeEach). */
const beforeEachReset = () => {
  ddbMock.reset()
  ebMock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  s3Mock.reset()
  bedrockMock.reset()
  installFetch()
  for (const s of logSpies) s.mockClear()
}

describe('F1 (negative): paths that must NOT write a decision', () => {
  it('7a. human hold (existing state bookingOwner:human): no decision write at all', async () => {
    const table = setup({
      seed: [
        {
          pk: DECISION_PK,
          sk: 'state',
          documentId: DOC_ID,
          tenantId: 'bdk',
          status: 'needs_input',
          bookingOwner: 'human',
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          attempts: 0,
        },
      ],
    })
    modelSays(bill())

    await invoke()

    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DECISION_PK, 'decision')).toBeUndefined()
    expect(purchasePosts()).toBe(0)
  })

  it('7b. idempotency skip (state submitted): no decision write, a prior decision is left untouched', async () => {
    const prior = {
      pk: DECISION_PK,
      sk: 'decision',
      documentId: DOC_ID,
      tenantId: 'bdk',
      recordedAt: '2026-01-01T00:00:00.000Z',
      intent: {
        financialIntent: 'bill',
        referencedInvoiceNumbers: [],
        intentConfidence: 'high',
        intentRationale: 'old',
        source: 'model',
      },
    }
    const table = setup({
      seed: [
        {
          pk: DECISION_PK,
          sk: 'state',
          documentId: DOC_ID,
          tenantId: 'bdk',
          status: 'submitted',
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          attempts: 0,
        },
        prior,
      ],
    })
    modelSays(bill({ intentRationale: 'NEW' }))

    await invoke()

    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DECISION_PK, 'decision')).toEqual(prior)
    expect(purchasePosts()).toBe(0)
  })

  it('7c. redelivery of the same message after a successful run: second run writes no decision (decision unchanged)', async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    const first = JSON.stringify(decisionItem(table))
    expect(first).toBeDefined() // (RED: no decision yet)
    expect(decisionUpdates()).toHaveLength(1)

    modelSays(bill({ intentRationale: 'second run' }))
    await invoke()

    expect(purchasePosts()).toBe(1)
    expect(decisionUpdates()).toHaveLength(1)
    expect(JSON.stringify(decisionItem(table))).toBe(first)
  })

  it('8. saveState rejected (a human won the race after the read): no decision write, no booking', async () => {
    const table = setup({
      seed: [
        {
          pk: DECISION_PK,
          sk: 'state',
          documentId: DOC_ID,
          tenantId: 'bdk',
          status: 'needs_input',
          bookingOwner: 'human',
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          attempts: 0,
        },
      ],
    })
    // The handler's idempotency read misses (race window); every state write then hits the human hold.
    ddbMock.on(GetCommand, { Key: { sk: 'state' } }).resolves({})
    modelSays(bill())

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.bookingOwner).toBe('human')
    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DECISION_PK, 'decision')).toBeUndefined()
  })

  it('8b. saveState rejected on the intent-gate (non-book) branch: no decision write', async () => {
    const table = setup({
      seed: [
        {
          pk: DECISION_PK,
          sk: 'state',
          documentId: DOC_ID,
          tenantId: 'bdk',
          status: 'needs_input',
          bookingOwner: 'human',
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          attempts: 0,
        },
      ],
    })
    ddbMock.on(GetCommand, { Key: { sk: 'state' } }).resolves({})
    modelSays(bill({ financialIntent: 'reminder' }))

    await invoke()

    expect(decisionUpdates()).toHaveLength(0)
    expect(table.get(DECISION_PK, 'decision')).toBeUndefined()
  })

  it('8c. vendor not found (gate never ran): the decision, if any, carries NO intent snapshot', async () => {
    const table = setup({ rule: null })
    modelSays(bill())

    await invoke({ ...CANONICAL_DOCUMENT_PROCESSED_DETAIL, vendorName: 'totally-unknown-vendor' })

    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0)
    expect(decisionItem(table)?.intent).toBeUndefined()
  })

  it('8d. non-financial document (gate does not run): no intent snapshot is stored', async () => {
    const table = setup()
    modelSays(bill())

    await invoke({ ...CANONICAL_DOCUMENT_PROCESSED_DETAIL, documentType: 'other' })

    expect(decisionItem(table)?.intent).toBeUndefined()
  })
})

describe('F1 regression guards: state item, GSI and Scan filter are untouched (D1)', () => {
  it('9. no write to sk "state" ever carries intent; decision item has no status/updatedAt; Scan filter sk=state excludes it', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    for (const c of ddbMock.commandCalls(PutCommand)) {
      const item = c.args[0].input.Item as Item
      if (item.sk === 'state') expect(item).not.toHaveProperty('intent')
    }
    for (const c of ddbMock.commandCalls(UpdateCommand)) {
      const input = c.args[0].input
      if (input.Key?.sk === 'state') {
        expect(JSON.stringify(input)).not.toMatch(/intent/i)
      }
    }
    expect(table.get(DECISION_PK, 'state')).not.toHaveProperty('intent')

    const dec = decisionItem(table)
    expect(dec).toBeDefined() // (RED)
    expect(dec).not.toHaveProperty('status')
    expect(dec).not.toHaveProperty('updatedAt')
    // listExpenses/getStats Scan filter: sk = :sk with :sk = 'state'
    expect(dec!.sk).not.toBe('state')

    // the write itself must not even reference status/updatedAt (GSI keys) or use REMOVE
    const [u] = decisionUpdates()
    expect(u.UpdateExpression).not.toMatch(/REMOVE/)
    const mentioned = JSON.stringify([u.ExpressionAttributeNames, u.ExpressionAttributeValues])
    expect(mentioned).not.toMatch(/"(status|updatedAt)"/)
    expect(Object.keys(u.ExpressionAttributeNames ?? {}).length).toBeGreaterThan(0)
  })

  it('9b. the decision write payload contains no undefined values (the real DocumentClient rejects them)', async () => {
    setup()
    modelSays(bill({ invoiceNumber: 'N/A' })) // invoiceNumber becomes undefined in the parsed intent

    await invoke()

    const [u] = decisionUpdates()
    expect(u).toBeDefined() // (RED)
    expect(hasUndefinedDeep(u.ExpressionAttributeValues)).toBe(false)
  })

  it('9c. pipeline state item gains no Epic F attributes', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    const state = table.get(DECISION_PK, 'state')!
    expect(state.status).toBe('submitted')
    for (const k of [
      'intent',
      'decidedBy',
      'overrides',
      'llm',
      'ledger',
      'humanActions',
      'recordedAt',
    ]) {
      expect(state).not.toHaveProperty(k)
    }
    // and the decision item is the only new item for this document
    expect([...table.store.keys()].filter((k) => k.startsWith(`${DECISION_PK}|`)).sort()).toEqual([
      `${DECISION_PK}|decision`,
      `${DECISION_PK}|state`,
    ])
  })
})

describe('F1 AC3 / D6: size caps', () => {
  const writtenIntent = async (model: Record<string, unknown>) => {
    const table = setup()
    modelSays(model)
    await invoke()
    return { table, item: decisionItem(table), update: decisionUpdates()[0] }
  }

  it('10. worst-case snapshot (5000-char rationale, 200 refs x 200 chars, 200-char invoice number) is capped and < 8 KB', async () => {
    const { item, update } = await writtenIntent(
      bill({
        intentRationale: 'R'.repeat(5000),
        invoiceNumber: 'I'.repeat(200),
        referencedInvoiceNumbers: Array.from({ length: 200 }, (_, i) => `${i}-`.padEnd(200, 'x')),
      }),
    )

    expect(item).toBeDefined() // (RED)
    const intent = item!.intent as {
      intentRationale: string
      invoiceNumber: string
      referencedInvoiceNumbers: string[]
    }
    expect(intent.intentRationale.length).toBeLessThanOrEqual(1000)
    expect(intent.intentRationale.length).toBeGreaterThan(0)
    expect(intent.invoiceNumber.length).toBeLessThanOrEqual(64)
    expect(intent.referencedInvoiceNumbers.length).toBeLessThanOrEqual(50)
    for (const r of intent.referencedInvoiceNumbers) expect(r.length).toBeLessThanOrEqual(64)
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
    expect(Buffer.byteLength(JSON.stringify(update))).toBeLessThan(8 * 1024)
  })

  it('10b. values at exactly the caps are stored intact (1000 / 50 x 64 / 64)', async () => {
    const refs = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(64, 'y'))
    const { item } = await writtenIntent(
      bill({
        intentRationale: 'a'.repeat(1000),
        invoiceNumber: 'b'.repeat(64),
        referencedInvoiceNumbers: refs,
      }),
    )

    const intent = item!.intent as Record<string, unknown>
    expect(intent.intentRationale).toBe('a'.repeat(1000))
    expect(intent.invoiceNumber).toBe('b'.repeat(64))
    expect(intent.referencedInvoiceNumbers).toEqual(refs)
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
  })

  it('10c. capping is storage-only: the booking decision still sees ALL references (200 refs -> review, no POST)', async () => {
    const { table } = await writtenIntent(
      bill({ referencedInvoiceNumbers: Array.from({ length: 200 }, (_, i) => `REF-${i}`) }),
    )

    expect(purchasePosts()).toBe(0)
    expect(table.get(DECISION_PK, 'state')?.status).toBe('needs_input')
  })

  it('10d. multibyte rationale (2000 x 4-byte emoji) is capped by chars and the record stays < 8 KB', async () => {
    const { item } = await writtenIntent(bill({ intentRationale: '😀'.repeat(2000) }))

    const r = (item!.intent as { intentRationale: string }).intentRationale
    expect([...r].length).toBeLessThanOrEqual(1000)
    expect(r.length).toBeLessThanOrEqual(1000) // UTF-16 units too: 1000 chars means <= 1000 units
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
  })
})
