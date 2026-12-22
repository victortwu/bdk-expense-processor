/**
 * Shared harness for tests that drive the REAL event-handler SQS entry point on the real path:
 *   Parsely detail -> vendor rule (in-memory table) -> REAL classifyIntent + parseIntentResponse
 *   (Bedrock stubbed at the client boundary) -> REAL decideBooking -> book / skip / review.
 *
 * Stubbed boundaries: DynamoDB (fakeTable), S3, EventBridge, Bedrock, and QBO via global.fetch
 * (any URL that is not explicitly stubbed THROWS). No real AWS / QBO / Bedrock. All text synthetic.
 *
 * Usage: `installHarnessHooks()` once at the top of the test file, then `setup()`, `modelSays()`,
 * `invoke()`. Importing this module sets the env the handler reads at load time.
 */
import { mockClient } from 'aws-sdk-client-mock'
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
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

import { handler } from '../../lambdas/event-handler/index'
import { logger } from '../../lambdas/shared/utils/logger'
import { installFakeTable } from './fakeTable'
import { CANONICAL_DOCUMENT_PROCESSED_DETAIL } from '../fixtures/documentProcessedEvent.contract'

export type Item = Record<string, unknown>
export type FakeTable = ReturnType<typeof installFakeTable>

export const ddbMock = mockClient(DynamoDBDocumentClient)
export const ebMock = mockClient(EventBridgeClient)
export const s3Mock = mockClient(S3Client)
export const bedrockMock = mockClient(BedrockRuntimeClient)

export const DETAIL = CANONICAL_DOCUMENT_PROCESSED_DETAIL
export const DOC_ID = DETAIL.documentId
export const DOC_PK = `DOC#${DOC_ID}`
export const VENDOR_ID = '55'
export const BILL_TEXT = 'SYNTHETIC-TEXT-7Q3 Invoice #INV-1001 Status: Open Balance $475.65'

export const RULE: Item = {
  pk: 'RULE#franz-bakery',
  sk: 'v0',
  ruleType: 'amount_range',
  config: { min: 1, max: 100000 },
  qboVendorRef: { value: VENDOR_ID, name: 'Franz Bakery' },
  defaultExpenseAccountRef: { value: '80', name: 'Cost of Goods Sold' },
  autoSubmit: true,
}

/**
 * The fixed `decidedBy.reasonCode` set (spec section 4), pinned here as literals so tests check the
 * contract independently of the implementation's exported array.
 */
export const REASONS = [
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

export const ISO_TS = /\d{4}-\d\d-\d\dT[\d:.]+Z/g

// ── SQS entry ──
export const sqsEvent = (detail: Record<string, unknown>): SQSEvent =>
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

export const invoke = async (detail: Record<string, unknown> = DETAIL): Promise<void> => {
  await handler(sqsEvent(detail), {} as Context, () => {})
}

// ── Bedrock ──
/** Model output as the Converse-style InvokeModel body the real classifyIntent decodes. */
export const modelSays = (modelJson: Record<string, unknown> | string) => {
  const text = typeof modelJson === 'string' ? modelJson : JSON.stringify(modelJson)
  bedrockMock.on(InvokeModelCommand).resolves({
    body: new TextEncoder().encode(
      JSON.stringify({ output: { message: { content: [{ text }] } } }),
    ),
  } as never)
}

/** A well-formed `bill` classification; override any field. */
export const bill = (over: Record<string, unknown> = {}) => ({
  financialIntent: 'bill',
  invoiceNumber: 'INV-1001',
  referencedInvoiceNumbers: [],
  intentConfidence: 'high',
  intentRationale: 'Open balance with remit-to stub',
  ...over,
})

// ── QBO via fetch ──
export interface FetchCall {
  url: string
  method?: string
  /** Request body as sent (string), when there was one. */
  body?: string
  /** How many DynamoDB commands had been issued when this call happened (for ordering). */
  ddbCallsBefore: number
}
export const fetchCalls: FetchCall[] = []

export const installFetch = () => {
  fetchCalls.length = 0
  const ok = (body: unknown) => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  global.fetch = jest.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input)
    fetchCalls.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      ddbCallsBefore: ddbMock.calls().length,
    })
    if (url.includes('/oauth2/token'))
      return ok({ access_token: 't', expires_in: 3600, token_type: 'Bearer' })
    if (/\/purchases\/[^/]+\/attachments$/.test(url)) return ok({ id: 'ATT-1' })
    if (url.includes('/purchases')) return ok({ id: 'P-100', docNumber: 'DOC-100' })
    throw new Error(`UNSTUBBED fetch to ${url} (tests must never reach a real service)`)
  }) as unknown as typeof fetch
}

/** The URL without its query string. The host is not stripped: importing modules before this one can leave it as `undefined`. */
const pathOf = (url: string) => url.split('?')[0]

/** POSTs to the purchases collection only (a booking). Attachment POSTs are NOT bookings. */
export const purchasePostCalls = () =>
  fetchCalls.filter((c) => c.method === 'POST' && pathOf(c.url).endsWith('/purchases'))

export const purchasePosts = () => purchasePostCalls().length

/** POSTs to /purchases/{id}/attachments. */
export const attachmentPosts = () =>
  fetchCalls.filter(
    (c) => c.method === 'POST' && /\/purchases\/[^/]+\/attachments$/.test(pathOf(c.url)),
  ).length

// ── table + S3 ──
export const setup = (
  opts: { seed?: Item[]; rule?: Item | null; text?: string | null } = {},
): FakeTable => {
  const seed = [...(opts.seed ?? [])]
  if (opts.rule !== null) seed.push(opts.rule ?? RULE)
  const table = installFakeTable(ddbMock, seed)
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToString: async () => opts.text ?? BILL_TEXT },
  } as never)
  return table
}

/** A pipeline state item, for seeding prior runs. */
export const stateItem = (over: Item = {}): Item => ({
  pk: DOC_PK,
  sk: 'state',
  documentId: DOC_ID,
  tenantId: 'bdk',
  status: 'needs_input',
  updatedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  attempts: 0,
  ...over,
})

// ── decision item + DynamoDB call helpers ──
export const decisionItem = (table: FakeTable) =>
  table.get(DOC_PK, 'decision') as
    (Item & { intent?: Record<string, unknown>; decidedBy?: Record<string, unknown> }) | undefined

/** A charge marker as bookExpense leaves it: the dedup read of the intent gate finds this. */
export const chargeMarker = (pk: string, qboPurchaseId = 'EXISTING-9'): Item => ({
  pk,
  sk: 'marker',
  qboPurchaseId,
})

const isDecisionCall = (c: { args: unknown[] }) => {
  const input = (c.args[0] as { input: { Key?: { sk?: string }; Item?: { sk?: string } } }).input
  return (input.Key?.sk ?? input.Item?.sk) === 'decision'
}
/** Inputs of every UpdateCommand on the decision key. */
export const decisionUpdates = () =>
  ddbMock
    .commandCalls(UpdateCommand)
    .filter(isDecisionCall)
    .map((c) => c.args[0].input)

const norm = <T>(v: T): T => JSON.parse(JSON.stringify(v).replace(ISO_TS, '<ts>'))

/** Every non-decision DynamoDB command, in order, timestamps normalised. */
export const nonDecisionSequence = () =>
  norm(
    ddbMock
      .calls()
      .filter((c) => !isDecisionCall(c))
      .map((c) => ({
        name: c.args[0].constructor.name,
        input: (c.args[0] as { input: unknown }).input,
      })),
  )

/** Call counts per command type, excluding decision-item calls. */
export const commandCounts = () => {
  const counts: Record<string, number> = {}
  for (const c of ddbMock.calls().filter((c) => !isDecisionCall(c))) {
    const n = c.args[0].constructor.name
    counts[n] = (counts[n] ?? 0) + 1
  }
  counts.fetch = fetchCalls.length
  counts.PutEvents = ebMock.commandCalls(PutEventsCommand).length
  counts.InvokeModel = bedrockMock.commandCalls(InvokeModelCommand).length
  return counts
}

/** Everything about a run that must not change when the observability write misbehaves. */
export const runFingerprint = (table: FakeTable) => ({
  seq: nonDecisionSequence(),
  counts: commandCounts(),
  posts: purchasePosts(),
  fetches: fetchCalls.map((c) => `${c.method ?? 'GET'} ${c.url}`),
  state: JSON.stringify(norm(table.get(DOC_PK, 'state'))),
  markers: [...table.store.keys()].filter((k) => k.endsWith('|marker')),
  events: ebMock.commandCalls(PutEventsCommand).length,
})

/** Fetch and DynamoDB calls in one order: a fetch sits before the DynamoDB command issued after it. */
export const timeline = (): string[] => {
  const ddb = ddbMock.calls().map((c, i) => {
    const input = (c.args[0] as { input: { Key?: Item; Item?: Item } }).input
    const k = input.Key ?? input.Item ?? {}
    const extra = input.Item?.qboPurchaseId ? ' +qboPurchaseId' : ''
    return { pos: i + 0.5, label: `${c.args[0].constructor.name} ${k.pk}|${k.sk}${extra}` }
  })
  const fetches = fetchCalls.map((f, i) => ({
    pos: f.ddbCallsBefore + i * 1e-6,
    label: `FETCH ${f.method ?? 'GET'} ${f.url}`,
  }))
  return [...ddb, ...fetches].sort((a, b) => a.pos - b.pos).map((e) => e.label)
}

export {
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  GetCommand,
  PutEventsCommand,
  InvokeModelCommand,
}

// ── logging capture ──
let logSpies: jest.SpyInstance[] = []
/** Every `logger.<level>(label, fields)` call whose label is the observability failure label. */
export const obsFailureLogs = (): unknown[][] =>
  logSpies.flatMap((s) => s.mock.calls).filter((c) => c[0] === 'Observability write failed')

/** Reset every stub to its clean state (same effect as the beforeEach hook, usable mid-test). */
export const resetMocks = () => {
  ddbMock.reset()
  ebMock.reset()
  ebMock.on(PutEventsCommand).resolves({})
  s3Mock.reset()
  bedrockMock.reset()
  installFetch()
  for (const s of logSpies) s.mockClear()
}

/** Register the beforeEach / afterEach that keep tests isolated. Call once per test file. */
export const installHarnessHooks = () => {
  beforeEach(() => {
    logSpies = (['debug', 'info', 'warn', 'error'] as const).map((l) =>
      jest.spyOn(logger, l).mockImplementation(() => undefined),
    )
    resetMocks()
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })
}
