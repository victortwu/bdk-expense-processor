/**
 * F5 (bdk-expense-processor#20, REQ-OBS-5), human path: after a human action takes effect, the API
 * handler appends ONE entry `{ action, at, ledgerResult? }` to `humanActions` on the DECISION item
 * (`{pk: DOC#id, sk: 'decision'}`), never on the state item.
 *
 * Contract (the implementer follows these tests):
 *  - One UpdateCommand on `decisionKey(documentId)`:
 *      UpdateExpression:    SET #humanActions = list_append(if_not_exists(#humanActions, :empty), :entry),
 *                               #documentId = if_not_exists(#documentId, :documentId)
 *      ConditionExpression: attribute_not_exists(#humanActions) OR size(#humanActions) < :cap   (:cap = 50)
 *      :empty = [], :entry = [ { action, at, ledgerResult? } ] (exactly one entry), :documentId = the id.
 *    Placeholder names are free; the SHAPE is pinned by the local interpreter below, which (like the
 *    shared fakeTable) throws on any expression it does not know. It never SETs status/updatedAt or a
 *    machine field (decidedBy, ledger, vendorKey, intent, overrides, recordedAt, tenantId).
 *  - Actions: correct_and_submit (correctAndSubmit), set_account (setAccount), submit / retry (bulkBook,
 *    per document), skip (skipExpenses, per document actually skipped), approve_vendor (approveVendor,
 *    only when the transition succeeded). ledgerResult (booking actions only) = the bookExpense outcome
 *    kind submitted | failed | duplicate | conflict. A 'refused' outcome, a 400/404/409 pre-check, a
 *    transition that did not happen, a throwing bookExpense: NOTHING is recorded.
 *  - The write is `safely`-isolated, issued after the outcome is known and the state is written, and
 *    awaited (bounded by the 2000 ms safely timeout) before the handler returns. A rejecting, throwing
 *    or hanging write leaves status, body, booking and state byte-identical to a run where it succeeds.
 *  - Entry holds only { action, at, ledgerResult? }: no request free text.
 *  - Machine rewrites are flat SETs of their own fields, so `humanActions` survives a reprocess.
 *
 * Real handlers, real bookExpense / submitCharge / expenseRepo over the in-memory fake table; QBO is a
 * stubbed fetch; the decision-item UpdateCommand is interpreted by the local `decisionFake`. Synthetic data only.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda'

jest.mock('../../lambdas/shared/auth/getAuthToken', () => ({
  getAuthToken: jest.fn().mockResolvedValue('test-token'),
}))

import {
  ddbMock,
  UpdateCommand,
  installHarnessHooks,
  resetMocks,
  setup,
  invoke,
  modelSays,
  bill,
  nonDecisionSequence,
  installFetch,
  RULE,
  fetchCalls,
  purchasePosts,
  obsFailureLogs,
  DOC_PK,
  DOC_ID,
  ISO_TS,
  type FakeTable,
} from '../helpers/handlerHarness'
import * as bookExpenseModule from '../../lambdas/shared/booking/bookExpense'
import * as listCacheModule from '../../lambdas/shared/qbo/listCache'
import { approveVendor } from '../../lambdas/api/handlers/approveVendor'
import { correctAndSubmit } from '../../lambdas/api/handlers/correctAndSubmit'
import { getExpense } from '../../lambdas/api/handlers/getExpense'
import { retryExpenses } from '../../lambdas/api/handlers/retryExpenses'
import { setAccount } from '../../lambdas/api/handlers/setAccount'
import { skipExpenses } from '../../lambdas/api/handlers/skipExpenses'
import { submitExpenses } from '../../lambdas/api/handlers/submitExpenses'
import { recordDecision } from '../../lambdas/shared/expense/decisionRecord'
import { isHumanOverride } from '../../lambdas/shared/expense/overrides'

installHarnessHooks()
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
type Item = Record<string, unknown>
type Res = { statusCode: number; body: string }

// ── local interpreter for the one new expression shape (the shared fakeTable does not know list_append) ──
const ccf = () =>
  Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' })

const decisionFake = (table: FakeTable) => {
  ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).callsFake(async (input) => {
    const names: Record<string, string> = input.ExpressionAttributeNames ?? {}
    const values: Record<string, unknown> = input.ExpressionAttributeValues ?? {}
    const nm = (t: string) => names[t] ?? t
    const k = `${input.Key.pk}|${input.Key.sk}`
    const existing = table.store.get(k)

    const cond = input.ConditionExpression as string | undefined
    if (cond) {
      const m =
        /^attribute_not_exists\((#?\w+)\) OR size\((#?\w+)\) < (:\w+)$/.exec(cond) ??
        /^size\((#?\w+)\) < (:\w+) OR attribute_not_exists\((#?\w+)\)$/.exec(cond)
      if (!m) throw new Error(`decisionFake: unsupported ConditionExpression: ${cond}`)
      const [field, cap] = m[0].startsWith('size') ? [m[1], m[2]] : [m[2], m[3]]
      const current = existing?.[nm(field)]
      const ok =
        current === undefined ||
        (Array.isArray(current) && current.length < (values[cap] as number))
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
    for (const t of Object.keys(names)) {
      if (!new RegExp(`${t}(?!\\w)`).test(`${expr} ${cond ?? ''}`)) throw new Error(`unused ${t}`)
    }
    table.store.set(k, next)
    return {}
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
  invoiceNumber: `INV-${id}`, // distinct charge key per document (no accidental duplicate)
  qboPayload: PAYLOAD,
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})
const MACHINE: Item = {
  pk: DOC_PK,
  sk: 'decision',
  documentId: DOC_ID,
  tenantId: 'bdk',
  recordedAt: '2026-01-01T00:00:01.000Z',
  decidedBy: { stage: 'intent', action: 'auto', reasonCode: 'bill', outcome: 'book' },
  ledger: { result: 'failed', at: '2026-01-01T00:00:02.000Z' },
  vendorKey: 'franz-bakery',
  intent: {
    financialIntent: 'bill',
    referencedInvoiceNumbers: [],
    intentConfidence: 'high',
    intentRationale: 'SYNTHETIC',
    source: 'model',
  },
}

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

interface Scenario {
  name: string
  action: string
  /** seed rows for DOC_ID */
  seed: Item[]
  run: () => Promise<Res>
  ledgerResult?: string
  before?: () => void
}
const scenarios: Scenario[] = [
  {
    name: 'submitExpenses',
    action: 'submit',
    ledgerResult: 'submitted',
    seed: [state(DOC_ID)],
    run: () => submitExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'retryExpenses',
    action: 'retry',
    ledgerResult: 'submitted',
    seed: [state(DOC_ID, { status: 'failed' })],
    run: () => retryExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'correctAndSubmit',
    action: 'correct_and_submit',
    ledgerResult: 'submitted',
    seed: [state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }), CONFIG],
    run: () => correctAndSubmit(evt(CORRECT_BODY, DOC_ID), ddb) as Promise<Res>,
  },
  {
    name: 'setAccount',
    action: 'set_account',
    ledgerResult: 'submitted',
    seed: [
      state(DOC_ID, { status: 'needs_input', needsInputType: 'pick_expense_account' }),
      CONFIG,
    ],
    run: () =>
      setAccount(
        evt({ documentId: DOC_ID, accountRef: { value: '80', name: 'COGS' } }),
        ddb,
      ) as Promise<Res>,
  },
  {
    name: 'skipExpenses',
    action: 'skip',
    seed: [state(DOC_ID)],
    run: () => skipExpenses(evt({ documentIds: [DOC_ID] }), ddb) as Promise<Res>,
  },
  {
    name: 'approveVendor',
    action: 'approve_vendor',
    seed: [state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' })],
    before: mockVendorCreate,
    run: () => approveVendor(evt({ documentId: DOC_ID, vendorName: 'Acme' }), ddb) as Promise<Res>,
  },
]

const boot = (seed: Item[]) => {
  const table = setup({ rule: null, seed })
  decisionFake(table)
  return table
}
const humanActionsOf = (table: FakeTable, id: string = DOC_ID) =>
  (table.get(`DOC#${id}`, 'decision')?.humanActions as Item[] | undefined) ?? []
/** Every UpdateCommand input on a decision key. */
const decisionWrites = () =>
  ddbMock
    .commandCalls(UpdateCommand)
    .map((c) => c.args[0].input)
    .filter((i) => i.Key?.sk === 'decision')
/** Decision writes made by a HUMAN action (those that touch humanActions). */
const humanWrites = () =>
  decisionWrites().filter(
    (i) =>
      /humanActions|list_append/.test(i.UpdateExpression ?? '') ||
      JSON.stringify(i.ExpressionAttributeNames ?? {}).includes('humanActions'),
  )
const norm = (v: unknown) => JSON.parse(JSON.stringify(v).replace(ISO_TS, '<ts>'))

/** Everything about a run that must not change when the observability write misbehaves. */
const fingerprint = (table: FakeTable, res: Res, ids: string[] = [DOC_ID]) => ({
  res: { statusCode: res.statusCode, body: norm(JSON.parse(res.body)) },
  states: ids.map((id) => norm(table.get(`DOC#${id}`, 'state'))),
  markers: [...table.store.keys()].filter((k) => k.endsWith('|marker')),
  seq: nonDecisionSequence(),
  fetches: fetchCalls.map((c) => `${c.method ?? 'GET'} ${c.url}`),
  posts: purchasePosts(),
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: one entry per action that took effect', () => {
  it.each(scenarios)(
    '$name records exactly { action: $action, at[, ledgerResult] } on the decision item',
    async (s) => {
      const table = boot(s.seed)
      s.before?.()
      const t0 = Date.now()

      const res = await s.run()

      expect(res.statusCode).toBe(200)
      const entries = humanActionsOf(table)!
      expect(entries).toHaveLength(1)
      const [entry] = entries
      expect(Object.keys(entry).sort()).toEqual(
        s.ledgerResult ? ['action', 'at', 'ledgerResult'] : ['action', 'at'],
      )
      expect(entry.action).toBe(s.action)
      expect(entry.at).toMatch(ISO)
      expect(Date.parse(entry.at as string)).toBeGreaterThanOrEqual(t0)
      expect(Date.parse(entry.at as string)).toBeLessThanOrEqual(Date.now())
      if (s.ledgerResult) expect(entry.ledgerResult).toBe(s.ledgerResult)
    },
  )

  it.each(scenarios)(
    '$name: ONE decision UpdateCommand, list_append + size cap, nothing else touched',
    async (s) => {
      boot(s.seed)
      s.before?.()

      await s.run()

      const writes = humanWrites()
      expect(writes).toHaveLength(1)
      const w = writes[0]
      expect(w.Key).toEqual({ pk: DOC_PK, sk: 'decision' })
      expect(w.UpdateExpression).toMatch(/list_append\(if_not_exists\(#?\w+, :\w+\), :\w+\)/)
      expect(w.ConditionExpression).toMatch(/size\(#?\w+\) < :\w+/)
      expect(Object.values(w.ExpressionAttributeValues ?? {})).toEqual(
        expect.arrayContaining([50, []]),
      )
      const names = Object.values(w.ExpressionAttributeNames ?? {}).sort()
      expect(names).toEqual(['documentId', 'humanActions'])
      expect(w.UpdateExpression).not.toMatch(
        /status|updatedAt|decidedBy|ledger|vendorKey|intent|overrides|recordedAt|tenantId|REMOVE/,
      )
      // no write of any kind to the state item carries humanActions
      for (const c of ddbMock.commandCalls(UpdateCommand)) {
        const i = c.args[0].input
        if (i.Key?.sk === 'state') expect(JSON.stringify(i)).not.toContain('humanActions')
      }
    },
  )

  it.each(scenarios)(
    '$name: decision item did not exist -> created with ONLY { pk, sk, documentId, humanActions } (no status / updatedAt, D1)',
    async (s) => {
      const table = boot(s.seed)
      s.before?.()

      await s.run()

      const item = table.get(DOC_PK, 'decision')!
      expect(Object.keys(item).sort()).toEqual(['documentId', 'humanActions', 'pk', 'sk'])
      expect(item.documentId).toBe(DOC_ID)
      expect(item).not.toHaveProperty('status')
      expect(item).not.toHaveProperty('updatedAt')
    },
  )

  it.each(scenarios)(
    '$name: existing machine decision is untouched, human entry appended after it',
    async (s) => {
      const table = boot([...s.seed, MACHINE])
      s.before?.()

      await s.run()

      const { humanActions, ...rest } = table.get(DOC_PK, 'decision')!
      expect(rest).toEqual(MACHINE)
      expect((humanActions as Item[]).map((e) => e.action)).toEqual([s.action])
    },
  )

  it.each(scenarios)(
    '$name: the state item never gains humanActions, ledger or vendorKey',
    async (s) => {
      const table = boot(s.seed)
      s.before?.()

      await s.run()

      const st = table.get(DOC_PK, 'state')!
      for (const f of ['humanActions', 'ledger', 'vendorKey']) expect(st).not.toHaveProperty(f)
    },
  )

  it.each(scenarios)(
    '$name: the write comes AFTER the action took effect (state written, QBO POST done)',
    async (s) => {
      const table = boot(s.seed)
      s.before?.()
      const seen: { status?: unknown; fetches: number }[] = []
      const orig = table.store.set.bind(table.store)
      table.store.set = ((k: string, v: Item) => {
        if (k.endsWith('|decision'))
          seen.push({ status: table.get(DOC_PK, 'state')?.status, fetches: fetchCalls.length })
        return orig(k, v)
      }) as typeof table.store.set

      await s.run()

      expect(seen).toHaveLength(1)
      const expected: Record<string, string> = {
        submit: 'submitted',
        retry: 'submitted',
        correct_and_submit: 'submitted',
        set_account: 'submitted',
        skip: 'skipped',
        approve_vendor: 'pending_validation',
      }
      expect(seen[0].status).toBe(expected[s.action])
      if (s.ledgerResult) expect(seen[0].fetches).toBeGreaterThan(0)
    },
  )

  it('appends in order; earlier entries kept; a second action does not recreate or reset the list', async () => {
    const table = boot([state(DOC_ID, { status: 'failed' })])

    await retryExpenses(evt({ documentIds: [DOC_ID] }), ddb)
    const first = [...humanActionsOf(table)!]
    table.put({ ...table.get(DOC_PK, 'state')!, status: 'ready' })
    await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    const entries = humanActionsOf(table)!
    expect(entries.map((e) => e.action)).toEqual(['retry', 'skip'])
    expect(entries[0]).toEqual(first[0])
  })

  it('an existing decision item without humanActions (older machine record) gets the list created', async () => {
    const table = boot([state(DOC_ID), MACHINE])
    expect(MACHINE).not.toHaveProperty('humanActions')

    await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(humanActionsOf(table)).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: ledgerResult is the bookExpense outcome kind', () => {
  const bookers = scenarios.filter((s) => s.ledgerResult)

  it.each(bookers)(
    '$name: QBO rejects the booking -> response unchanged (502), ledgerResult "failed"',
    async (s) => {
      const table = boot(s.seed)
      qboRejectsPurchases()

      const res = await s.run()

      // bulk endpoints answer 200 with per-document failure; single endpoints answer 502
      if (['submit', 'retry'].includes(s.action))
        expect(JSON.parse(res.body)).toMatchObject({ failed: 1 })
      else expect(res.statusCode).toBe(502)
      expect(table.get(DOC_PK, 'state')?.status).toBe('failed')
      expect(humanActionsOf(table)).toEqual([
        { action: s.action, at: expect.stringMatching(ISO), ledgerResult: 'failed' },
      ])
    },
  )

  it.each(
    bookers.flatMap((s) =>
      [
        ['duplicate', { kind: 'duplicate', existingPurchaseId: 'EXISTING-1' }],
        ['duplicate', { kind: 'duplicate' }], // charge reserved by another in-flight booking
        ['conflict', { kind: 'conflict', result: { success: true, qboPurchaseId: 'P-9' } }],
      ].map(([kind, outcome]) => [s.name, kind, outcome, s] as const),
    ),
  )('%s: outcome %s is recorded verbatim (%j)', async (_n, kind, outcome, s) => {
    const table = boot(s.seed)
    jest.spyOn(bookExpenseModule, 'bookExpense').mockResolvedValue(outcome as never)

    await s.run()

    expect(humanActionsOf(table)).toEqual([
      { action: s.action, at: expect.stringMatching(ISO), ledgerResult: kind },
    ])
  })

  it.each(bookers)(
    '$name: outcome "refused" records NOTHING (no action took effect), no decision item is created',
    async (s) => {
      const table = boot(s.seed)
      jest
        .spyOn(bookExpenseModule, 'bookExpense')
        .mockResolvedValue({ kind: 'refused', reason: 'skipped_requires_override' } as never)

      await s.run()

      expect(humanWrites()).toHaveLength(0)
      expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    },
  )

  it.each(bookers)(
    '$name: bookExpense throws -> error path unchanged, NOTHING recorded',
    async (s) => {
      const table = boot(s.seed)
      jest.spyOn(bookExpenseModule, 'bookExpense').mockRejectedValue(new Error('SYNTHETIC boom'))
      jest.spyOn(console, 'error').mockImplementation(() => undefined)

      const res = await s.run()

      expect(humanWrites()).toHaveLength(0)
      expect(table.get(DOC_PK, 'decision')).toBeUndefined()
      if (['submit', 'retry'].includes(s.action))
        expect(JSON.parse(res.body)).toMatchObject({ failed: 1 })
      else expect(res.statusCode).toBe(500)
    },
  )

  it('real refusal: correct-and-submit on a submitted expense without override -> 409, nothing recorded, no QBO call', async () => {
    const table = boot([state(DOC_ID, { status: 'submitted', qboPurchaseId: 'P-1' }), CONFIG])

    const res = await correctAndSubmit(evt(CORRECT_BODY, DOC_ID), ddb)

    expect(res.statusCode).toBe(409)
    expect(humanWrites()).toHaveLength(0)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(purchasePosts()).toBe(0)
  })

  it('correct-and-submit WITH override on a submitted expense is a human action: recorded with the outcome', async () => {
    const table = boot([state(DOC_ID, { status: 'submitted', qboPurchaseId: 'P-1' }), CONFIG])

    const res = await correctAndSubmit(evt({ ...CORRECT_BODY, override: true }, DOC_ID), ddb)

    expect(res.statusCode).toBe(200)
    expect(humanActionsOf(table)).toEqual([
      { action: 'correct_and_submit', at: expect.stringMatching(ISO), ledgerResult: 'submitted' },
    ])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: nothing recorded when no action took effect', () => {
  const none = (table: FakeTable) => {
    expect(humanWrites()).toHaveLength(0)
    expect([...table.store.keys()].filter((k) => k.endsWith('|decision'))).toEqual([])
  }

  it('correct-and-submit: 404 unknown id, 400 validation, 409 expectedStatus mismatch, 400 missing id', async () => {
    const table = boot([state(DOC_ID, { status: 'needs_input' }), CONFIG])

    expect((await correctAndSubmit(evt(CORRECT_BODY, 'NOPE'), ddb)).statusCode).toBe(404)
    expect(
      (await correctAndSubmit(evt({ ...CORRECT_BODY, lines: [] }, DOC_ID), ddb)).statusCode,
    ).toBe(400)
    expect(
      (await correctAndSubmit(evt({ ...CORRECT_BODY, expectedStatus: 'ready' }, DOC_ID), ddb))
        .statusCode,
    ).toBe(409)
    expect((await correctAndSubmit(evt(CORRECT_BODY), ddb)).statusCode).toBe(400)

    none(table)
    expect(purchasePosts()).toBe(0)
  })

  it('correct-and-submit: 500 when no payment account is configured', async () => {
    const table = boot([state(DOC_ID, { status: 'needs_input' })])

    expect((await correctAndSubmit(evt(CORRECT_BODY, DOC_ID), ddb)).statusCode).toBe(500)

    none(table)
  })

  it('set-account: 400 missing fields, 404 unknown id, 400 wrong needsInputType, 400 no vendor', async () => {
    const table = boot([
      state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
      state('B', {
        status: 'needs_input',
        needsInputType: 'pick_expense_account',
        qboVendorRef: undefined,
      }),
      CONFIG,
    ])
    const acct = { value: '80', name: 'COGS' }

    expect((await setAccount(evt({ documentId: DOC_ID }), ddb)).statusCode).toBe(400)
    expect((await setAccount(evt({ documentId: 'NOPE', accountRef: acct }), ddb)).statusCode).toBe(
      404,
    )
    expect((await setAccount(evt({ documentId: DOC_ID, accountRef: acct }), ddb)).statusCode).toBe(
      400,
    )
    expect((await setAccount(evt({ documentId: 'B', accountRef: acct }), ddb)).statusCode).toBe(400)

    none(table)
  })

  it('approve-vendor: 400, 404, wrong needsInputType, QBO 502, and a lost transition (409) record nothing', async () => {
    const table = boot([
      state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
      state('SUB', { status: 'submitted', needsInputType: 'new_vendor' }),
      state('PICK', { status: 'needs_input', needsInputType: 'pick_expense_account' }),
    ])
    mockVendorCreate()

    expect((await approveVendor(evt({ documentId: DOC_ID }), ddb)).statusCode).toBe(400)
    expect(
      (await approveVendor(evt({ documentId: 'NOPE', vendorName: 'Acme' }), ddb)).statusCode,
    ).toBe(404)
    expect(
      (await approveVendor(evt({ documentId: 'PICK', vendorName: 'Acme' }), ddb)).statusCode,
    ).toBe(400)
    // transition refused: a submitted expense must never move (notFrom submitted/skipped)
    expect(
      (await approveVendor(evt({ documentId: 'SUB', vendorName: 'Acme' }), ddb)).statusCode,
    ).toBe(409)
    global.fetch = jest.fn(
      async () => new Response('SYNTHETIC down', { status: 500 }),
    ) as unknown as typeof fetch
    expect(
      (await approveVendor(evt({ documentId: DOC_ID, vendorName: 'Acme' }), ddb)).statusCode,
    ).toBe(502)

    none(table)
  })

  it('bulk submit / retry: 400 without documentIds, unknown id, wrong status, no payload record nothing', async () => {
    const table = boot([
      state('SKIPPED', { status: 'skipped' }),
      state('NOPAYLOAD', { qboPayload: undefined }),
    ])

    await expect(submitExpenses(evt({}), ddb)).rejects.toMatchObject({ statusCode: 400 })
    const res = await submitExpenses(evt({ documentIds: ['NOPE', 'SKIPPED', 'NOPAYLOAD'] }), ddb)
    const res2 = await retryExpenses(evt({ documentIds: ['NOPE', 'SKIPPED'] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 0, failed: 3 })
    expect(JSON.parse(res2.body)).toMatchObject({ failed: 2 })
    none(table)
  })

  it('skip: a SUBMITTED expense is rejected and records nothing; unknown id records nothing and creates no stray decision item', async () => {
    const table = boot([state(DOC_ID, { status: 'submitted' })])

    const res = await skipExpenses(evt({ documentIds: [DOC_ID, 'NOPE'], reason: 'SYNTHETIC' }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ skipped: 0, failed: 2 })
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    none(table)
    expect(table.get('DOC#NOPE', 'decision')).toBeUndefined()
    expect(table.get('DOC#NOPE', 'state')).toBeUndefined()
  })

  it('skip: 400 without documentIds records nothing', async () => {
    const table = boot([state(DOC_ID)])
    await expect(skipExpenses(evt({ documentIds: [] }), ddb)).rejects.toMatchObject({
      statusCode: 400,
    })
    none(table)
  })

  it('ledger-only: machine decision absent -> the human action alone creates the item (no decidedBy, no ledger, no vendorKey)', async () => {
    const table = boot([state(DOC_ID)])

    await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    const item = table.get(DOC_PK, 'decision')!
    for (const f of ['decidedBy', 'ledger', 'vendorKey', 'intent', 'recordedAt', 'tenantId'])
      expect(item).not.toHaveProperty(f)
    expect(item.humanActions).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: bulk, per document', () => {
  it('submit: three documents (one not found, one wrong status) -> exactly the booked one is recorded, on its own item', async () => {
    const table = boot([state('A'), state('C', { status: 'needs_input' }), state('D')])

    const res = await submitExpenses(evt({ documentIds: ['A', 'MISSING', 'C', 'D'] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 2, failed: 2 })
    expect(humanActionsOf(table, 'A')).toEqual([
      { action: 'submit', at: expect.stringMatching(ISO), ledgerResult: 'submitted' },
    ])
    expect(humanActionsOf(table, 'D')).toHaveLength(1)
    expect(table.get('DOC#C', 'decision')).toBeUndefined()
    expect(table.get('DOC#MISSING', 'decision')).toBeUndefined()
    expect(humanWrites()).toHaveLength(2)
  })

  it('a duplicated id in one request books once and records what each pass did (second pass is refused: nothing)', async () => {
    const table = boot([state('A')])

    const res = await submitExpenses(evt({ documentIds: ['A', 'A'] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 1, failed: 1 })
    expect(purchasePosts()).toBe(1)
    expect(humanActionsOf(table, 'A')).toHaveLength(1)
  })

  it('skip: only documents actually skipped are recorded; the free-text reason is not stored', async () => {
    const table = boot([
      state('A'),
      state('B', { status: 'submitted' }),
      state('C', { status: 'needs_input' }),
    ])

    const res = await skipExpenses(
      evt({ documentIds: ['A', 'B', 'C'], reason: 'SYNTHETIC-FREE-TEXT-REASON' }),
      ddb,
    )

    expect(JSON.parse(res.body)).toMatchObject({ skipped: 2, failed: 1 })
    expect(humanActionsOf(table, 'A')).toEqual([{ action: 'skip', at: expect.stringMatching(ISO) }])
    expect(humanActionsOf(table, 'C')).toHaveLength(1)
    expect(table.get('DOC#B', 'decision')).toBeUndefined()
    expect(
      JSON.stringify([...table.store.values()].filter((i) => i.sk === 'decision')),
    ).not.toContain('SYNTHETIC-FREE-TEXT-REASON')
  })

  it("one failing record write does not affect any document: results, states, other documents' entries", async () => {
    const ids = ['A', 'B', 'C']
    const mk = () => ids.map((id) => state(id))
    const okTable = boot(mk())
    const okRes = await submitExpenses(evt({ documentIds: ids }), ddb)
    const expected = fingerprint(okTable, okRes, ids)
    expect(humanWrites()).toHaveLength(3)

    resetMocks()
    const table = boot(mk())
    ddbMock
      .on(UpdateCommand, { Key: { pk: 'DOC#B', sk: 'decision' } })
      .rejects(new Error('SYNTHETIC boom'))
    const res = await submitExpenses(evt({ documentIds: ids }), ddb)

    expect(fingerprint(table, res, ids)).toEqual(expected)
    expect(humanActionsOf(table, 'A')).toHaveLength(1)
    expect(humanActionsOf(table, 'B')).toEqual([])
    expect(humanActionsOf(table, 'C')).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: cap of 50 entries', () => {
  const entries = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      action: 'skip',
      at: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    }))
  const withList = (n: number): Item => ({
    pk: DOC_PK,
    sk: 'decision',
    documentId: DOC_ID,
    humanActions: entries(n),
  })

  it('49 entries -> the 50th is appended', async () => {
    const table = boot([state(DOC_ID), withList(49)])

    await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(humanActionsOf(table)).toHaveLength(50)
    expect(humanActionsOf(table)![49].at).toMatch(ISO)
  })

  it('50 entries -> the 51st is dropped silently: list identical, response and state exactly as without the cap', async () => {
    const table = boot([state(DOC_ID), withList(50)])
    const before = JSON.stringify(humanActionsOf(table))

    const res = await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toEqual({
      skipped: 1,
      failed: 0,
      results: [{ documentId: DOC_ID, success: true }],
    })
    expect(table.get(DOC_PK, 'state')?.status).toBe('skipped')
    expect(JSON.stringify(humanActionsOf(table))).toBe(before)
    expect(humanWrites()).toHaveLength(1) // attempted once, rejected by the condition, never retried in a loop
  })

  it('booking action at the cap: booking and response unchanged', async () => {
    const table = boot([state(DOC_ID), withList(50)])

    const res = await submitExpenses(evt({ documentIds: [DOC_ID] }), ddb)

    expect(JSON.parse(res.body)).toMatchObject({ submitted: 1, failed: 0 })
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    expect(humanActionsOf(table)).toHaveLength(50)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: isolation (the extra write never alters the action)', () => {
  /** Run the scenario once with a working write (baseline) and once with `breakWrite`; compare. */
  const compare = async (
    s: Scenario,
    breakWrite: () => void,
    prep: () => void = () => undefined,
  ) => {
    prep()
    const okTable = boot(s.seed)
    s.before?.()
    const okRes = await s.run()
    const expected = fingerprint(okTable, okRes)
    expect(humanActionsOf(okTable)).toHaveLength(1) // baseline really wrote the entry

    resetMocks()
    prep()
    const table = boot(s.seed)
    s.before?.()
    breakWrite()
    const t0 = Date.now()
    const res = await s.run()
    return { table, res, expected, elapsed: Date.now() - t0, fp: fingerprint(table, res) }
  }

  it.each(scenarios)(
    '$name: write REJECTS -> status/body/state/booking identical, one WARN, no entry',
    async (s) => {
      const r = await compare(s, () => {
        ddbMock
          .on(UpdateCommand, { Key: { sk: 'decision' } })
          .rejects(Object.assign(new Error('SYNTHETIC boom'), { name: 'ThrottlingException' }))
      })

      expect(r.fp).toEqual(r.expected)
      expect(humanActionsOf(r.table)).toEqual([])
      expect(obsFailureLogs()).toHaveLength(1)
    },
  )

  it.each(scenarios)('$name: write THROWS synchronously -> identical', async (s) => {
    const r = await compare(s, () => {
      ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).callsFake(() => {
        throw new TypeError('SYNTHETIC sync throw')
      })
    })

    expect(r.fp).toEqual(r.expected)
    expect(obsFailureLogs()).toHaveLength(1)
  })

  it.each(scenarios)(
    '$name: write HANGS forever -> the response still arrives (bounded by the 2000 ms safely timeout), identical',
    async (s) => {
      const r = await compare(s, () => {
        ddbMock
          .on(UpdateCommand, { Key: { sk: 'decision' } })
          .callsFake(() => new Promise(() => undefined))
      })

      expect(r.fp).toEqual(r.expected)
      expect(r.elapsed).toBeGreaterThanOrEqual(1900)
      expect(r.elapsed).toBeLessThan(4500)
      expect(obsFailureLogs()).toHaveLength(1)
    },
    15000,
  )

  it.each(['failed', 'conflict', 'duplicate'])(
    'non-200 booking outcome (%s) keeps its exact status/body when the write rejects',
    async (kind) => {
      const s = scenarios.find((x) => x.name === 'correctAndSubmit')!
      const outcome =
        kind === 'conflict'
          ? { kind, result: { success: true, qboPurchaseId: 'P-9' } }
          : kind === 'duplicate'
            ? { kind, existingPurchaseId: 'EXISTING-1' }
            : undefined
      const r = await compare(
        s,
        () => {
          ddbMock
            .on(UpdateCommand, { Key: { sk: 'decision' } })
            .rejects(new Error('SYNTHETIC boom'))
        },
        () => {
          if (outcome)
            jest.spyOn(bookExpenseModule, 'bookExpense').mockResolvedValue(outcome as never)
          else qboRejectsPurchases()
        },
      )

      expect(r.res.statusCode).toBe(kind === 'failed' ? 502 : 409)
      expect(r.fp).toEqual(r.expected)
    },
  )

  it('the write is never issued before the QBO purchase POST (never awaited before a ledger write)', async () => {
    const s = scenarios.find((x) => x.name === 'setAccount')!
    const table = boot(s.seed)
    const order: string[] = []
    const origFetch = global.fetch as jest.Mock
    global.fetch = jest.fn(async (u: unknown, i?: { method?: string }) => {
      if (String(u).includes('/purchases') && i?.method === 'POST') order.push('POST')
      return origFetch(u, i)
    }) as unknown as typeof fetch
    const orig = table.store.set.bind(table.store)
    table.store.set = ((k: string, v: Item) => {
      if (k.endsWith('|decision')) order.push('DECISION')
      return orig(k, v)
    }) as typeof table.store.set

    await s.run()

    expect(order).toEqual(['POST', 'DECISION'])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: no request free text is stored', () => {
  it('skip reason, vendor name, memo, description and account names never reach humanActions', async () => {
    const table = boot([
      state('SK'),
      state('AV', { status: 'needs_input', needsInputType: 'new_vendor' }),
      state('CS', { status: 'needs_input' }),
      state('SA', { status: 'needs_input', needsInputType: 'pick_expense_account' }),
      CONFIG,
    ])
    mockVendorCreate()
    await skipExpenses(evt({ documentIds: ['SK'], reason: 'SYNTHETIC-TEXT-REASON' }), ddb)
    await approveVendor(evt({ documentId: 'AV', vendorName: 'SYNTHETIC-TEXT-VENDOR' }), ddb)
    await correctAndSubmit(
      evt(
        {
          vendorRef: { value: '55', name: 'SYNTHETIC-TEXT-VREF' },
          lines: [
            {
              amount: '5',
              description: 'SYNTHETIC-TEXT-LINE',
              accountRef: { value: '80', name: 'SYNTHETIC-TEXT-ACCT' },
            },
          ],
          documentDate: '2026-01-02',
          memo: 'SYNTHETIC-TEXT-MEMO',
          invoiceNumber: 'SYNTHETIC-TEXT-INV',
        },
        'CS',
      ),
      ddb,
    )
    await setAccount(
      evt({ documentId: 'SA', accountRef: { value: '80', name: 'SYNTHETIC-TEXT-NAME' } }),
      ddb,
    )

    const decisions = [...table.store.values()].filter((i) => i.sk === 'decision')
    expect(decisions).toHaveLength(4)
    expect(JSON.stringify(decisions)).not.toContain('SYNTHETIC-TEXT')
    for (const d of decisions) {
      for (const e of d.humanActions as Item[]) {
        expect(Object.keys(e).every((k) => ['action', 'at', 'ledgerResult'].includes(k))).toBe(true)
      }
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: machine rewrites keep humanActions (flat SET of its own fields only)', () => {
  const HUMAN = [{ action: 'skip', at: '2026-01-01T00:00:03.000Z' }]

  it('recordDecision (the machine writer) after a human action leaves humanActions in place', async () => {
    const table = boot([{ ...MACHINE, humanActions: HUMAN }])

    await recordDecision(ddb, 'test-expense-table', {
      documentId: DOC_ID,
      tenantId: 'bdk',
      recordedAt: '2026-02-02T00:00:00.000Z',
      decidedBy: { stage: 'rules', action: 'review', reasonCode: 'rules_new_vendor' },
    })

    const item = table.get(DOC_PK, 'decision')!
    expect(item.humanActions).toEqual(HUMAN)
    expect(item.decidedBy).toMatchObject({ reasonCode: 'rules_new_vendor' })
  })

  it('a full reprocess through the event handler (reprocess after approve-vendor) keeps humanActions and the entries order', async () => {
    const table = boot([
      state(DOC_ID, {
        status: 'pending_validation',
        needsInputType: null,
        vendorName: 'franz-bakery',
      }),
      { ...MACHINE, humanActions: HUMAN },
    ])
    modelSays(bill())

    await invoke()

    const item = table.get(DOC_PK, 'decision')!
    expect(item.humanActions).toEqual(HUMAN)
    expect(item.recordedAt).not.toBe(MACHINE.recordedAt) // the machine really rewrote the record
  })

  it('end to end: human skip, then the machine writes its decision for the same document -> both are present', async () => {
    const table = boot([state(DOC_ID, { status: 'needs_input' })])
    await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)
    expect(humanActionsOf(table)).toHaveLength(1)

    await recordDecision(ddb, 'test-expense-table', {
      documentId: DOC_ID,
      tenantId: 'bdk',
      recordedAt: '2026-02-02T00:00:00.000Z',
      decidedBy: { stage: 'rules', action: 'hold', reasonCode: 'auto_submit_off' },
    })

    const item = table.get(DOC_PK, 'decision')!
    expect(item.humanActions).toHaveLength(1)
    expect(item.decidedBy).toMatchObject({ action: 'hold' })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: a human action BEFORE the machine decision on the record is not an override (#20)', () => {
  it('real sequence: vendor_not_found -> approve_vendor -> reprocess -> auto booking => isHumanOverride is false', async () => {
    // run 1: no vendor rule -> machine review / vendor_not_found
    const table = boot([])
    modelSays(bill())
    await invoke()
    const first = table.get(DOC_PK, 'decision')!
    expect(first.decidedBy).toMatchObject({ action: 'review', reasonCode: 'vendor_not_found' })
    expect(isHumanOverride(first)).toBe(false)

    // human approves the vendor (a real handler call, QBO vendor create stubbed)
    table.store.set(`${DOC_PK}|state`, {
      ...state(DOC_ID, { status: 'needs_input', needsInputType: 'new_vendor' }),
    })
    mockVendorCreate()
    expect(
      (await approveVendor(evt({ documentId: DOC_ID, vendorName: 'Acme' }), ddb)).statusCode,
    ).toBe(200)
    const approved = table.get(DOC_PK, 'decision')!
    expect(humanActionsOf(table).map((h) => h.action)).toEqual(['approve_vendor'])
    // the machine record still says review, and the human acted after it
    expect(isHumanOverride(approved)).toBe(false) // approve_vendor never overrides a review

    // reprocess: the rule now exists, the machine books it
    await new Promise((r) => setTimeout(r, 5)) // keep recordedAt strictly after the human `at`
    table.store.set('RULE#franz-bakery|v0', RULE)
    table.store.delete(`${DOC_PK}|state`)
    installFetch()
    modelSays(bill())
    await invoke()

    const second = table.get(DOC_PK, 'decision')!
    expect(second.decidedBy).toMatchObject({ action: 'auto' })
    expect(humanActionsOf(table).map((h) => h.action)).toEqual(['approve_vendor'])
    expect(Date.parse(second.recordedAt as string)).toBeGreaterThan(
      Date.parse(humanActionsOf(table)[0].at as string),
    )
    expect(isHumanOverride(second)).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5: NO API CHANGE - GET /expenses/{id} exposes decidedBy only', () => {
  const getEvt = () => evt(undefined, DOC_ID)
  const keys = (r: Res) => Object.keys(JSON.parse(r.body)).sort()

  it('ledger, vendorKey and humanActions never appear; body = state + decidedBy', async () => {
    const st = state(DOC_ID, { status: 'needs_input' })
    boot([st, { ...MACHINE, humanActions: [{ action: 'skip', at: '2026-01-01T00:00:03.000Z' }] }])

    const res = (await getExpense(getEvt(), ddb)) as Res

    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    for (const f of ['ledger', 'vendorKey', 'humanActions', 'intent', 'overrides', 'recordedAt'])
      expect(body).not.toHaveProperty(f)
    expect(body.decidedBy).toEqual(MACHINE.decidedBy as Item)
    // exactly today's body (the state item, as getExpense returns it) plus decidedBy
    expect(keys(res)).toEqual([...Object.keys(st), 'decidedBy'].sort())
  })

  it('a decision item holding only humanActions (no decidedBy) leaves the body exactly the state', async () => {
    const st = state(DOC_ID, { status: 'needs_input' })
    boot([
      st,
      {
        pk: DOC_PK,
        sk: 'decision',
        documentId: DOC_ID,
        humanActions: [{ action: 'skip', at: 'x' }],
      },
    ])

    const res = (await getExpense(getEvt(), ddb)) as Res

    expect(keys(res)).not.toContain('humanActions')
    expect(keys(res)).not.toContain('decidedBy')
  })

  it('the response after a real human action has the same keys as before it', async () => {
    const table = boot([state(DOC_ID, { status: 'ready' }), MACHINE])
    const before = keys((await getExpense(getEvt(), ddb)) as Res)

    await skipExpenses(evt({ documentIds: [DOC_ID] }), ddb)
    const after = keys((await getExpense(getEvt(), ddb)) as Res)

    // skip itself adds bookingOwner (and skipReason) to the STATE; nothing from the decision item leaks
    expect(after.filter((k) => !before.includes(k))).toEqual(['bookingOwner'])
    expect(after).toContain('decidedBy')
    for (const f of ['humanActions', 'ledger', 'vendorKey']) expect(after).not.toContain(f)
    expect(humanActionsOf(table)).toHaveLength(1) // the action really was recorded
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Decision 1: the records of a batch are written AFTER the per-document loop, concurrently, each
// isolated by `safely`, so hung writes add ~one safely timeout to the request, whatever N is.
describe('F5 human: bulk latency is bounded per request, not per document', () => {
  const N = 20
  const ids = Array.from({ length: N }, (_, i) => `D${i}`)
  const bulk: {
    name: string
    action: string
    status: string
    run: () => Promise<Res>
  }[] = [
    {
      name: 'submitExpenses',
      action: 'submit',
      status: 'ready',
      run: () => submitExpenses(evt({ documentIds: ids }), ddb) as Promise<Res>,
    },
    {
      name: 'retryExpenses',
      action: 'retry',
      status: 'failed',
      run: () => retryExpenses(evt({ documentIds: ids }), ddb) as Promise<Res>,
    },
    {
      name: 'skipExpenses',
      action: 'skip',
      status: 'ready',
      run: () => skipExpenses(evt({ documentIds: ids }), ddb) as Promise<Res>,
    },
  ]
  const seedAll = (status: string) => ids.map((id) => state(id, { status }))

  // Real timers. The timeout is 60 s (not 15 s) on purpose: before the change the handler needs
  // ~2 s x 20 = 40 s, and the test must let it finish so a RED run leaves no work running into the
  // next test. After the change the test takes ~2 s.
  it.each(bulk)(
    '$name: 20 documents x hung decision writes -> identical response in < 5 s, all hung writes isolated',
    async (b) => {
      const okTable = boot(seedAll(b.status))
      const okRes = await b.run()
      const expected = fingerprint(okTable, okRes, ids)
      expect(humanWrites()).toHaveLength(N) // baseline wrote one entry per document

      resetMocks()
      const table = boot(seedAll(b.status))
      ddbMock
        .on(UpdateCommand, { Key: { sk: 'decision' } })
        .callsFake(() => new Promise(() => undefined))
      const t0 = Date.now()
      const res = await b.run()
      const elapsed = Date.now() - t0

      expect(fingerprint(table, res, ids)).toEqual(expected)
      expect(obsFailureLogs()).toHaveLength(N)
      expect(elapsed).toBeLessThan(5000)
    },
    60000,
  )

  it.each(bulk)(
    '$name: working writes -> every document has its entry, written after ITS OWN booking outcome',
    async (b) => {
      const table = boot(seedAll(b.status))
      const order: string[] = []
      const orig = table.store.set.bind(table.store)
      table.store.set = ((k: string, v: Item) => {
        const [pk, sk] = k.split('|')
        if (sk === 'decision') order.push(`DECISION:${pk}`)
        else if (sk === 'state' && (v.status === 'submitted' || v.status === 'skipped'))
          order.push(`OUTCOME:${pk}`)
        return orig(k, v)
      }) as typeof table.store.set

      const res = await b.run()

      expect(res.statusCode).toBe(200)
      for (const id of ids) {
        const entries = humanActionsOf(table, id)
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({ action: b.action })
        const outcome = order.indexOf(`OUTCOME:DOC#${id}`)
        const decision = order.indexOf(`DECISION:DOC#${id}`)
        expect(outcome).toBeGreaterThanOrEqual(0)
        expect(decision).toBeGreaterThan(outcome)
      }
      expect(humanWrites()).toHaveLength(N)
    },
    60000,
  )

  it.each(bulk)(
    "$name: one hung and one rejecting write among working ones: other documents' entries are written",
    async (b) => {
      const table = boot(seedAll(b.status))
      ddbMock
        .on(UpdateCommand, { Key: { pk: 'DOC#D3', sk: 'decision' } })
        .callsFake(() => new Promise(() => undefined))
      ddbMock
        .on(UpdateCommand, { Key: { pk: 'DOC#D7', sk: 'decision' } })
        .rejects(new Error('SYNTHETIC boom'))

      const res = await b.run()

      expect(res.statusCode).toBe(200)
      for (const id of ids) {
        expect(humanActionsOf(table, id)).toHaveLength(id === 'D3' || id === 'D7' ? 0 : 1)
      }
    },
    60000,
  )
})

// ═══════════════════════════════════════════════════════════════════════════
describe('F5 human: approveVendor records before the cache invalidation', () => {
  it('invalidateCache throws (-> 500): the entry was already recorded, and it was recorded BEFORE the call', async () => {
    const s = scenarios.find((x) => x.name === 'approveVendor')!
    const table = boot(s.seed)
    s.before?.()
    let recordedWhenCalled = -1
    const spy = jest.spyOn(listCacheModule, 'invalidateCache').mockImplementation(async () => {
      recordedWhenCalled = humanActionsOf(table).length
      throw new Error('SYNTHETIC invalidate failure')
    })

    const res = await s.run()

    expect(spy).toHaveBeenCalledTimes(1)
    expect(recordedWhenCalled).toBe(1)
    expect(res.statusCode).toBe(500)
    expect(humanActionsOf(table)).toEqual([
      { action: 'approve_vendor', at: expect.stringMatching(ISO) },
    ])
  })
})
