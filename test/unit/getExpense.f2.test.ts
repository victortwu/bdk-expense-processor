/**
 * F2 (#17, D7): GET /expenses/{documentId} returns the existing state body plus `decidedBy` when the
 * decision item has one. Decision item absent, without decidedBy, or unreadable -> the body is the
 * state exactly as today (no decidedBy key; read failure is still 200 + a WARN). State absent -> 404,
 * the decision item alone never makes an expense exist. List and stats are unchanged.
 * In-memory table behind aws-sdk-client-mock; synthetic data only.
 */
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb'
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda'

process.env.TABLE_NAME = 'test-expense-table'

import { getExpense } from '../../lambdas/api/handlers/getExpense'
import { listExpenses } from '../../lambdas/api/handlers/listExpenses'
import { getStats } from '../../lambdas/api/handlers/getStats'
import { logger } from '../../lambdas/shared/utils/logger'
import { installFakeTable } from '../helpers/fakeTable'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const DOC_ID = '01TESTDOC0000000000000000'
const STATE = {
  pk: `DOC#${DOC_ID}`,
  sk: 'state',
  documentId: DOC_ID,
  tenantId: 'bdk',
  status: 'needs_input',
  vendorName: 'franz-bakery',
  documentDate: '2026-07-25',
  amounts: ['$475.65'],
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const DECIDED_BY = {
  stage: 'intent',
  action: 'review',
  reasonCode: 'low_intent_confidence',
  guard: 'confidence_floor',
  outcome: 'needs_review',
}
const DECISION = {
  pk: `DOC#${DOC_ID}`,
  sk: 'decision',
  documentId: DOC_ID,
  tenantId: 'bdk',
  recordedAt: '2026-01-01T00:00:01.000Z',
  intent: {
    financialIntent: 'bill',
    referencedInvoiceNumbers: [],
    intentConfidence: 'low',
    intentRationale: 'SYNTHETIC-RATIONALE',
    source: 'model',
  },
  decidedBy: DECIDED_BY,
}

const event = (documentId?: string) =>
  ({
    pathParameters: documentId === undefined ? undefined : { documentId },
    requestContext: { authorizer: { jwt: { claims: {} } } },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer

let warn: jest.SpyInstance
beforeEach(() => {
  ddbMock.reset()
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

const body = (r: { body: string }) => JSON.parse(r.body)

describe('getExpense + decidedBy (F2, D7)', () => {
  it('state + decision with decidedBy: 200, body = state plus decidedBy only (no intent, no pk/sk of the decision)', async () => {
    installFakeTable(ddbMock, [STATE, DECISION])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res)).toEqual({ ...STATE, decidedBy: DECIDED_BY })
    expect(Object.keys(body(res)).sort()).toEqual([...Object.keys(STATE), 'decidedBy'].sort())
    expect(res.body).not.toContain('SYNTHETIC-RATIONALE') // F1 intent text is not exposed
    expect(res.body).not.toContain('recordedAt')
  })

  it('decidedBy with only required fields (no guard, no outcome) is returned as stored, no null placeholders', async () => {
    const minimal = { stage: 'vendor', action: 'review', reasonCode: 'vendor_not_found' }
    installFakeTable(ddbMock, [STATE, { ...DECISION, intent: undefined, decidedBy: minimal }])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(body(res).decidedBy).toStrictEqual(minimal)
  })

  it('decision item absent: body identical to today (no decidedBy key at all)', async () => {
    installFakeTable(ddbMock, [STATE])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res)).toStrictEqual(STATE)
    expect('decidedBy' in body(res)).toBe(false)
  })

  it('decision item present but with no decidedBy (F1-era record): no decidedBy key, no intent leak', async () => {
    const f1Only = { ...DECISION, decidedBy: undefined }
    installFakeTable(ddbMock, [STATE, f1Only])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res)).toStrictEqual(STATE)
  })

  it('decision read throws: still 200 with the state body unchanged, WARN logged, no 500', async () => {
    installFakeTable(ddbMock, [STATE, DECISION])
    ddbMock
      .on(GetCommand, { Key: { pk: `DOC#${DOC_ID}`, sk: 'decision' } })
      .rejects(
        Object.assign(new Error('boom SYNTHETIC'), {
          name: 'ProvisionedThroughputExceededException',
        }),
      )

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res)).toStrictEqual(STATE)
    expect(warn).toHaveBeenCalled()
    // the failure log carries the error name only, never the message
    expect(JSON.stringify(warn.mock.calls)).not.toContain('boom SYNTHETIC')
  })

  it('a malformed (non-object) decidedBy is not echoed as garbage', async () => {
    installFakeTable(ddbMock, [STATE, { ...DECISION, decidedBy: 'oops' }])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    const b = body(res)
    expect(b.decidedBy === undefined || typeof b.decidedBy === 'object').toBe(true)
  })

  it('state absent but a decision item exists: 404 as today', async () => {
    installFakeTable(ddbMock, [DECISION])

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(404)
    expect(body(res)).toEqual({ message: `Expense not found: ${DOC_ID}` })
  })

  it('state read throws: still 500 as today (only the decision read is best-effort)', async () => {
    installFakeTable(ddbMock, [STATE, DECISION])
    ddbMock.on(GetCommand, { Key: { pk: `DOC#${DOC_ID}`, sk: 'state' } }).rejects(new Error('boom'))

    const res = await getExpense(event(DOC_ID), ddb)

    expect(res.statusCode).toBe(500)
    expect(body(res)).toEqual({ message: 'Failed to get expense' })
  })

  it('missing documentId: 400 as today, no DynamoDB read', async () => {
    installFakeTable(ddbMock, [STATE, DECISION])

    const res = await getExpense(event(undefined), ddb)

    expect(res.statusCode).toBe(400)
    expect(ddbMock.calls()).toHaveLength(0)
  })

  it('neither item exists: 404', async () => {
    installFakeTable(ddbMock, [])
    const res = await getExpense(event(DOC_ID), ddb)
    expect(res.statusCode).toBe(404)
  })

  it('does not mutate anything: only Get commands are issued', async () => {
    installFakeTable(ddbMock, [STATE, DECISION])
    await getExpense(event(DOC_ID), ddb)
    expect(ddbMock.calls().every((c) => c.args[0].constructor.name === 'GetCommand')).toBe(true)
  })
})

describe('list and stats are unchanged (no decidedBy, no decision reads)', () => {
  it('listExpenses (scan): items are the scanned state items verbatim and no Get is issued', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [STATE], Count: 1 })

    const res = await listExpenses(event(), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res)).toEqual({ items: [STATE], count: 1 })
    expect(res.body).not.toContain('decidedBy')
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0)
  })

  it('getStats: scan only, no Get, counts unchanged', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [{ status: 'needs_input' }] })

    const res = await getStats(event(), ddb)

    expect(res.statusCode).toBe(200)
    expect(body(res).total).toBe(1)
    expect(res.body).not.toContain('decidedBy')
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0)
  })
})
