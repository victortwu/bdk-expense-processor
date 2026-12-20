/**
 * F1 (bdk-expense-processor#16, REQ-OBS-1): the Stage-2 intent result is stored on a separate
 * `{pk: DOC#id, sk: 'decision'}` item, written best-effort after the booking path.
 *
 * Drives the REAL SQS handler on the real path (see test/helpers/handlerHarness.ts): Parsely detail
 * -> vendor rule -> REAL classifyIntent + parseIntentResponse (Bedrock stubbed at the client) -> REAL
 * decideBooking -> book / skip / review. QBO is a global.fetch stub that throws on any unstubbed URL.
 * All text is synthetic.
 *
 * Contract (spec .kiro/specs/expense-observability/spec.md sections 0-3, D1/D2/D3/D5/D6):
 * - the decision write is bounded by `safely` (default 2000 ms, then WARN errorName
 *   'ObservabilityTimeout') and can never change the booking, the state, the markers or the
 *   handler's outcome;
 * - runs with no intent snapshot (vendor not found, non-financial) store no `intent` (since F2 they
 *   still store `decidedBy`, see 8c/8d).
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import {
  DETAIL,
  DOC_ID,
  DOC_PK,
  RULE,
  VENDOR_ID,
  ddbMock,
  ebMock,
  bedrockMock,
  installHarnessHooks,
  resetMocks,
  setup,
  stateItem,
  invoke,
  modelSays,
  bill,
  purchasePosts,
  decisionItem,
  decisionUpdates,
  runFingerprint,
  timeline,
  obsFailureLogs,
  PutCommand,
  UpdateCommand,
  GetCommand,
  PutEventsCommand,
  InvokeModelCommand,
  type FakeTable,
  type Item,
} from '../helpers/handlerHarness'
import { decisionKey } from '../../lambdas/shared/keys'
import { safely } from '../../lambdas/shared/utils/safely'
import { logger } from '../../lambdas/shared/utils/logger'
import { recordDecision, toIntentSnapshot } from '../../lambdas/shared/expense/decisionRecord'

installHarnessHooks()

const hasUndefinedDeep = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.some(hasUndefinedDeep)) ||
  (!!v && typeof v === 'object' && Object.values(v).some(hasUndefinedDeep))

const decisionWrites = (): number => decisionUpdates().length

describe('F1 contract: decisionKey', () => {
  it('shared/keys exports decisionKey(documentId) -> {pk: DOC#id, sk: "decision"}', () => {
    expect(decisionKey(DOC_ID)).toEqual({ pk: DOC_PK, sk: 'decision' })
  })
})

describe('F1 AC1: intent snapshot is stored (real classifyIntent, real decideBooking)', () => {
  it('1. bill/high with vendor rule: books once AND writes ONE decision SET-Update after booking, source=model', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    // booking unchanged
    expect(purchasePosts()).toBe(1)
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')

    // exactly one decision write, an UpdateCommand SET (never a Put) on the decision key
    const updates = decisionUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0].UpdateExpression).toMatch(/^SET /)
    expect(updates[0].Key).toEqual({ pk: DOC_PK, sk: 'decision' })
    expect(
      ddbMock
        .commandCalls(PutCommand)
        .filter((c) => (c.args[0].input.Item as Item).sk === 'decision'),
    ).toHaveLength(0)

    // it is the last DynamoDB command of the record
    const all = ddbMock.calls()
    const last = all[all.length - 1].args[0] as { input: { Key?: { sk?: string } } }
    expect(last.input.Key?.sk).toBe('decision')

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

  it.each([
    [
      '1b. rule amount out of range (needs_input from applyRules)',
      { rule: { ...RULE, config: { min: 1, max: 10 } } },
      {},
      0,
      'needs_input',
    ],
    [
      '1c. autoSubmit:false (state stays ready)',
      { rule: { ...RULE, autoSubmit: false } },
      {},
      0,
      'ready',
    ],
    [
      '1d. vendor slug path: free-text vendorName "Franz  Bakery" resolves RULE# via the slug',
      {},
      { vendorName: 'Franz  Bakery' },
      1,
      'submitted',
    ],
  ])(
    '%s: decision written, booking as before',
    async (_n, setupOpts, detailOver, posts, status) => {
      const table = setup(setupOpts)
      modelSays(bill())

      await invoke({ ...DETAIL, ...detailOver })

      expect(purchasePosts()).toBe(posts)
      expect(table.get(DOC_PK, 'state')?.status).toBe(status)
      expect(decisionItem(table)?.intent).toMatchObject({
        financialIntent: 'bill',
        source: 'model',
      })
      expect(decisionWrites()).toBe(1)
    },
  )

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
    [
      'bill with low confidence (below the medium floor)',
      { intentConfidence: 'low' },
      'needs_input',
    ],
  ])('3. %s: snapshot stored, no QBO POST', async (_n, over, status) => {
    const table = setup()
    modelSays(bill(over))

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DOC_PK, 'state')?.status).toBe(status)
    expect(decisionItem(table)?.intent).toMatchObject({
      financialIntent: bill(over).financialIntent,
      intentConfidence: bill(over).intentConfidence,
      intentRationale: bill(over).intentRationale,
      source: 'model',
    })
    expect(decisionWrites()).toBe(1)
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
    expect(table.get(DOC_PK, 'state')?.status).toBe('skipped')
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

describe('F1 AC1: ordering', () => {
  it('3d. the decision write comes after the QBO POST and after the CHARGE# final-marker write', async () => {
    setup()
    modelSays(bill())

    await invoke()

    const tl = timeline()
    const idx = (pred: (e: string) => boolean) => tl.findIndex(pred)
    const postAt = idx((e) => e.startsWith('FETCH POST') && e.includes('/purchases'))
    const marker = idx((e) => e.startsWith('PutCommand CHARGE#') && e.endsWith('+qboPurchaseId'))
    const decision = idx((e) => e === `UpdateCommand ${DOC_PK}|decision`)

    expect(postAt).toBeGreaterThanOrEqual(0)
    expect(marker).toBeGreaterThan(postAt)
    expect(decision).toBeGreaterThan(marker)
    expect(tl.filter((e) => e.endsWith('|decision'))).toHaveLength(1)
    expect(decision).toBe(tl.length - 1)
  })
})

describe('F1 AC2: snapshot is BEFORE the noInvoiceNumber override (D5)', () => {
  it('2. noInvoiceNumber vendor: decision keeps FOOTER-123 and the reference; DOC# state invoiceNumber unset; books under AMT key', async () => {
    const table = setup({ rule: { ...RULE, noInvoiceNumber: true } })
    modelSays(bill({ invoiceNumber: 'FOOTER-123', referencedInvoiceNumbers: ['REF-9'] }))

    await invoke()

    expect(purchasePosts()).toBe(1)
    const state = table.get(DOC_PK, 'state')!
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

    await invoke({ ...DETAIL, extractedTextUri: undefined })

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
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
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

describe('F1 AC4 (mandatory negative): the decision write failing or hanging changes nothing else', () => {
  /** Run A: the decision write succeeds. Everything else is compared against it. */
  const baseline = async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    expect(purchasePosts()).toBe(1)
    expect(decisionWrites()).toBe(1)
    return runFingerprint(table)
  }

  const expectSameAsBaseline = (a: ReturnType<typeof runFingerprint>, table: FakeTable) => {
    const b = runFingerprint(table)
    expect(b.counts).toEqual(a.counts) // per command type: Get/Put/Update/Delete, fetch, PutEvents, InvokeModel
    expect(b.fetches).toEqual(a.fetches)
    expect(b.seq).toEqual(a.seq)
    expect(b.state).toBe(a.state)
    expect(b.markers).toEqual(a.markers)
    expect(b.posts).toBe(1)
    expect(b.events).toBe(a.events)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
  }

  const ccf = () =>
    Object.assign(new Error('conditional check failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it.each([
    ['generic Error', () => new Error('ddb exploded: SYNTHETIC-TEXT-7Q3'), 'Error'],
    ['ConditionalCheckFailedException', ccf, 'ConditionalCheckFailedException'],
    [
      'ProvisionedThroughputExceededException',
      () =>
        Object.assign(new Error('slow down'), { name: 'ProvisionedThroughputExceededException' }),
      'ProvisionedThroughputExceededException',
    ],
  ])(
    '6. decision UpdateCommand rejects with %s: handler resolves, result identical to a run where the decision write succeeds, logged once',
    async (_n, mkErr, errorName) => {
      const a = await baseline()

      resetMocks()
      const table = setup()
      modelSays(bill())
      ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(mkErr())

      await expect(invoke()).resolves.toBeUndefined() // SQS acks

      expect(decisionWrites()).toBeGreaterThanOrEqual(1) // it was attempted
      expectSameAsBaseline(a, table)

      // logged exactly once, with errorName, never document text
      const logs = obsFailureLogs()
      expect(logs).toHaveLength(1)
      expect(logs[0][1]).toEqual({ errorName })
      const payload = JSON.stringify(logs[0])
      expect(payload).not.toContain('SYNTHETIC-TEXT-7Q3') // doc text / error message must not leak
      expect(payload).not.toContain('Open balance with remit-to stub')
    },
  )

  it('6b. the DynamoDB client throwing SYNCHRONOUSLY from send on the decision write never fails the handler', async () => {
    const a = await baseline()

    resetMocks()
    const table = setup()
    modelSays(bill())
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).callsFake(() => {
      throw new TypeError('sync boom')
    })

    await expect(invoke()).resolves.toBeUndefined()

    expectSameAsBaseline(a, table)
    expect(table.get(DOC_PK, 'state')?.status).toBe('submitted')
    const logs = obsFailureLogs()
    expect(logs).toHaveLength(1)
    expect(logs[0][1]).toEqual({ errorName: 'TypeError' })
  })

  it('6c. on a non-booking outcome (unknown/low) a failing decision write also leaves state + notifications unchanged', async () => {
    const table = setup()
    modelSays(bill({ financialIntent: 'unknown', intentConfidence: 'low' }))
    ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('boom'))

    await expect(invoke()).resolves.toBeUndefined()

    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1) // pick_expense_account alert still sent
    expect(obsFailureLogs()).toHaveLength(1)
  })

  it('6d. a decision write that NEVER settles: after 2000 ms the handler resolves with an identical result and a WARN ObservabilityTimeout', async () => {
    const a = await baseline()

    resetMocks()
    const table = setup()
    modelSays(bill())
    ddbMock
      .on(UpdateCommand, { Key: { sk: 'decision' } })
      .callsFake(() => new Promise<never>(() => undefined))

    // Only timers are faked: promises and the stubs run normally.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    let settled = false
    const run = invoke().then(() => {
      settled = true
    })

    await jest.advanceTimersByTimeAsync(0)
    expect(decisionWrites()).toBe(1) // the write was issued and is hanging
    expect(settled).toBe(false)
    expect(obsFailureLogs()).toHaveLength(0)

    await jest.advanceTimersByTimeAsync(2000)
    expect(settled).toBe(true) // the 2000 ms default bound released the handler
    await run

    expectSameAsBaseline(a, table)
    const logs = obsFailureLogs()
    expect(logs).toHaveLength(1)
    expect(logs[0][1]).toEqual({ errorName: 'ObservabilityTimeout' })
  })

  it('6e. a rejected EventBridge PutEvents is swallowed by emitNotification: handler resolves and the decision is still written', async () => {
    const table = setup()
    modelSays(bill({ financialIntent: 'unknown', intentConfidence: 'low' }))
    ebMock.on(PutEventsCommand).rejects(new Error('eb down'))
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(invoke()).resolves.toBeUndefined()

    expect(consoleError).toHaveBeenCalled()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(decisionWrites()).toBe(1)
    expect(decisionItem(table)?.intent).toMatchObject({ financialIntent: 'unknown' })
  })

  describe('original error wins: when the record already fails after the state was committed, the decision write failing must not replace the error', () => {
    it('7. in-flight reservation by another document: rejects with exactly the retry error; decision write attempted and also rejected', async () => {
      const table = setup({
        seed: [
          {
            pk: `CHARGE#${VENDOR_ID}#INV#INV-1001`,
            sk: 'marker',
            documentId: 'SOME-OTHER-DOC',
            reservedAt: new Date().toISOString(), // fresh reservation, no qboPurchaseId
          },
        ],
      })
      modelSays(bill())
      ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('decision ddb down'))

      await expect(invoke()).rejects.toMatchObject({
        message: 'Charge reserved by another in-flight booking; retrying',
      })

      expect(purchasePosts()).toBe(0)
      expect(table.get(DOC_PK, 'state')?.status).toBe('ready') // state was committed before the throw
      expect(decisionWrites()).toBeGreaterThanOrEqual(1) // attempted
      expect(table.get(DOC_PK, 'decision')).toBeUndefined()
      expect(obsFailureLogs().length).toBeGreaterThanOrEqual(1)
    })

    it('7b. a DynamoDB read failure on the booking path (CHARGE# marker read after the state write): rejects with that exact error', async () => {
      const table = setup()
      modelSays(bill())
      const readErr = new Error('marker read down')
      // The intent gate reads markers BEFORE the state exists (fine); the booking path reads after.
      ddbMock.on(GetCommand, { Key: { sk: 'marker' } }).callsFake(async () => {
        if (table.get(DOC_PK, 'state')) throw readErr
        return {}
      })
      ddbMock.on(UpdateCommand, { Key: { sk: 'decision' } }).rejects(new Error('decision ddb down'))

      await expect(invoke()).rejects.toBe(readErr)

      expect(purchasePosts()).toBe(0)
      expect(table.get(DOC_PK, 'state')).toBeDefined()
      expect(decisionWrites()).toBeGreaterThanOrEqual(1) // attempted
      expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    })
  })
})

describe('F1: safely and the snapshot builder under poisoned input (unit level)', () => {
  const ids = { documentId: DOC_ID, tenantId: 'bdk', recordedAt: '2026-01-01T00:00:00.000Z' }
  const ok = {
    financialIntent: 'bill',
    referencedInvoiceNumbers: [] as string[],
    intentConfidence: 'high',
    intentRationale: 'r',
  }

  it.each([
    ['referencedInvoiceNumbers: null', { ...ok, referencedInvoiceNumbers: null }],
    ['intentRationale: undefined', { ...ok, intentRationale: undefined }],
    ['invoiceNumber: a number', { ...ok, invoiceNumber: 12345 }],
    ['referencedInvoiceNumbers: [null]', { ...ok, referencedInvoiceNumbers: [null] }],
  ])(
    '%s: toIntentSnapshot throws inside safely, which resolves, logs once and never calls DynamoDB',
    async (_n, poisoned) => {
      const send = jest.fn()
      const ddb = { send } as unknown as DynamoDBDocumentClient

      await expect(
        safely('Observability write failed', () =>
          recordDecision(ddb, 'test-expense-table', {
            ...ids,
            intent: toIntentSnapshot(poisoned as never, 'model'),
          }),
        ),
      ).resolves.toBeUndefined()

      expect(send).not.toHaveBeenCalled()
      const logs = obsFailureLogs()
      expect(logs).toHaveLength(1)
      expect(logs[0][1]).toEqual({ errorName: 'TypeError' })
    },
  )

  it('safely: a never-settling fn resolves after the 2000 ms default; a timeoutMs argument overrides it', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    const hang = () => new Promise(() => undefined)

    let done = false
    const p = safely('Observability write failed', hang).then(() => (done = true))
    await jest.advanceTimersByTimeAsync(1999)
    expect(done).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    await p
    expect(obsFailureLogs()).toEqual([
      ['Observability write failed', { errorName: 'ObservabilityTimeout' }],
    ])

    let done2 = false
    const p2 = safely('Observability write failed', hang, 50).then(() => (done2 = true))
    await jest.advanceTimersByTimeAsync(50)
    expect(done2).toBe(true)
    await p2
  })
})

describe('F1: safely never escapes, even when logging fails', () => {
  it('a throwing logger.warn after a failed side effect still resolves', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {
      throw new Error('logger down')
    })
    await expect(
      safely('Observability write failed', () => {
        throw new Error('write failed')
      }),
    ).resolves.toBeUndefined()
  })
})

describe('F1 (negative): paths that must NOT write a decision', () => {
  it('7a. human hold (existing state bookingOwner:human): no decision write at all', async () => {
    const table = setup({ seed: [stateItem({ bookingOwner: 'human' })] })
    modelSays(bill())

    await invoke()

    expect(decisionWrites()).toBe(0)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
    expect(purchasePosts()).toBe(0)
  })

  it('7b. idempotency skip (state submitted): no decision write, a prior decision is left untouched', async () => {
    const prior = {
      pk: DOC_PK,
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
    const table = setup({ seed: [stateItem({ status: 'submitted' }), prior] })
    modelSays(bill({ intentRationale: 'NEW' }))

    await invoke()

    expect(decisionWrites()).toBe(0)
    expect(table.get(DOC_PK, 'decision')).toEqual(prior)
    expect(purchasePosts()).toBe(0)
  })

  it('7c. redelivery of the same message after a successful run: second run writes no decision (decision unchanged)', async () => {
    const table = setup()
    modelSays(bill())
    await invoke()
    const first = JSON.stringify(decisionItem(table))
    expect(decisionWrites()).toBe(1)

    modelSays(bill({ intentRationale: 'second run' }))
    await invoke()

    expect(purchasePosts()).toBe(1)
    expect(decisionWrites()).toBe(1)
    expect(JSON.stringify(decisionItem(table))).toBe(first)
  })

  it('8. saveState rejected (a human won the race after the read): no decision write, no booking', async () => {
    const table = setup({ seed: [stateItem({ bookingOwner: 'human' })] })
    // The handler's idempotency read misses (race window); every state write then hits the human hold.
    ddbMock.on(GetCommand, { Key: { sk: 'state' } }).resolves({})
    modelSays(bill())

    await invoke()

    expect(purchasePosts()).toBe(0)
    expect(table.get(DOC_PK, 'state')?.bookingOwner).toBe('human')
    expect(decisionWrites()).toBe(0)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
  })

  it('8b. saveState rejected on the intent-gate (non-book) branch: no decision write', async () => {
    const table = setup({ seed: [stateItem({ bookingOwner: 'human' })] })
    ddbMock.on(GetCommand, { Key: { sk: 'state' } }).resolves({})
    modelSays(bill({ financialIntent: 'reminder' }))

    await invoke()

    expect(decisionWrites()).toBe(0)
    expect(table.get(DOC_PK, 'decision')).toBeUndefined()
  })

  // QE sign-off: F2 (spec section 4) adds `decidedBy` to runs where the gate never ran, so a record
  // IS now written for vendor-not-found and non-financial runs. It carries decidedBy and NO intent
  // (there is no Stage-2 result). 8c/8d previously asserted "no decision item".
  it('8c. vendor not found (gate never ran): a decision is written with decidedBy and NO intent', async () => {
    const table = setup({ rule: null })
    modelSays(bill())

    await invoke({ ...DETAIL, vendorName: 'totally-unknown-vendor' })

    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0)
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input') // the run did commit a state
    expect(decisionWrites()).toBe(1)
    const item = decisionItem(table)!
    expect(item.decidedBy).toBeDefined()
    expect('intent' in item).toBe(false)
  })

  it('8d. non-financial document (gate does not run): a decision is written with decidedBy and NO intent', async () => {
    const table = setup()
    modelSays(bill())

    await invoke({ ...DETAIL, documentType: 'other' })

    expect(table.get(DOC_PK, 'state')).toBeDefined() // the run did commit a state
    expect(decisionWrites()).toBe(1)
    const item = decisionItem(table)!
    expect(item.decidedBy).toBeDefined()
    expect('intent' in item).toBe(false)
  })
})

describe('F1: redelivery of a still re-processable record', () => {
  it('8e. needs_input redelivered with a DIFFERENT model answer: the decision is rewritten with the new snapshot (SET overwrite)', async () => {
    const table = setup()
    modelSays(
      bill({
        financialIntent: 'unknown',
        intentConfidence: 'low',
        intentRationale: 'first answer',
      }),
    )
    await invoke()
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
    expect(decisionItem(table)?.intent).toMatchObject({ intentRationale: 'first answer' })
    const firstAt = decisionItem(table)!.recordedAt as string

    modelSays(
      bill({
        financialIntent: 'reminder',
        invoiceNumber: 'INV-2',
        referencedInvoiceNumbers: ['INV-7'],
        intentRationale: 'second answer',
      }),
    )
    await invoke()

    expect(decisionWrites()).toBe(2)
    const item = decisionItem(table)!
    expect(item.intent).toEqual({
      financialIntent: 'reminder',
      invoiceNumber: 'INV-2',
      referencedInvoiceNumbers: ['INV-7'],
      intentConfidence: 'high',
      intentRationale: 'second answer',
      source: 'model',
    })
    expect((item.recordedAt as string) >= firstAt).toBe(true)
    expect([...table.store.keys()].filter((k) => k.startsWith(`${DOC_PK}|`)).sort()).toEqual([
      `${DOC_PK}|decision`,
      `${DOC_PK}|state`,
    ])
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
    expect(table.get(DOC_PK, 'state')).not.toHaveProperty('intent')

    const dec = decisionItem(table)
    expect(dec).toBeDefined()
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
    expect(u).toBeDefined()
    expect(hasUndefinedDeep(u.ExpressionAttributeValues)).toBe(false)
  })

  it('9c. pipeline state item gains no Epic F attributes', async () => {
    const table = setup()
    modelSays(bill())

    await invoke()

    const state = table.get(DOC_PK, 'state')!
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
    expect([...table.store.keys()].filter((k) => k.startsWith(`${DOC_PK}|`)).sort()).toEqual([
      `${DOC_PK}|decision`,
      `${DOC_PK}|state`,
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

    expect(item).toBeDefined()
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
    expect(table.get(DOC_PK, 'state')?.status).toBe('needs_input')
  })

  it('10d. multibyte rationale (2000 x 4-byte emoji) is capped by chars and the record stays < 8 KB', async () => {
    const { item } = await writtenIntent(bill({ intentRationale: '😀'.repeat(2000) }))

    const r = (item!.intent as { intentRationale: string }).intentRationale
    expect([...r].length).toBeLessThanOrEqual(1000)
    expect(r.length).toBeLessThanOrEqual(1000) // UTF-16 units too: 1000 chars means <= 1000 units
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(8 * 1024)
  })

  it('10e. a cut that would split a surrogate pair drops the lone high surrogate (1 + 1000 emoji -> 999 units)', async () => {
    const { item } = await writtenIntent(bill({ intentRationale: 'a' + '😀'.repeat(1000) }))

    const r = (item!.intent as { intentRationale: string }).intentRationale
    expect(r.length).toBe(999)
    const lastUnit = r.charCodeAt(r.length - 1)
    expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false) // no dangling high surrogate
    expect(r).toBe('a' + '😀'.repeat(499))
    expect(Buffer.from(r, 'utf8').toString('utf8')).toBe(r) // round-trips: well-formed
  })
})
