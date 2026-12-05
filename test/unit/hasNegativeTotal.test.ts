import { hasNegativeTotal } from '../../lambdas/event-handler/intent/hasNegativeTotal'

describe('hasNegativeTotal', () => {
  it('detects a register credit (amount on a later line after OCR filler)', () => {
    expect(hasNegativeTotal('Tax\n0\n0\n-$7.22\n0\nTotal\n0\n0\n-$77.70\n0\nBalance\n-$4.80')).toBe(
      true,
    )
  })

  it.each([
    'Total -$5.00',
    'Total: -5.00',
    'Total: ($5.00)',
    'Total\n($5.00)',
    'TOTAL\n- $5.00',
    'total -5.00',
    'Total\r\n-$5.00\r\n',
    'Total\n0\n0\n0\n0\n-$5.00',
  ])('detects negative total in %j', (text) => expect(hasNegativeTotal(text)).toBe(true))

  it('is false for a positive total even when other lines are negative', () => {
    expect(hasNegativeTotal('Discount\n-$3.00\nTotal\n0\n0\n$1,203.04\nBalance\n$0.00')).toBe(false)
  })

  it('only looks 5 lines past the label, and a positive same-line total is false', () => {
    expect(hasNegativeTotal('Total\n0\n0\n0\n0\n0\n-$5.00')).toBe(false)
    expect(hasNegativeTotal('Total $5.00')).toBe(false)
  })

  it('ignores Subtotal and Total-prefixed labels', () => {
    expect(hasNegativeTotal('Subtotal\n-$5.00\nTotal Savings\n-$2.00')).toBe(false)
  })

  it('is false without a total or with an empty text', () => {
    expect(hasNegativeTotal('')).toBe(false)
    expect(hasNegativeTotal('Invoice: 1\nBalance\n-$4.80')).toBe(false)
  })
})
