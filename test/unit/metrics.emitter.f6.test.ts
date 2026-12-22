/**
 * F6 (bdk-expense-processor#21, REQ-OBS-6), emitter. Contract: spec section 7a (D9, D10) and
 * metrics-naming.md.
 *
 * Module under test: lambdas/shared/metrics/emitMetrics.ts
 *   export type MetricService = 'event-handler' | 'api'
 *   export type MetricUnit = 'Count' | 'Milliseconds'
 *   export interface MetricPoint { name: string; unit: MetricUnit; value: number; dimensions?: Record<string, string> }
 *   export const emitMetrics: (service: MetricService, points: readonly MetricPoint[]) => void   // sync, never throws
 *   export const environmentOf: (functionName: string | undefined) => 'beta' | 'prod' | 'unknown'
 *
 * Pinned choices (spec silent):
 *  - a point with a dimension value that is not a non-empty string is DROPPED (the other points still go out);
 *    the 'Other' fallback for Vendor is the builder's job (points.ts), not the emitter's.
 *  - a point with a non-finite or negative value, an unknown unit or an empty name is dropped; 0 is valid.
 *  - Environment is the first '-' segment of AWS_LAMBDA_FUNCTION_NAME, lower-cased, if it is beta or prod;
 *    anything else (unset, empty, other stage names, no '-') is 'unknown'.
 *  - one failure (any step throws) logs ONE logger.warn('Metrics emission failed', { errorName }) per
 *    emitMetrics call, never the message; other groups of the same call are still attempted.
 *  - more than 100 values/metrics in one set are chunked so every line keeps its dimensions and no value is lost.
 */
import { captureEmf, setKey, type EmfCapture } from '../helpers/emf'
import { Metrics } from '@aws-lambda-powertools/metrics'
import { logger } from '../../lambdas/shared/utils/logger'
import {
  emitMetrics,
  environmentOf,
  type MetricPoint,
} from '../../lambdas/shared/metrics/emitMetrics'

let emf: EmfCapture
let warn: jest.SpyInstance
let consoleWarn: jest.SpyInstance

beforeEach(() => {
  emf = captureEmf()
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'Beta-BDK-ExpenseProcessor-Api'
})
afterEach(() => {
  emf.stop()
  jest.restoreAllMocks()
  delete process.env.AWS_LAMBDA_FUNCTION_NAME
  delete process.env.POWERTOOLS_SERVICE_NAME
})

const count = (name: string, dimensions?: Record<string, string>, value = 1): MetricPoint => ({
  name,
  unit: 'Count',
  value,
  ...(dimensions ? { dimensions } : {}),
})

describe('F6 emitter: format, namespace, units', () => {
  it('1. one rollup point: one EMF line, namespace ExpenseProcessor, dims exactly [Service, Environment]', () => {
    emitMetrics('api', [count('HumanOverride')])

    const lines = emf.lines()
    expect(lines).toHaveLength(1)
    expect(lines[0].namespace).toBe('ExpenseProcessor')
    expect(lines[0].dimensionSets).toEqual([['Service', 'Environment']])
    expect(lines[0].dims).toEqual({ Service: 'api', Environment: 'beta' })
    expect(lines[0].metrics).toEqual([{ Name: 'HumanOverride', Unit: 'Count' }])
    expect(lines[0].values.HumanOverride).toBe(1)
  })

  it('2. Milliseconds unit and the value are carried; zero is a valid value', () => {
    emitMetrics('event-handler', [
      {
        name: 'ModelLatency',
        unit: 'Milliseconds',
        value: 0,
        dimensions: { LlmCall: 'intent', ModelId: 'm-1' },
      },
    ])

    const [m] = emf.metrics('ModelLatency')
    expect(m.unit).toBe('Milliseconds')
    expect(m.value).toBe(0)
    expect(m.dims).toEqual({
      Service: 'event-handler',
      Environment: 'beta',
      LlmCall: 'intent',
      ModelId: 'm-1',
    })
  })

  it('3. default dims come first, extras follow in the given order, and the order is stable across calls', () => {
    const pts = [count('BookingDecision', { Vendor: 'franz-bakery', Action: 'auto' })]
    emitMetrics('api', pts)
    emitMetrics('api', pts)

    const [a, b] = emf.lines()
    expect(a.dimensionSets).toEqual([['Service', 'Environment', 'Vendor', 'Action']])
    expect(b.dimensionSets).toEqual(a.dimensionSets)
  })

  it('4. the lowercase `service` dimension never appears, even with POWERTOOLS_SERVICE_NAME set (D9: no singleMetric)', () => {
    process.env.POWERTOOLS_SERVICE_NAME = 'expense-processor'
    emitMetrics('api', [count('A'), count('B', { Action: 'auto' })])

    expect(emf.lines().length).toBeGreaterThan(0)
    for (const l of emf.lines()) {
      expect(l.dimensionSets.flat()).not.toContain('service')
      expect(Object.keys(l.raw)).not.toContain('service')
    }
  })

  it('5. dimensions of one flush do not leak into the next (addDimensions are per group)', () => {
    emitMetrics('api', [count('A', { Action: 'auto' })])
    emitMetrics('api', [count('B')])

    const b = emf.metrics('B')[0]
    expect(b.dimKeys).toEqual(['Service', 'Environment'])
    expect(Object.keys(b.dims)).toEqual(expect.not.arrayContaining(['Action']))
  })
})

describe('F6 emitter: grouping by dimension set (D9)', () => {
  it('6. points sharing a dimension set share one line; each other set is its own line', () => {
    emitMetrics('event-handler', [
      count('LedgerWriteAttempted'),
      count('BookingDecision'),
      count('BookingDecision', { Action: 'auto' }),
      count('BookingDecision', { Action: 'auto', ReasonCode: 'bill' }),
      count('GuardFired', { Guard: 'dedup' }),
    ])

    const lines = emf.lines()
    expect(lines).toHaveLength(4)
    const rollup = lines.find((l) => l.dimensionSets[0].length === 2)!
    expect(rollup.metrics.map((m) => m.Name).sort()).toEqual([
      'BookingDecision',
      'LedgerWriteAttempted',
    ])
    expect(lines.map((l) => l.dimensionSets.length)).toEqual([1, 1, 1, 1]) // one set per line, never two
    expect(emf.metrics('BookingDecision').map(setKey).sort()).toEqual([
      'Service,Environment',
      'Service,Environment,Action',
      'Service,Environment,Action,ReasonCode',
    ])
  })

  it('7. same dimension KEYS with different VALUES are separate lines (one value per dimension per line)', () => {
    emitMetrics('api', [
      count('HumanOverride', { Vendor: 'a' }),
      count('HumanOverride', { Vendor: 'b' }),
      count('HumanOverride', { Vendor: 'a' }),
    ])

    const lines = emf.lines()
    expect(lines).toHaveLength(2)
    const total = Object.fromEntries(
      emf.metrics('HumanOverride').map((m) => [m.dims.Vendor, m.value]),
    )
    expect(total).toEqual({ a: 2, b: 1 })
  })

  it('8. the same metric in several sets is emitted once per set (no cross-set mixing of values)', () => {
    emitMetrics('event-handler', [
      count('BookingDecision', undefined, 1),
      count('BookingDecision', { Action: 'review' }, 1),
    ])

    const by = Object.fromEntries(emf.metrics('BookingDecision').map((m) => [setKey(m), m.value]))
    expect(by).toEqual({ 'Service,Environment': 1, 'Service,Environment,Action': 1 })
  })
})

describe('F6 emitter: environment (D10)', () => {
  it.each([
    ['Beta-BDK-ExpenseProcessor-Api', 'beta'],
    ['Prod-BDK-ExpenseProcessor-EventHandler', 'prod'],
    ['PROD-BDK-ExpenseProcessor-Api', 'prod'],
    ['Gamma-BDK-ExpenseProcessor-Api', 'unknown'],
    ['-Api', 'unknown'],
    ['', 'unknown'],
    ['totally odd name with spaces', 'unknown'],
    ['Beta', 'unknown'],
  ])('9. AWS_LAMBDA_FUNCTION_NAME %j -> Environment %s', (fn, expected) => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = fn
    expect(environmentOf(fn)).toBe(expected)

    emitMetrics('api', [count('HumanOverride')])

    expect(emf.lines()[0].dims.Environment).toBe(expected)
  })

  it('10. AWS_LAMBDA_FUNCTION_NAME unset -> unknown', () => {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME
    expect(environmentOf(undefined)).toBe('unknown')

    emitMetrics('api', [count('HumanOverride')])

    expect(emf.lines()[0].dims.Environment).toBe('unknown')
  })
})

describe('F6 emitter: empty and invalid input', () => {
  it('11. an empty point list emits nothing and does not warn (no "no metrics" console noise)', () => {
    expect(() => emitMetrics('api', [])).not.toThrow()

    expect(emf.lines()).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    expect(consoleWarn).not.toHaveBeenCalled()
  })

  it.each([
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
  ])(
    '12. a dimension value that is %s: that point is dropped, the others still go out, no empty dimension is emitted',
    (_n, bad) => {
      emitMetrics('event-handler', [
        count('BookingDecision', { Vendor: bad as never, Action: 'auto' }),
        count('LedgerWriteAttempted'),
      ])

      expect(emf.metrics('BookingDecision')).toHaveLength(0)
      expect(emf.metrics('LedgerWriteAttempted')).toHaveLength(1)
      for (const l of emf.lines()) for (const v of Object.values(l.dims)) expect(v).not.toBe('')
    },
  )

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['negative', -1],
    ['a string', '3' as unknown as number],
    ['undefined', undefined as unknown as number],
  ])(
    '13. value %s: that point is dropped, a valid sibling still goes out, nothing throws',
    (_n, bad) => {
      expect(() =>
        emitMetrics('api', [{ name: 'Bad', unit: 'Count', value: bad }, count('Good')]),
      ).not.toThrow()

      expect(emf.metrics('Bad')).toHaveLength(0)
      expect(emf.metrics('Good')).toHaveLength(1)
    },
  )

  it('14. unknown unit or empty name: dropped, valid sibling still goes out', () => {
    expect(() =>
      emitMetrics('api', [
        { name: 'X', unit: 'Parsecs' as never, value: 1 },
        { name: '', unit: 'Count', value: 1 },
        count('Good'),
      ]),
    ).not.toThrow()

    expect(emf.metrics().map((m) => m.name)).toEqual(['Good'])
  })

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf'])(
    '14b. unit %s (an inherited property name, not an own unit) is dropped; its valid siblings in the same dimension set are still emitted',
    (unit) => {
      const dims = { Action: 'auto' }
      expect(() =>
        emitMetrics('api', [
          count('SiblingBefore', dims),
          { name: 'Bad', unit: unit as never, value: 1, dimensions: dims },
          count('SiblingAfter', dims),
        ]),
      ).not.toThrow()

      expect(emf.metrics('Bad')).toHaveLength(0)
      expect(emf.metrics('SiblingBefore')).toHaveLength(1)
      expect(emf.metrics('SiblingAfter')).toHaveLength(1)
      expect(emf.metrics('SiblingBefore')[0].dims.Action).toBe('auto')
    },
  )

  it.each([
    [
      'an object whose toString throws',
      () =>
        ({
          toString() {
            throw new Error('hostile toString')
          },
        }) as unknown,
    ],
    ['a Symbol()', () => Symbol('unit') as unknown],
  ])(
    '14c. unit that is %s: the point is dropped, valid siblings in both dimension sets are still emitted, nothing throws',
    (_label, mk) => {
      const dimsA = { Action: 'auto' }
      const dimsB = { Action: 'skip' }
      expect(() =>
        emitMetrics('api', [
          count('A1', dimsA),
          { name: 'BadA', unit: mk() as unknown as never, value: 1, dimensions: dimsA },
          count('A2', dimsA),
          count('B1', dimsB),
          { name: 'BadB', unit: mk() as unknown as never, value: 1, dimensions: dimsB },
          count('B2', dimsB),
          { name: 'BadNoDims', unit: mk() as unknown as never, value: 1 },
          count('Plain'),
        ]),
      ).not.toThrow()

      expect(
        emf
          .metrics()
          .map((m) => m.name)
          .sort(),
      ).toEqual(['A1', 'A2', 'B1', 'B2', 'Plain'])
      expect(emf.metrics('A1')[0].dims.Action).toBe('auto')
      expect(emf.metrics('B2')[0].dims.Action).toBe('skip')
    },
  )

  it('15. garbage in place of the list (null, undefined, points that are not objects) never throws', () => {
    expect(() => emitMetrics('api', null as never)).not.toThrow()
    expect(() => emitMetrics('api', undefined as never)).not.toThrow()
    expect(() => emitMetrics('api', [null, 3, 'x', undefined] as never)).not.toThrow()
    expect(emf.lines()).toHaveLength(0)
  })

  it('16. a huge list (250 distinct names in one set): never throws, every metric emitted once, every line keeps its dims', () => {
    const pts = Array.from({ length: 250 }, (_, i) => count(`M${i}`, { Action: 'auto' }))

    expect(() => emitMetrics('api', pts)).not.toThrow()

    expect(new Set(emf.metrics().map((m) => m.name)).size).toBe(250)
    expect(emf.metrics()).toHaveLength(250)
    for (const l of emf.lines()) {
      expect(l.metrics.length).toBeLessThanOrEqual(100)
      expect(l.dimensionSets).toEqual([['Service', 'Environment', 'Action']])
      expect(l.dims.Action).toBe('auto')
    }
  })

  it('17. 1000 values of one metric in one set: nothing lost, every line keeps its dims', () => {
    const pts = Array.from({ length: 1000 }, () => count('GuardFired', { Guard: 'dedup' }))

    expect(() => emitMetrics('api', pts)).not.toThrow()

    const total = emf.metrics('GuardFired').reduce((a, m) => a + m.value, 0)
    expect(total).toBe(1000)
    for (const m of emf.metrics('GuardFired'))
      expect(m.dimKeys).toEqual(['Service', 'Environment', 'Guard'])
  })
})

describe('F6 emitter: failure isolation', () => {
  const methods = [
    'clearDefaultDimensions',
    'setDefaultDimensions',
    'addDimensions',
    'addMetric',
    'publishStoredMetrics',
  ] as const

  it.each(methods)(
    '18. Metrics.%s throws: emitMetrics returns, ONE warn with errorName only, no metric emitted',
    (method) => {
      const err = Object.assign(new Error('SYNTHETIC-SECRET-MESSAGE'), {
        name: 'SyntheticMetricsError',
      })
      jest.spyOn(Metrics.prototype, method as never).mockImplementation((() => {
        throw err
      }) as never)

      expect(() => emitMetrics('api', [count('HumanOverride', { Vendor: 'a' })])).not.toThrow()

      expect(emf.lines()).toHaveLength(0)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('Metrics emission failed', {
        errorName: 'SyntheticMetricsError',
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('SYNTHETIC-SECRET-MESSAGE')
    },
  )

  it('19. a failure while publishing one group does not stop the next group; still ONE warn per call', () => {
    const real = Metrics.prototype.publishStoredMetrics
    let n = 0
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(function (
      this: Metrics,
    ) {
      n += 1
      if (n === 1) throw new Error('SYNTHETIC first group')
      return real.call(this)
    })

    expect(() =>
      emitMetrics('api', [count('A', { Action: 'auto' }), count('B', { Action: 'review' })]),
    ).not.toThrow()

    expect(emf.lines()).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('20. a non-Error throw (string, null) is reported as errorName UnknownError', () => {
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw 'SYNTHETIC string throw' // eslint-disable-line no-throw-literal
    })

    expect(() => emitMetrics('api', [count('A')])).not.toThrow()

    expect(warn).toHaveBeenCalledWith('Metrics emission failed', { errorName: 'UnknownError' })
  })

  it('21. the failure log itself throwing cannot escape', () => {
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw new Error('x')
    })
    warn.mockImplementation(() => {
      throw new Error('logger down')
    })

    expect(() => emitMetrics('api', [count('A')])).not.toThrow()
  })

  it('22. the failure does not emit a metric of its own (no ObservabilityWriteFailed, no recursion)', () => {
    jest.spyOn(Metrics.prototype, 'publishStoredMetrics').mockImplementation(() => {
      throw new Error('x')
    })

    emitMetrics('api', [count('A')])

    expect(emf.text()).not.toContain('ObservabilityWriteFailed')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('23. it is synchronous: returns undefined (not a promise), so a stuck stdout cannot make a caller wait', () => {
    const r = emitMetrics('api', [count('A')]) as unknown
    expect(r).toBeUndefined()
  })

  it('24. a sink that throws (stdout / console.log) does not escape', () => {
    emf.stop()
    jest.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('SYNTHETIC sink down')
    })
    jest.spyOn(process.stdout, 'write').mockImplementation((() => {
      throw new Error('SYNTHETIC sink down')
    }) as never)

    expect(() => emitMetrics('api', [count('A')])).not.toThrow()
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1)
  })
})
