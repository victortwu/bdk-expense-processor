/** RULE# key normalization is consistent across get / put / delete / list. */
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb'
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda'

process.env.TABLE_NAME = 'test-expense-table'

import { listRules } from '../../lambdas/api/handlers/listRules'
import { deleteRule } from '../../lambdas/api/handlers/deleteRule'
import { putRule } from '../../lambdas/api/handlers/putRule'
import { getVendorRule } from '../../lambdas/event-handler/rules/engine'
import { hasRuleKey, ruleKey } from '../../lambdas/shared/keys'
import { installFakeTable } from '../helpers/fakeTable'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-west-2' }))

const event = (vendorName: string, body?: unknown) =>
  ({
    pathParameters: { vendorName },
    body: JSON.stringify(body ?? {}),
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer

const ruleBody = { ruleType: 'amount_range', qboVendorRef: { value: '55', name: 'Franz Bakery' } }

let table: ReturnType<typeof installFakeTable>
beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(ScanCommand).resolves({ Items: [] })
  table = installFakeTable(ddbMock)
})

describe('ruleKey', () => {
  it.each([
    'Franz Bakery',
    ' franz  bakery ',
    'FRANZ BAKERY',
    'franz-bakery',
    'Franz_Bakery',
    '-Franz-Bakery-',
  ])('%j → one canonical slug key', (name) => {
    expect(ruleKey(name)).toEqual({ pk: 'RULE#franz-bakery', sk: 'v0' })
  })

  it.each(['', '---', ' _ '])('%j has no rule key', (name) => {
    expect(hasRuleKey(name)).toBe(false)
  })

  it('keeps punctuation other than separators', () => {
    expect(ruleKey('A&B Co.').pk).toBe('RULE#a&b-co.')
  })
})

describe('rules round-trip', () => {
  it('a rule saved with display casing is found by the pipeline lookup and deletable under any casing', async () => {
    const put = await putRule(event('Franz Bakery', ruleBody), ddb)
    expect(put.statusCode).toBe(200)
    expect(table.get('RULE#franz-bakery', 'v0')).toMatchObject({ vendorName: 'Franz Bakery' })

    expect(await getVendorRule(ddb, 'franz bakery')).toMatchObject({ vendorName: 'Franz Bakery' })

    const del = await deleteRule(event('FRANZ BAKERY'), ddb)
    expect(del.statusCode).toBe(200)
    expect(table.get('RULE#franz-bakery', 'v0')).toBeUndefined()
    expect((await deleteRule(event('Franz Bakery'), ddb)).statusCode).toBe(404)
  })

  it('putting the same vendor under different casing overwrites instead of duplicating', async () => {
    await putRule(event('Franz Bakery', ruleBody), ddb)
    await putRule(event('FRANZ BAKERY', ruleBody), ddb)
    expect([...table.store.keys()].filter((k) => k.startsWith('RULE#'))).toHaveLength(1)
  })
})

describe('getVendorRule', () => {
  it('finds a slug-keyed rule from a free-text Parsely vendor name', async () => {
    await putRule(event('restaurant-depot', { ...ruleBody, ruleType: 'catalog_reconcile' }), ddb)
    expect(table.get('RULE#restaurant-depot', 'v0')).toBeDefined()
    expect(await getVendorRule(ddb, 'Restaurant Depot')).toMatchObject({
      ruleType: 'catalog_reconcile',
    })
    expect((await deleteRule(event('Restaurant Depot'), ddb)).statusCode).toBe(200)
    expect(table.get('RULE#restaurant-depot', 'v0')).toBeUndefined()
  })

  it('a separator-only vendor name matches no rule and cannot be written', async () => {
    expect(await getVendorRule(ddb, '---')).toBeNull()
    expect((await putRule(event('---', ruleBody), ddb)).statusCode).toBe(400)
  })
})

describe('listRules', () => {
  it('derives vendorName from the key, since rule items do not store it', async () => {
    // arrange
    ddbMock.on(ScanCommand).resolves({
      Items: [{ pk: 'RULE#centurylink', sk: 'v0', ruleType: 'amount_range' }],
    })

    // act
    const res = (await listRules(event('x'), ddb)) as { body: string }

    // assert
    expect(JSON.parse(res.body).items[0].vendorName).toBe('centurylink')
  })
})

describe('putRule partial update', () => {
  const seeded = {
    pk: 'RULE#restaurant-depot',
    sk: 'v0',
    vendorName: 'restaurant-depot',
    ruleType: 'catalog_reconcile',
    config: {},
    qboVendorRef: { value: '9', name: 'Restaurant Depot' },
    qboPaymentType: 'CreditCard',
    defaultExpenseAccountRef: { value: '1', name: 'COGS' },
    documentProfile: 'receipts are paid at register',
    noInvoiceNumber: true,
    createdAt: '2020-01-01T00:00:00.000Z',
  }
  const stored = () => table.get('RULE#restaurant-depot', 'v0')
  const bodyOf = (res: unknown) => JSON.parse((res as { body: string }).body)

  it('a UI-shaped save keeps documentProfile, noInvoiceNumber and other unsent attributes', async () => {
    table.put(seeded)
    const res = await putRule(
      event('Restaurant Depot', { ...ruleBody, ruleType: 'catalog_reconcile', autoSubmit: true }),
      ddb,
    )
    expect(res.statusCode).toBe(200)
    expect(stored()).toMatchObject({
      documentProfile: 'receipts are paid at register',
      noInvoiceNumber: true,
      qboPaymentType: 'CreditCard',
      defaultExpenseAccountRef: { value: '1', name: 'COGS' },
      autoSubmit: true,
      createdAt: '2020-01-01T00:00:00.000Z',
    })
    expect(bodyOf(res)).toMatchObject({ documentProfile: 'receipts are paid at register' })
    expect(bodyOf(res).noInvoiceNumber).toBe(true)
  })

  it('sets documentProfile (trimmed) and noInvoiceNumber on create', async () => {
    const res = await putRule(
      event('CenturyLink', { ...ruleBody, documentProfile: '  hi  ', noInvoiceNumber: true }),
      ddb,
    )
    expect(res.statusCode).toBe(200)
    expect(table.get('RULE#centurylink', 'v0')).toMatchObject({
      vendorName: 'CenturyLink',
      config: {},
      documentProfile: 'hi',
      noInvoiceNumber: true,
    })
  })

  it('explicit null removes an optional field; absent leaves it', async () => {
    table.put(seeded)
    await putRule(
      event('Restaurant Depot', { ...ruleBody, documentProfile: null, noInvoiceNumber: null }),
      ddb,
    )
    expect(stored()).not.toHaveProperty('documentProfile')
    expect(stored()).not.toHaveProperty('noInvoiceNumber')
    expect(stored()).toHaveProperty('qboPaymentType')
  })

  it('absent config keeps a stored config; sent config replaces it whole', async () => {
    table.put({ ...seeded, config: { min: 1, max: 9 } })
    const { config: _omit, ...noConfig } = ruleBody as Record<string, unknown>
    await putRule(event('Restaurant Depot', noConfig), ddb)
    expect(stored()?.config).toEqual({ min: 1, max: 9 })
    await putRule(event('Restaurant Depot', { ...noConfig, config: { max: 3 } }), ddb)
    expect(stored()?.config).toEqual({ max: 3 })
  })

  it('ignores a body createdAt', async () => {
    table.put(seeded)
    await putRule(event('Restaurant Depot', { ...ruleBody, createdAt: '1999-01-01' }), ddb)
    expect(stored()?.createdAt).toBe('2020-01-01T00:00:00.000Z')
    await putRule(event('CenturyLink', { ...ruleBody, createdAt: '1999-01-01' }), ddb)
    const created = table.get('RULE#centurylink', 'v0')?.createdAt as string
    expect(created).not.toBe('1999-01-01')
    expect(Date.now() - Date.parse(created)).toBeLessThan(60_000)
  })

  it.each(['', '   '])('documentProfile %j removes the field', async (documentProfile) => {
    table.put(seeded)
    await putRule(event('Restaurant Depot', { ...ruleBody, documentProfile }), ddb)
    expect(stored()).not.toHaveProperty('documentProfile')
  })

  it('accepts documentProfile of exactly 4000 chars after trim, rejects 4001', async () => {
    const ok = await putRule(
      event('Restaurant Depot', { ...ruleBody, documentProfile: ` ${'x'.repeat(4000)} ` }),
      ddb,
    )
    expect(ok.statusCode).toBe(200)
    expect((stored()?.documentProfile as string).length).toBe(4000)
    const bad = await putRule(
      event('Restaurant Depot', { ...ruleBody, documentProfile: 'x'.repeat(4001) }),
      ddb,
    )
    expect(bad.statusCode).toBe(400)
  })

  it('stores noInvoiceNumber false as false', async () => {
    table.put(seeded)
    await putRule(event('Restaurant Depot', { ...ruleBody, noInvoiceNumber: false }), ddb)
    expect(stored()?.noInvoiceNumber).toBe(false)
  })

  it('defaultExpenseAccountRef null removes it', async () => {
    table.put(seeded)
    await putRule(event('Restaurant Depot', { ...ruleBody, defaultExpenseAccountRef: null }), ddb)
    expect(stored()).not.toHaveProperty('defaultExpenseAccountRef')
  })

  it.each([
    [{ documentProfile: 5 }, 'documentProfile must be a string'],
    [{ documentProfile: 'x'.repeat(4001) }, 'documentProfile must be at most 4000 characters'],
    [{ noInvoiceNumber: 'yes' }, 'noInvoiceNumber must be a boolean'],
  ])('rejects %j with 400', async (extra, message) => {
    const res = await putRule(event('Restaurant Depot', { ...ruleBody, ...extra }), ddb)
    expect(res.statusCode).toBe(400)
    expect(bodyOf(res).message).toBe(message)
    expect(stored()).toBeUndefined()
  })
})
