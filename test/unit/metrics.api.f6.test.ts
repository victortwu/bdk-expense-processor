/**
 * F6 (bdk-expense-processor#21, REQ-OBS-6), API side. Contract: spec section 7a (D13, D14).
 *
 *  - D13 `HumanOverride{Vendor}`: emitted by `recordHumanAction` (lambdas/shared/expense/recordHumanAction.ts)
 *    once per document, by the human write that flips isHumanOverride(record) from false to true. The
 *    UpdateCommand gains `ReturnValues: 'ALL_NEW'`; the emitter compares the returned record with and
 *    without its last humanActions entry. A missing / odd return value emits nothing. Vendor = stored
 *    vendorKey, 'Other' when missing. Emitted with Service 'api' (service from the function name:
 *    `...-Api` -> api, `...-EventHandler` -> event-handler).
 *  - D14 `ObservabilityWriteFailed`: emitted by `safely` (lambdas/shared/utils/safely.ts) when the
 *    wrapped write throws, rejects or times out, once per failure; NOT by `safelyRead`. Service for it
 *    comes from the same function-name rule (`...-EventHandler` -> event-handler, `...-Api` -> api).
 *
 * Real handlers, real bookExpense / submitCharge / expenseRepo over the in-memory fake table; QBO is a
 * stubbed fetch; the decision-item UpdateCommand is interpreted by the local `decisionFake`, which (unlike
 * the F5 one) honours `ReturnValues: 'ALL_NEW'` and returns `Attributes`. Synthetic data only.
 */
import { captureEmf, setKey, type EmfCapture } from '../helpers/emf'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda'

jest.mock('../../lambdas/shared/auth/getAuthToken', () => ({
  getAuthToken: jest.fn().mockResolvedValue('test-token'),
}))

import {
  ddbMock,
  UpdateCommand,
  installHarnessHooks,
  setup,
  fetchCalls,
  DOC_PK,
  DOC_ID,
  ISO_TS,
  type FakeTable,
} from '../helpers/handlerHarness'
import { logger } from '../../lambdas/shared/utils/logger'
import { safely, safelyRead } from '../../lambdas/shared/utils/safely'
import { recordHumanAction } from '../../lambdas/shared/expense/recordHumanAction'
import { approveVendor } from '../../lambdas/api/handlers/approveVendor'
import { correctAndSubmit } from '../../lambdas/api/handlers/correctAndSubmit'
import { getExpense } from '../../lambdas/api/handlers/getExpense'
import { retryExpenses } from '../../lambdas/api/handlers/retryExpenses'
import { setAccount } from '../../lambdas/api/handlers/setAccount'
import { skipExpenses } from '../../lambdas/api/handlers/skipExpenses'
import { submitExpenses } from '../../lambdas/api/handlers/submitExpenses'

installHarnessHooks()

let emf: EmfCapture
let warnSpy: jest.SpyInstance
beforeEach(() => {
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'Beta-BDK-ExpenseProcessor-Api'
  emf = captureEmf()
  warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  emf.stop()
  delete process.env.AWS_LAMBDA_FUNCTION_NAME
})

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
type Item = Record<string, unknown>
type Res = { statusCode: number; body: string }
const ROLLUP = 'Service,Environment'
const VENDOR_SET = `${ROLLUP},Vendor`

const ccf = () =>
  Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' })

/**
 * Local interpreter for the human-action UpdateCommand. `ret` decides what the write returns: by default
 * ALL_NEW honoured (`{ Attributes: <record after the write> }`).
 */
const decisionFake = (
  table: FakeTable,
  ret: (next: Item, input: Record<string, unknown>) => unknown = (next, input) =>
    input.ReturnValues === 'ALL_NEW' ? { Attributes: next } : {},
) => {
  ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).callsFake(async (input) => {
    const names: Record<string, string> = input.ExpressionAttributeNames ?? {}
    const values: Record<string, unknown> = input.ExpressionAttributeValues ?? {}
    const nm = (t: string) => names[t] ?? t
    const k = `${input.Key.pk}|${input.Key.sk}`
    const existing = table.store.get(k)

    const cond = input.ConditionExpression as string | undefined
    if (cond) {
      const m = /^attribute_not_exists\((#?\w+)\) OR size\((#?\w+)\) < (:\w+)$/.exec(cond)
      if (!m) throw new Error(`decisionFake: unsupported ConditionExpression: ${cond}`)
      const current = existing?.[nm(m[2])]
      const ok =
        current === undefined ||
        (Array.isArray(current) && current.length < (values[m[3]] as number))
      if (!ok) throw ccf()
    }

    const expr = input.UpdateExpression as string
    if (!expr.startsWith('SET ')) throw new Error(`decisionFake: bad UpdateExpression: ${expr}`)
    const next: Item = { ...(existing ?? input.Key) }
    for (const clause of expr.slice(4).split(/, (?=#?\w+ = )/)) {
      let m = /^(#?\w+) = list_append\(if_not_exists\((#?\w+), (:\w+)\), (:\w+)\)$/.exec(clause)
      if (m) {
        const base = (existing?.[nm(m[2])] ?? values[m[3]]) as unknown[]
        next[nm(m[1])] = [...base, ...(values[m[4]] as unknown[])]
        continue
      }
      m = /^(#?\w+) = if_not_exists\((#?\w+), (:\w+)\)$/.exec(clause)
      if (m) {
        next[nm(m[1])] = existing?.[nm(m[2])] ?? values[m[3]]
        continue
      }
      m = /^(#?\w+) = (:\w+)$/.exec(clause)
      if (m) {
        next[nm(m[1])] = values[m[2]]
        continue
      }
      throw new Error(`decisionFake: unsupported SET clause: ${clause}`)
    }
    table.store.set(k, next)
    return ret(next, input) as never
  })
}

// ── fixtures ──
const PAYLOAD = {
  docNumber: 'd',
  txnDate: '2026-01-02',
  paymentType: 'CreditCard',
  paymentAccountRef: { value: '41', name: 'Visa' },
  entityRef: { value: '55', name: 'Franz Bakery' },
  lines: [{ amount: 475.65, accountRef: { value: '80', name: 'COGS' }, description: 'x' }],
  privateNote: 'n',
}
const CONFIG = {
  pk: 'CONFIG#defaults',
  sk: 'v0',
  paymentAccountRef: { value: '41', name: 'Visa' },
}
const state = (id: string, over: Item = {}): Item => ({
  pk: `DOC#${id}`,
  sk: 'state',
  documentId: id,
  tenantId: 'bdk',
  status: 'ready',
  vendorName: 'franz-bakery',
  vendorDisplay: 'Franz Bakery',
  documentDate: '2026-01-02',
  amounts: ['$475.65'],
  qboVendorRef: { value: '55', name: 'Franz Bakery' },
  invoiceNumber: `INV-${id}`,
  qboPayload: PAYLOAD,
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})
type Machine = 'auto' | 'review' | 'skip' | 'hold'
const machine = (id: string, action: Machine, over: Item = {}): Item => ({
  pk: `DOC#${id}`,
  sk: 'decision',
  documentId: id,
  tenantId: 'bdk',
  recordedAt: '2026-01-01T00:00:01.000Z',
  decidedBy: { stage: 'intent', action, reasonCode: action === 'auto' ? 'bill' : 'other' },
  vendorKey: 'franz-bakery',
  ...over,
})

const evt = (body: unknown, documentId?: string) =>
  ({
    body: JSON.stringify(body),
    pathParameters: documentId ? { documentId } : undefined,
    requestContext: { authorizer: { jwt: { claims: {} } } },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer

const CORRECT_BODY = {
  vendorRef: { value: '55', name: 'Franz Bakery' },
  lines: [{ amount: '10.00', accountRef: { value: '80', name: 'COGS' } }],
  documentDate: '2026-01-02',
}
const mockVendorCreate = () => {
  global.fetch = jest.fn(async (url: unknown) => {
    fetchCalls.push({ url: String(url), method: 'POST', ddbCallsBefore: ddbMock.calls().length })
    return new Response(JSON.stringify({ id: '77', displayName: 'Acme' }), { status: 201 })
  }) as unknown as typeof fetch
}
const qboRejectsPurchases = () => {
  const base = global.fetch as jest.Mock
  global.fetch = jest.fn(async (input: unknown, init?: { method?: string }) => {
    if (String(input).includes('/purchases') && init?.method === 'POST') {
      fetchCalls.push({
        url: String(input),
        method: 'POST',
        ddbCallsBefore: ddbMock.calls().length,
      })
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

const boot = (seed: Item[], ret?: Parameters<typeof decisionFake>[1]) => {
  const table = setup({ rule: null, seed })
  decisionFake(table, ret)
  return table
}
const humanActionsOf = (table: FakeTable, id: string = DOC_ID) =>
  (table.get(`DOC#${id}`, 'decision')?.humanActions as Item[] | undefined) ?? []
const norm = (v: unknown) => JSON.parse(JSON.stringify(v).replace(ISO_TS, '<ts>'))
const overrides = () => emf.metrics('HumanOverride')
const overrideTotal = () => overrides().reduce((a, m) => a + m.value, 0)
const humanWrites = () =>
  ddbMock
    .commandCalls(UpdateCommand)
    .map((c) => c.args[0].input)
    .filter((i) => i.Key?.sk === 'decision' && /humanActions/.test(JSON.stringify(i)))

interface Scenario {
  name: string
  action: string
  seed: Item[]
  before?: () => void
  run: () => Promise<Res>
}
const scenarios: Scenario[] = [
  {
    name: 'submitExpenses (machine auto)',
    action: 'submit',
    seed: [state(DOC_ID), machine(DOC_ID, 'auto')],
    run: () => submitExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'retryExpenses (machine auto, failed booking)',
    action: 'retry',
    seed: [state(DOC_ID, { status: 'failed' }), machine(DOC_ID, 'auto')],
    run: () => retryExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'correctAndSubmit (machine review, submitted)',
    action: 'correct_and_submit',
    seed: [
      state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
      CONFIG,
      machine(DOC_ID, 'review'),
    ],
    run: () => correctAndSubmit(evt(CORRECT_BODY, DOC_ID), ddb) as Promise<Res>,
  },
  {
    name: 'setAccount (machine hold, submitted)',
    action: 'set_account',
    seed: [
      state(DOC_ID, { status: 'needs_input', needsInputType: 'pick_expense_account' }),
      CONFIG,
      machine(DOC_ID, 'hold'),
    ],
    run: () =>
      setAccount(
        evt({ documentId: DOC_ID, accountRef: { value: '80', name: 'COGS' } }),
        ddb,
      ) as Promise<Res>,
  },
  {
    name: 'skipExpenses (machine auto)',
    action: 'skip',
    seed: [state(DOC_ID), machine(DOC_ID, 'auto')],
    run: () => skipExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'approveVendor (machine auto)',
    action: 'approve_vendor',
    seed: [
      state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
      machine(DOC_ID, 'auto'),
    ],
    before: mockVendorCreate,
    run: () => approveVendor(evt({ documentId: DOC_ID, vendorName: 'Acme' }), ddb) as Promise<Res>,
  },
]

// ═══════════════════════════════════════════════════════════════════════════
describe('F6 api: HumanOverride fires on the write that flips the record to an override (D13)', () => {
  it.each(scenarios)(
    '1. $name: exactly one HumanOverride{Vendor=franz-bakery}, Service api',
    async (s) => {
      const table = boot(s.seed)
      s.before?.()

      const res = await s.run()

      expect(res.statusCode).toBe(200)
      expect(humanActionsOf(table).map((h) => h.action)).toEqual([s.action]) // the action took effect
      expect(overrides()).toHaveLength(1)
      expect(overrides()[0].value).toBe(1)
      expect(overrides()[0].unit).toBe('Count')
      expect(setKey(overrides()[0])).toBe(VENDOR_SET)
      expect(overrides()[0].dims).toEqual({
        Service: 'api',
        Environment: 'beta',
        Vendor: 'franz-bakery',
      })
      expect(overrides()[0].line.namespace).toBe('ExpenseProcessor')
    },
  )

  it('2. the human write asks DynamoDB for ReturnValues ALL_NEW (no extra read)', async () => {
    boot([state(DOC_ID), machine(DOC_ID, 'auto')])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    const writes = humanWrites()
    expect(writes).toHaveLength(1)
    expect(writes[0].ReturnValues).toBe('ALL_NEW')
    const reads = ddbMock
      .commandCalls(GetCommand)
      .filter((c) => c.args[0].input.Key?.sk === 'decision')
    expect(reads).toHaveLength(0)
  })

  it('3. a SECOND human action on an already-overridden record emits nothing more (real sequence: submit, then a retry)', async () => {
    const table = boot([state(DOC_ID), machine(DOC_ID, 'auto')])
    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)
    expect(overrideTotal()).toBe(1)

    table.store.set(
      `${DOC_PK}|state`,
      state(DOC_ID, { status: 'failed', invoiceNumber: 'INV-NEW' }),
    )
    const res = await retryExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(res.statusCode).toBe(200)
    expect(humanActionsOf(table)).toHaveLength(2)
    expect(overrideTotal()).toBe(1)
  })

  it('4. already overridden before this write (seeded humanActions): a new skip emits nothing', async () => {
    boot([
      state(DOC_ID),
      machine(DOC_ID, 'auto', {
        humanActions: [
          { action: 'submit', at: '2026-01-01T00:00:05.000Z', ledgerResult: 'submitted' },
        ],
      }),
    ])

    const res = await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ skipped: 1 })
    expect(overrideTotal()).toBe(0)
  })

  it('5. machine review: a FAILED human booking is not an override (nothing); the next SUCCESSFUL one flips it (one)', async () => {
    const table = boot([state(DOC_ID, { status: 'failed' }), machine(DOC_ID, 'review')])
    qboRejectsPurchases()
    await retryExpenses(evt({ documentIds: [DOC_ID] }), ddb)
    expect(humanActionsOf(table)).toHaveLength(1)
    expect(humanActionsOf(table)[0].ledgerResult).toBe('failed')
    expect(overrideTotal()).toBe(0)

    table.store.set(`${DOC_PK}|state`, state(DOC_ID, { status: 'failed', invoiceNumber: 'INV-OK' }))
    global.fetch = jest.fn(async (input: unknown) => {
      fetchCalls.push({ url: String(input), method: 'POST', ddbCallsBefore: 0 })
      const body = String(input).includes('/oauth2/token')
        ? { access_token: 't', expires_in: 3600, token_type: 'Bearer' }
        : { id: 'P-1', docNumber: 'D-1' }
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      }
    }) as unknown as typeof fetch
    await retryExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(humanActionsOf(table).map((h) => h.ledgerResult)).toEqual(['failed', 'submitted'])
    expect(overrideTotal()).toBe(1)
  })

  it.each([
    ['machine skip + human skip (a human skip agrees)', [state(DOC_ID), machine(DOC_ID, 'skip')]],
    ['machine review + human skip', [state(DOC_ID), machine(DOC_ID, 'review')]],
    ['machine hold + human skip', [state(DOC_ID), machine(DOC_ID, 'hold')]],
  ])('6. %s: no HumanOverride', async (_n, seed) => {
    const table = boot(seed as Item[])

    const res = await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ skipped: 1 })
    expect(humanActionsOf(table).map((h) => h.action)).toEqual(['skip'])
    expect(overrideTotal()).toBe(0)
  })

  it('7. machine review + approve_vendor: not an override', async () => {
    const table = boot([
      state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
      machine(DOC_ID, 'review'),
    ])
    mockVendorCreate()

    const res = await approveVendor(evt({ documentId: DOC_ID, vendorName: 'Acme' }), ddb)

    expect(res.statusCode).toBe(200)
    expect(humanActionsOf(table)).toHaveLength(1)
    expect(overrideTotal()).toBe(0)
  })

  it('8. the human action happened BEFORE the machine decision (recordedAt later than the action): not an override (#20 regression)', async () => {
    const table = boot([
      state(DOC_ID),
      machine(DOC_ID, 'auto', { recordedAt: '2999-01-01T00:00:00.000Z' }),
    ])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(humanActionsOf(table)).toHaveLength(1)
    expect(overrideTotal()).toBe(0)
  })

  it('9. no machine decision at all (item created by the human write alone): nothing emitted, response fine', async () => {
    const table = boot([state(DOC_ID)])

    const res = await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 1 })
    expect(humanActionsOf(table)).toHaveLength(1)
    expect(overrideTotal()).toBe(0)
  })

  it('10. a decision item without decidedBy (intent only): nothing emitted', async () => {
    boot([state(DOC_ID), machine(DOC_ID, 'auto', { decidedBy: undefined })])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(overrideTotal()).toBe(0)
  })

  it.each([
    ['vendorKey missing', undefined],
    ['vendorKey empty', ''],
    ['vendorKey not a string', 42],
  ])('11. %s: Vendor is "Other"', async (_n, vk) => {
    boot([state(DOC_ID), machine(DOC_ID, 'auto', { vendorKey: vk })])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(overrides()).toHaveLength(1)
    expect(overrides()[0].dims.Vendor).toBe('Other')
  })

  it('12. no other field of the stored decision item (rationale, invoice number, ids, tenant) reaches the metric', async () => {
    boot([
      state(DOC_ID),
      machine(DOC_ID, 'auto', {
        intent: { intentRationale: 'SYNTHETIC rationale INV-1', invoiceNumber: 'INV-1' },
        ledger: { result: 'submitted', at: 'SYNTHETIC' },
      }),
    ])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    const text = emf.text()
    for (const needle of ['SYNTHETIC', 'INV-', 'Franz Bakery', '475.65', DOC_ID, 'bdk']) {
      expect(text).not.toContain(needle)
    }
  })
})

describe('F6 api: odd or missing return value emits nothing and never fails the action', () => {
  const baseline = async () => {
    const table = boot([state(DOC_ID), machine(DOC_ID, 'auto')])
    const res = (await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)) as Res
    return { res, table }
  }

  it.each([
    ['no Attributes key', () => ({})],
    ['Attributes null', () => ({ Attributes: null })],
    ['Attributes a string', () => ({ Attributes: 'SYNTHETIC' })],
    [
      'Attributes without humanActions',
      () => ({ Attributes: { decidedBy: { action: 'auto' }, vendorKey: 'x' } }),
    ],
    [
      'humanActions not an array',
      () => ({
        Attributes: {
          decidedBy: { action: 'auto' },
          humanActions: 'x',
          recordedAt: '2026-01-01T00:00:01.000Z',
        },
      }),
    ],
    ['undefined response', () => undefined],
  ])('13. %s', async (_n, ret) => {
    const ok = await baseline()
    ddbMock.reset()
    emf.clear()
    const table = boot([state(DOC_ID), machine(DOC_ID, 'auto')], ret as never)

    const res = (await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)) as Res

    expect(res.statusCode).toBe(200)
    expect(norm(JSON.parse(res.body))).toEqual(norm(JSON.parse(ok.res.body)))
    expect(norm(table.get(DOC_PK, 'state'))).toEqual(norm(ok.table.get(DOC_PK, 'state')))
    expect(overrideTotal()).toBe(0)
    expect(warnSpy.mock.calls.filter((c) => c[0] === 'Metrics emission failed')).toHaveLength(0)
  })

  it('14. the human write rejects: no HumanOverride, ObservabilityWriteFailed=1 (Service api), response and state identical to the success run', async () => {
    const ok = await baseline()
    expect(overrideTotal()).toBe(1)
    ddbMock.reset()
    emf.clear()
    const table = setup({ rule: null, seed: [state(DOC_ID), machine(DOC_ID, 'auto')] })
    ddbMock
      .on(UpdateCommand, { Key: { sk: 'decision' } })
      .rejects(Object.assign(new Error('SYNTHETIC boom'), { name: 'ThrottlingException' }))

    const res = (await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)) as Res

    expect(res.statusCode).toBe(200)
    expect(norm(JSON.parse(res.body))).toEqual(norm(JSON.parse(ok.res.body)))
    expect(norm(table.get(DOC_PK, 'state'))).toEqual(norm(ok.table.get(DOC_PK, 'state')))
    expect(overrideTotal()).toBe(0)
    const failed = emf.metrics('ObservabilityWriteFailed')
    expect(failed).toHaveLength(1)
    expect(failed[0].value).toBe(1)
    expect(failed[0].dims).toEqual({ Service: 'api', Environment: 'beta' })
  })

  it('15. emission fails (Metrics throws): the response, state and stored humanActions are byte-identical to a clean run, ONE warn, no error', async () => {
    const ok = await baseline()
    ddbMock.reset()
    emf.clear()
    warnSpy.mockClear()
    const table = boot([state(DOC_ID), machine(DOC_ID, 'auto')])
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw Object.assign(new Error('SYNTHETIC-SECRET'), { name: 'SyntheticMetricsError' })
    })

    const res = (await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)) as Res

    expect(res.statusCode).toBe(ok.res.statusCode)
    expect(norm(JSON.parse(res.body))).toEqual(norm(JSON.parse(ok.res.body)))
    expect(norm(table.get(DOC_PK, 'state'))).toEqual(norm(ok.table.get(DOC_PK, 'state')))
    expect(norm(humanActionsOf(table))).toEqual(norm(humanActionsOf(ok.table)))
    expect(emf.lines()).toHaveLength(0)
    const warns = warnSpy.mock.calls.filter((c) => c[0] === 'Metrics emission failed')
    expect(warns).toEqual([['Metrics emission failed', { errorName: 'SyntheticMetricsError' }]])
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('SYNTHETIC-SECRET')
  })
})

describe('F6 api: bulk', () => {
  it('16. a batch emits one HumanOverride per flipped document (by vendor); documents that are not overrides, not found or refused emit none', async () => {
    boot([
      state('A'),
      machine('A', 'auto', { vendorKey: 'franz-bakery' }),
      state('B'),
      machine('B', 'auto', { vendorKey: 'other-vendor' }),
      state('C'), // no machine decision
      state('D', { status: 'submitted' }), // refused: nothing recorded
      machine('D', 'auto'),
      state('E'),
      machine('E', 'auto', { vendorKey: 'franz-bakery' }),
    ])

    const res = await submitExpenses(
      evt({ documentIds: ['A', 'B', 'C', 'D', 'MISSING', 'E'] }),
      ddb,
    )

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 4 })
    expect(overrideTotal()).toBe(3)
    const byVendor: Record<string, number> = {}
    for (const m of overrides()) byVendor[m.dims.Vendor] = (byVendor[m.dims.Vendor] ?? 0) + m.value
    expect(byVendor).toEqual({ 'franz-bakery': 2, 'other-vendor': 1 })
  })

  it('17. a duplicated id in one request flips once: one HumanOverride', async () => {
    boot([state('A'), machine('A', 'auto')])

    await submitExpenses(evt({ documentIds: ['A', 'A'] }), ddb)

    expect(overrideTotal()).toBe(1)
  })

  it('18. bulk skip of machine-auto documents emits per skipped document', async () => {
    boot([
      state('A'),
      machine('A', 'auto'),
      state('B'),
      machine('B', 'auto'),
      state('C', { status: 'submitted' }),
    ])

    await skipExpenses(evt({ documentIds: ['A', 'B', 'C'] }), ddb)

    expect(overrideTotal()).toBe(2)
  })

  it('19. one failing write in a batch: the others still emit, results unchanged', async () => {
    const table = boot([state('A'), machine('A', 'auto'), state('B'), machine('B', 'auto')])
    ddbMock
      .on(UpdateCommand, { Key: { pk: 'DOC#A', sk: 'decision' } })
      .rejects(new Error('SYNTHETIC boom'))

    const res = await submitExpenses(evt({ documentIds: ['A', 'B'] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 2 })
    expect(table.get('DOC#A', 'state')?.status).toBe('submitted')
    expect(overrideTotal()).toBe(1)
    expect(emf.metrics('ObservabilityWriteFailed')).toHaveLength(1)
  })
})

describe('F6 api: end to end with the real machine record', () => {
  it('documented: once per flip, not once per document', async () => {
    // A document that was already flipped once (an earlier human action, metric already emitted), then
    // reprocessed: the machine record is rewritten with a newer recordedAt, so isHumanOverride is false
    // again. The next human booking action flips it a second time, and a second HumanOverride goes out.
    // Only Date is faked, pinned to explicit instants, so ordering never depends on wall-clock waits.
    const FAKE_ALL = [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
      'performance',
      'hrtime',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
    ] as const
    jest.useFakeTimers({ doNotFake: [...FAKE_ALL], now: new Date('2026-03-01T00:00:00.000Z') })
    try {
      const table = boot([state(DOC_ID), machine(DOC_ID, 'auto')]) // machine recordedAt 2026-01-01
      await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb) // flip 1 at 2026-03-01
      expect(overrideTotal()).toBe(1)
      expect(humanActionsOf(table)).toHaveLength(1)

      // reprocess: new recordedAt/decidedBy (humanActions are kept), state back to ready
      const rewrittenAt = '2026-03-02T00:00:00.000Z'
      table.store.set(`DOC#${DOC_ID}|decision`, {
        ...table.store.get(`DOC#${DOC_ID}|decision`)!,
        recordedAt: rewrittenAt,
        decidedBy: { stage: 'intent', action: 'auto', reasonCode: 'bill' },
      })
      table.store.set(`DOC#${DOC_ID}|state`, state(DOC_ID))
      jest.setSystemTime(new Date('2026-03-03T00:00:00.000Z')) // the next human action is strictly later than rewrittenAt
      emf.clear()

      await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb) // flip 2

      expect(humanActionsOf(table)).toHaveLength(2)
      expect(overrideTotal()).toBe(1) // a second metric for the same document
      expect(overrides()[0].dims.Vendor).toBe('franz-bakery')

      // a third action while still an override does not flip again
      emf.clear()
      table.store.set(`DOC#${DOC_ID}|state`, state(DOC_ID))
      await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)
      expect(humanActionsOf(table)).toHaveLength(3)
      expect(overrideTotal()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('20. cap reached (50 entries): the write is dropped silently, no HumanOverride and no ObservabilityWriteFailed', async () => {
    const entries = Array.from({ length: 50 }, () => ({
      action: 'skip',
      at: '2026-01-01T00:00:00.500Z',
    }))
    boot([state(DOC_ID), machine(DOC_ID, 'auto', { humanActions: entries })])

    const res = await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 1 })
    expect(overrideTotal()).toBe(0)
    expect(emf.metrics('ObservabilityWriteFailed')).toHaveLength(0)
  })

  it('21. a refused booking records nothing and emits nothing', async () => {
    boot([state(DOC_ID, { status: 'submitted' }), machine(DOC_ID, 'auto')])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(humanWrites()).toHaveLength(0)
    expect(emf.lines()).toHaveLength(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F6 api: ObservabilityWriteFailed comes from `safely`, not `safelyRead` (D14)', () => {
  const failed = () => emf.metrics('ObservabilityWriteFailed')

  it('22. recordHumanAction with a rejecting ddb: resolves, one ObservabilityWriteFailed in the rollup set', async () => {
    ddbMock.reset()
    ddbMock
      .on(UpdateCommand)
      .rejects(
        Object.assign(new Error('SYNTHETIC'), { name: 'ProvisionedThroughputExceededException' }),
      )

    await expect(recordHumanAction(ddb, 'tbl', 'A', 'skip')).resolves.toBeUndefined()

    expect(failed()).toHaveLength(1)
    expect(setKey(failed()[0])).toBe(ROLLUP)
    expect(failed()[0].dims).toEqual({ Service: 'api', Environment: 'beta' })
    expect(failed()[0].unit).toBe('Count')
    expect(failed()[0].value).toBe(1)
  })

  it('23. the cap (ConditionalCheckFailed) is a deliberate drop, not a failed write: nothing emitted', async () => {
    ddbMock.reset()
    ddbMock.on(UpdateCommand).rejects(ccf())

    await expect(recordHumanAction(ddb, 'tbl', 'A', 'skip')).resolves.toBeUndefined()

    expect(failed()).toHaveLength(0)
  })

  it('24. a refused booking records nothing and emits nothing', async () => {
    ddbMock.reset()

    await recordHumanAction(ddb, 'tbl', 'A', 'submit', 'refused')

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(failed()).toHaveLength(0)
  })

  it.each([
    [
      'throws synchronously',
      () => {
        throw new Error('SYNTHETIC')
      },
    ],
    ['rejects', () => Promise.reject(new Error('SYNTHETIC'))],
  ])('25. safely: fn %s -> exactly one ObservabilityWriteFailed, no throw', async (_n, fn) => {
    await expect(safely('Observability write failed', fn as never)).resolves.toBeUndefined()

    expect(failed()).toHaveLength(1)
    expect(failed()[0].value).toBe(1)
  })

  it('26. safely: a write that hangs past the timeout counts once; its late rejection does not count again', async () => {
    let rejectLate: (e: Error) => void = () => undefined
    const hang = new Promise<void>((_r, rej) => {
      rejectLate = rej
    })

    await safely('Observability write failed', () => hang, 20)
    expect(failed()).toHaveLength(1)

    rejectLate(new Error('SYNTHETIC late'))
    await new Promise((r) => setTimeout(r, 30))
    expect(failed()).toHaveLength(1)
  })

  it('27. safely: a successful write emits nothing', async () => {
    await safely('Observability write failed', async () => undefined)
    expect(emf.lines()).toHaveLength(0)
  })

  it('28. safelyRead: a failing or timed-out read emits NOTHING and returns undefined', async () => {
    await expect(
      safelyRead('Decision read failed', async () => {
        throw new Error('SYNTHETIC')
      }),
    ).resolves.toBeUndefined()
    await expect(
      safelyRead('Decision read failed', () => new Promise<never>(() => undefined), 20),
    ).resolves.toBeUndefined()

    expect(failed()).toHaveLength(0)
  })

  it('29. getExpense with a rejecting decision read: 200, state-only body, no ObservabilityWriteFailed', async () => {
    boot([state(DOC_ID, { status: 'needs_input' })])
    ddbMock.on(GetCommand, { Key: { sk: 'decision' } }).rejects(new Error('SYNTHETIC read down'))

    const res = (await getExpense(evt(undefined, DOC_ID), ddb)) as Res

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).not.toHaveProperty('decidedBy')
    expect(failed()).toHaveLength(0)
  })

  it('30. safely still never throws when the emitter itself fails (Metrics throws): one emission warn, no recursion', async () => {
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw new Error('SYNTHETIC')
    })

    await expect(
      safely('Observability write failed', () => {
        throw new Error('SYNTHETIC write')
      }),
    ).resolves.toBeUndefined()

    expect(warnSpy.mock.calls.filter((c) => c[0] === 'Metrics emission failed')).toHaveLength(1)
  })

  it('31. Service follows the function name: an event-handler function reports Service event-handler', async () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'Prod-BDK-ExpenseProcessor-EventHandler'

    await safely('Observability write failed', () => {
      throw new Error('SYNTHETIC')
    })

    expect(failed()[0].dims).toEqual({ Service: 'event-handler', Environment: 'prod' })
  })
})
