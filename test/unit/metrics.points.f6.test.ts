/**
 * F6 (bdk-expense-processor#21), pure point builders. Contract: spec section 7a (D8, D11, D12, D13)
 * and metrics-naming.md.
 *
 * Module under test: lambdas/shared/metrics/points.ts (pure, total, no I/O, never throws)
 *   import type { MetricPoint } from './emitMetrics'
 *   export const decisionPoints: (record: DecisionRecord) => MetricPoint[]
 *   export const llmPoints: (call: LlmCall, trace: LlmCallTrace) => MetricPoint[]
 *   export const humanOverridePoint: (vendorKey: unknown) => MetricPoint
 * Every value is 1 (Count) except ModelLatency (Milliseconds, = trace.latencyMs).
 * Dimension key ORDER inside `dimensions` is part of the contract (the emitter keeps it).
 *
 * Pinned choices (spec silent):
 *  - a record whose decidedBy.action is not one of auto|review|skip|hold yields NO points at all
 *    (cardinality: dimension values come only from the fixed enums);
 *    an unknown reasonCode is emitted as 'other'; an unknown guard drops GuardFired only.
 *  - ModelThrottled is emitted in TWO sets (rollup, and ModelId): the Prod alarm is on [Service, Environment]
 *    and CloudWatch alarms cannot aggregate over a dimension.
 *  - missing / empty / non-string vendorKey -> Vendor 'Other'; missing / empty modelId -> ModelId 'unknown'.
 *  - NoInvoiceNumberOverride only when overrides.invoiceNumberChanged === true.
 */
import {
  DECIDED_BY_ACTIONS,
  GUARDS,
  REASON_CODES,
  type DecisionRecord,
  type LlmCallTrace,
} from '../../lambdas/shared/expense/decisionRecord'
import type { MetricPoint } from '../../lambdas/shared/metrics/emitMetrics'
import { decisionPoints, humanOverridePoint, llmPoints } from '../../lambdas/shared/metrics/points'

const HOSTILE = 'SYNTHETIC-HOSTILE-Invoice#INV-9988 $1,234.56 Franz Bakery Ltd "quoted" \n'

const record = (over: Partial<DecisionRecord> = {}): DecisionRecord => ({
  documentId: 'doc-1',
  tenantId: 'tenant-1',
  recordedAt: '2026-01-01T00:00:00.000Z',
  decidedBy: { stage: 'intent', action: 'auto', reasonCode: 'bill', outcome: 'book' },
  vendorKey: 'franz-bakery',
  ...over,
})

const dimsOf = (p: MetricPoint) => p.dimensions ?? {}
const named = (pts: MetricPoint[], name: string) => pts.filter((p) => p.name === name)
const names = (pts: MetricPoint[]) => pts.map((p) => p.name)

describe('F6 points: BookingDecision (D11)', () => {
  it('1. an auto booking: four sets, in order rollup, Action, Action+ReasonCode, Vendor+Action, value 1 Count', () => {
    const bd = named(decisionPoints(record()), 'BookingDecision')

    expect(bd).toHaveLength(4)
    expect(bd.map((p) => dimsOf(p))).toEqual([
      {},
      { Action: 'auto' },
      { Action: 'auto', ReasonCode: 'bill' },
      { Vendor: 'franz-bakery', Action: 'auto' },
    ])
    expect(bd.map((p) => Object.keys(dimsOf(p)))).toEqual([
      [],
      ['Action'],
      ['Action', 'ReasonCode'],
      ['Vendor', 'Action'],
    ])
    for (const p of bd) {
      expect(p.unit).toBe('Count')
      expect(p.value).toBe(1)
    }
  })

  it.each([undefined, '', 7, null, {}])('2. vendorKey %j -> Vendor "Other"', (vk) => {
    const bd = named(decisionPoints(record({ vendorKey: vk as never })), 'BookingDecision')
    expect(bd.map((p) => dimsOf(p)).find((d) => 'Vendor' in d)).toEqual({
      Vendor: 'Other',
      Action: 'auto',
    })
  })

  it.each(DECIDED_BY_ACTIONS)(
    '3. every action value (%s) is accepted and appears as the Action dimension',
    (action) => {
      const bd = named(
        decisionPoints(record({ decidedBy: { stage: 'rules', action, reasonCode: 'other' } })),
        'BookingDecision',
      )
      expect(bd.filter((p) => dimsOf(p).Action === action)).toHaveLength(3)
    },
  )

  it('4. no decidedBy: NOTHING at all, even with a ledger result and an override flag on the record', () => {
    const pts = decisionPoints(
      record({
        decidedBy: undefined,
        ledger: { result: 'failed', at: '2026-01-01T00:00:01.000Z' },
        overrides: { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
      }),
    )
    expect(pts).toEqual([])
  })

  it('5. a record with only an unknown action yields nothing (dimension values come only from the fixed enums)', () => {
    const pts = decisionPoints(
      record({ decidedBy: { stage: 'intent', action: HOSTILE as never, reasonCode: 'bill' } }),
    )
    expect(pts).toEqual([])
  })

  it('6. an unknown reasonCode is emitted as "other"; an unknown guard drops GuardFired only', () => {
    const pts = decisionPoints(
      record({
        decidedBy: {
          stage: 'intent',
          action: 'review',
          reasonCode: HOSTILE as never,
          guard: HOSTILE as never,
        },
      }),
    )
    const rc = named(pts, 'BookingDecision').find((p) => 'ReasonCode' in dimsOf(p))!
    expect(dimsOf(rc)).toEqual({ Action: 'review', ReasonCode: 'other' })
    expect(named(pts, 'GuardFired')).toHaveLength(0)
    expect(JSON.stringify(pts)).not.toContain('HOSTILE')
  })

  it('7. unknown record shapes never throw (null record, decidedBy of wrong type)', () => {
    expect(() => decisionPoints(null as never)).not.toThrow()
    expect(() => decisionPoints({} as never)).not.toThrow()
    expect(() => decisionPoints(record({ decidedBy: 'x' as never }))).not.toThrow()
    expect(decisionPoints(null as never)).toEqual([])
  })
})

describe('F6 points: guard, duplicate, ledger, override (D12)', () => {
  it('8. GuardFired{Guard} only when a guard is set', () => {
    const none = decisionPoints(record())
    expect(named(none, 'GuardFired')).toHaveLength(0)

    const g = decisionPoints(
      record({
        decidedBy: {
          stage: 'intent',
          action: 'review',
          reasonCode: 'low_intent_confidence',
          guard: 'confidence_floor',
        },
      }),
    )
    const gf = named(g, 'GuardFired')
    expect(gf).toHaveLength(1)
    expect(gf[0]).toMatchObject({
      unit: 'Count',
      value: 1,
      dimensions: { Guard: 'confidence_floor' },
    })
    expect(Object.keys(dimsOf(gf[0]))).toEqual(['Guard'])
  })

  it.each(GUARDS)('9. every guard (%s) maps to its own Guard value', (guard) => {
    const pts = decisionPoints(
      record({ decidedBy: { stage: 'intent', action: 'review', reasonCode: 'other', guard } }),
    )
    expect(dimsOf(named(pts, 'GuardFired')[0])).toEqual({ Guard: guard })
  })

  it('10. DuplicateSkipped only for reasonCode duplicate_charge (which also fires the dedup guard)', () => {
    const dup = decisionPoints(
      record({
        decidedBy: {
          stage: 'intent',
          action: 'skip',
          reasonCode: 'duplicate_charge',
          guard: 'dedup',
          outcome: 'skip_duplicate',
        },
      }),
    )
    expect(named(dup, 'DuplicateSkipped')).toHaveLength(1)
    expect(named(dup, 'DuplicateSkipped')[0]).toMatchObject({ unit: 'Count', value: 1 })
    expect(dimsOf(named(dup, 'DuplicateSkipped')[0])).toEqual({})
    expect(dimsOf(named(dup, 'GuardFired')[0])).toEqual({ Guard: 'dedup' })

    // a possible duplicate by fallback key is a review with the dedup guard, NOT a DuplicateSkipped
    const fb = decisionPoints(
      record({
        decidedBy: {
          stage: 'intent',
          action: 'review',
          reasonCode: 'possible_duplicate_fallback_key',
          guard: 'dedup',
        },
      }),
    )
    expect(named(fb, 'DuplicateSkipped')).toHaveLength(0)
  })

  it.each([
    ['submitted', true, false],
    ['failed', true, true],
    ['conflict', true, false],
    ['duplicate', false, false],
    ['refused', false, false],
  ])('11. ledger.result %s: Attempted=%s, Failed=%s', (result, attempted, failed) => {
    const pts = decisionPoints(
      record({ ledger: { result: result as never, at: '2026-01-01T00:00:01.000Z' } }),
    )
    expect(named(pts, 'LedgerWriteAttempted')).toHaveLength(attempted ? 1 : 0)
    expect(named(pts, 'LedgerWriteFailed')).toHaveLength(failed ? 1 : 0)
    for (const p of [...named(pts, 'LedgerWriteAttempted'), ...named(pts, 'LedgerWriteFailed')]) {
      expect(p).toMatchObject({ unit: 'Count', value: 1 })
      expect(dimsOf(p)).toEqual({})
    }
  })

  it('12. no ledger on the record: neither ledger metric; an unknown ledger result: neither', () => {
    expect(names(decisionPoints(record()))).not.toContain('LedgerWriteAttempted')
    const odd = decisionPoints(record({ ledger: { result: 'SYNTHETIC' as never, at: 'x' } }))
    expect(names(odd)).not.toContain('LedgerWriteAttempted')
    expect(names(odd)).not.toContain('LedgerWriteFailed')
  })

  it('13. NoInvoiceNumberOverride only when overrides.invoiceNumberChanged is true', () => {
    const yes = decisionPoints(
      record({ overrides: { noInvoiceNumberApplied: true, invoiceNumberChanged: true } }),
    )
    expect(named(yes, 'NoInvoiceNumberOverride')).toHaveLength(1)
    expect(named(yes, 'NoInvoiceNumberOverride')[0]).toMatchObject({ unit: 'Count', value: 1 })
    const no = decisionPoints(
      record({ overrides: { noInvoiceNumberApplied: true, invoiceNumberChanged: false } }),
    )
    expect(names(no)).not.toContain('NoInvoiceNumberOverride')
    expect(names(decisionPoints(record()))).not.toContain('NoInvoiceNumberOverride')
  })

  it('14. CatalogMatchBelowThreshold is NOT emitted (D12)', () => {
    const all = decisionPoints(
      record({
        ledger: { result: 'failed', at: 'x' },
        overrides: { noInvoiceNumberApplied: true, invoiceNumberChanged: true },
      }),
    )
    expect(names(all)).not.toContain('CatalogMatchBelowThreshold')
  })
})

describe('F6 points: cardinality and document text', () => {
  it('15. hostile free text in every string field of the record reaches no name, dimension or value', () => {
    const hostile = record({
      documentId: HOSTILE,
      tenantId: HOSTILE,
      recordedAt: HOSTILE,
      intent: {
        financialIntent: HOSTILE,
        invoiceNumber: HOSTILE,
        referencedInvoiceNumbers: [HOSTILE],
        intentConfidence: HOSTILE,
        intentRationale: HOSTILE,
        source: 'model',
      },
      overrides: {
        noInvoiceNumberApplied: true,
        invoiceNumberChanged: true,
        documentProfileHash: HOSTILE,
      },
      llm: {
        intent: {
          modelId: 'm',
          promptHash: HOSTILE,
          latencyMs: 5,
          parseFailed: false,
          errorName: 'X',
        },
      },
      ledger: { result: 'submitted', at: HOSTILE },
      vendorKey: 'franz-bakery',
    })

    const pts = decisionPoints(hostile)

    expect(pts.length).toBeGreaterThan(0)
    const text = JSON.stringify(pts)
    for (const needle of [
      'HOSTILE',
      'INV-9988',
      '1,234.56',
      'Franz Bakery',
      'doc-1',
      'tenant-1',
      'quoted',
    ]) {
      expect(text).not.toContain(needle)
    }
    expect(text).toContain('franz-bakery')
    // values are 1 only
    expect(pts.map((p: MetricPoint) => p.value)).toEqual(pts.map(() => 1))
  })

  it('16. over every action x reasonCode x guard combination: dimension keys and values come only from the fixed enums or the vendorKey', () => {
    const allowedKeys = new Set(['Action', 'ReasonCode', 'Guard', 'Vendor'])
    const enums: Record<string, readonly string[]> = {
      Action: DECIDED_BY_ACTIONS,
      ReasonCode: REASON_CODES,
      Guard: GUARDS,
      Vendor: ['v-1'],
    }
    let seen = 0
    for (const action of DECIDED_BY_ACTIONS) {
      for (const reasonCode of REASON_CODES) {
        for (const guard of [undefined, ...GUARDS]) {
          const pts = decisionPoints(
            record({
              vendorKey: 'v-1',
              decidedBy: { stage: 'intent', action, reasonCode, ...(guard ? { guard } : {}) },
              ledger: { result: 'failed', at: 'x' },
            }),
          )
          for (const p of pts) {
            for (const [k, v] of Object.entries(dimsOf(p))) {
              expect(allowedKeys.has(k)).toBe(true)
              expect(enums[k]).toContain(v)
              seen += 1
            }
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(1000)
  })

  it('17. the same record gives the same points twice (pure, no hidden state)', () => {
    const r = record({ ledger: { result: 'submitted', at: 'x' } })
    expect(decisionPoints(r)).toEqual(decisionPoints(r))
  })

  it('18. the record is not mutated', () => {
    const r = record({ ledger: { result: 'failed', at: 'x' } })
    const before = JSON.stringify(r)
    decisionPoints(r)
    expect(JSON.stringify(r)).toBe(before)
  })
})

describe('F6 points: LLM calls (D8)', () => {
  const trace = (over: Partial<LlmCallTrace> = {}): LlmCallTrace => ({
    modelId: 'model-x',
    promptHash: '0123456789abcdef',
    latencyMs: 812,
    parseFailed: false,
    ...over,
  })

  it.each(['intent', 'line_items'] as const)(
    '19. %s: ModelLatency{LlmCall, ModelId} in Milliseconds, always',
    (call) => {
      const pts = llmPoints(call, trace())

      expect(pts).toEqual([
        {
          name: 'ModelLatency',
          unit: 'Milliseconds',
          value: 812,
          dimensions: { LlmCall: call, ModelId: 'model-x' },
        },
      ])
      expect(Object.keys(dimsOf(pts[0]))).toEqual(['LlmCall', 'ModelId'])
    },
  )

  it('20. parseFailed adds ParseFailure{LlmCall} (Count 1)', () => {
    const pts = llmPoints('line_items', trace({ parseFailed: true }))
    expect(named(pts, 'ParseFailure')).toEqual([
      { name: 'ParseFailure', unit: 'Count', value: 1, dimensions: { LlmCall: 'line_items' } },
    ])
    expect(named(pts, 'ModelLatency')).toHaveLength(1)
  })

  it('21. errorName ThrottlingException adds ModelThrottled in the rollup set AND with ModelId (the alarm cannot sum over ModelId: no SEARCH in alarms); ModelLatency is still emitted', () => {
    const pts = llmPoints('intent', trace({ errorName: 'ThrottlingException' }))
    expect(named(pts, 'ModelThrottled')).toEqual([
      { name: 'ModelThrottled', unit: 'Count', value: 1 },
      { name: 'ModelThrottled', unit: 'Count', value: 1, dimensions: { ModelId: 'model-x' } },
    ])
    expect(named(pts, 'ModelLatency')).toHaveLength(1)
    expect(named(pts, 'ParseFailure')).toHaveLength(0)
  })

  it.each([
    'ValidationException',
    'AccessDeniedException',
    'UnknownError',
    'throttlingexception',
    '',
  ])('22. errorName %j is NOT a throttle', (errorName) => {
    const pts = llmPoints('intent', trace({ errorName }))
    expect(named(pts, 'ModelThrottled')).toHaveLength(0)
  })

  it('23. a clean call has ModelLatency only', () => {
    expect(names(llmPoints('intent', trace()))).toEqual(['ModelLatency'])
  })

  it.each([undefined, '', 5, null])(
    '24. modelId %j -> ModelId "unknown" (never an empty dimension)',
    (modelId) => {
      const pts = llmPoints(
        'intent',
        trace({ modelId: modelId as never, errorName: 'ThrottlingException' }),
      )
      for (const p of named(pts, 'ModelLatency').concat(named(pts, 'ModelThrottled'))) {
        if (p.name === 'ModelThrottled' && !p.dimensions) continue // the rollup point has no ModelId
        expect(dimsOf(p).ModelId).toBe('unknown')
      }
      expect(named(pts, 'ModelThrottled')).toHaveLength(2)
    },
  )

  it('25. promptHash, errorName and any other field never reach a point', () => {
    const pts = llmPoints('intent', trace({ promptHash: HOSTILE, errorName: HOSTILE }))
    expect(JSON.stringify(pts)).not.toContain('HOSTILE')
    expect(JSON.stringify(pts)).not.toContain('0123456789abcdef')
  })

  it('26. null or malformed trace never throws', () => {
    expect(() => llmPoints('intent', null as never)).not.toThrow()
    expect(() => llmPoints('intent', {} as never)).not.toThrow()
  })
})

describe('F6 points: HumanOverride (D13)', () => {
  it('27. HumanOverride{Vendor} Count 1 from the vendorKey', () => {
    expect(humanOverridePoint('franz-bakery')).toEqual({
      name: 'HumanOverride',
      unit: 'Count',
      value: 1,
      dimensions: { Vendor: 'franz-bakery' },
    })
  })

  it.each([undefined, null, '', 3, {}, []])('28. vendorKey %j -> "Other"', (vk) => {
    expect(humanOverridePoint(vk).dimensions).toEqual({ Vendor: 'Other' })
  })
})
