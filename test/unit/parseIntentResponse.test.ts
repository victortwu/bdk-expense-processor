import { parseIntentResponse } from '../../lambdas/event-handler/intent/classifyIntent'

const parse = (fields: Record<string, unknown>) =>
  parseIntentResponse(
    JSON.stringify({ financialIntent: 'bill', intentConfidence: 'high', ...fields }),
  )

describe('parseIntentResponse invoice numbers', () => {
  test.each([
    [' 3867710 ', '3867710'],
    ['NA123', 'NA123'],
    ['0', '0'],
    [3867710, '3867710'],
  ])('keeps real invoice number %p', (value, expected) => {
    expect(parse({ invoiceNumber: value }).invoiceNumber).toBe(expected)
  })

  test.each([
    null,
    'null',
    'None',
    'N/A',
    'na',
    'not provided',
    'Not Provided',
    'true',
    true,
    false,
    '',
    '  ',
  ])('treats %p as no invoice number', (value) => {
    expect(parse({ invoiceNumber: value }).invoiceNumber).toBeUndefined()
  })

  test('drops placeholder entries from referencedInvoiceNumbers', () => {
    expect(
      parse({ referencedInvoiceNumbers: ['INV-1', 'null', 'not provided', null, ' INV-2 '] })
        .referencedInvoiceNumbers,
    ).toEqual(['INV-1', 'INV-2'])
  })

  test('unparseable output still fails safe to unknown/low', () => {
    expect(parseIntentResponse('not json')).toMatchObject({
      financialIntent: 'unknown',
      intentConfidence: 'low',
    })
  })
})
