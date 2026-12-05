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
