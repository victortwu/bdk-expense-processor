/**
 * F5 (bdk-expense-processor#20, REQ-OBS-5), pure part: the override definition and the per-vendor
 * override rate, computed from decision items (spec .kiro/specs/expense-observability/spec.md section 7).
 *
 * Contract (module `lambdas/shared/expense/overrides.ts`, NEW):
 *   export const HUMAN_ACTIONS = ['correct_and_submit','set_account','submit','retry','skip','approve_vendor'] as const
 *   export const isHumanOverride: (record: unknown) => boolean
 *   export const overrideRateByVendor: (items: readonly unknown[]) =>
 *     Record<string, { decided: number; overridden: number; rate: number }>
 * Both functions are total: any input (null, wrong types) returns a value, never throws.
 * Synthetic data only.
 */
import {
  HUMAN_ACTIONS,
  isHumanOverride,
  overrideRateByVendor,
} from '../../lambdas/shared/expense/overrides'

const AT = '2026-01-02T03:04:05.000Z'
const act = (action: string, ledgerResult?: string) => ({
  action,
  at: AT,
  ...(ledgerResult ? { ledgerResult } : {}),
})
const decided = (action: string, humanActions?: unknown, vendorKey?: string | null) => ({
  pk: 'DOC#x',
  sk: 'decision',
  decidedBy: { stage: 'intent', action, reasonCode: 'bill' },
  ...(vendorKey === undefined ? {} : { vendorKey }),
  ...(humanActions === undefined ? {} : { humanActions }),
})

describe('HUMAN_ACTIONS', () => {
  it('is exactly the six action names the API handlers record', () => {
    expect([...HUMAN_ACTIONS].sort()).toEqual(
      ['approve_vendor', 'correct_and_submit', 'retry', 'set_account', 'skip', 'submit'].sort(),
    )
  })
})

describe('isHumanOverride', () => {
  // CHANGED (was it.each(['auto','skip']) over every HUMAN_ACTION): a human skip after a machine skip
  // agrees with the machine, so for machine skip only booking actions count (decision 2).
  it('machine auto + any known human action is an override', () => {
    for (const a of HUMAN_ACTIONS) {
      expect(isHumanOverride(decided('auto', [act(a)]))).toBe(true)
    }
  })

  it('machine skip + a booking action (any ledgerResult) is an override', () => {
    for (const a of ['correct_and_submit', 'set_account', 'submit', 'retry']) {
      expect(isHumanOverride(decided('skip', [act(a)]))).toBe(true)
      expect(isHumanOverride(decided('skip', [act(a, 'failed')]))).toBe(true)
      expect(isHumanOverride(decided('skip', [act(a, 'submitted')]))).toBe(true)
    }
  })

  it('machine skip + human skip only agrees with the machine: NOT an override', () => {
    expect(isHumanOverride(decided('skip', [act('skip')]))).toBe(false)
    expect(isHumanOverride(decided('skip', [act('skip'), act('skip')]))).toBe(false)
    expect(isHumanOverride(decided('skip', [act('skip', 'submitted')]))).toBe(false)
  })

  it('machine skip + approve_vendor only is NOT an override (nothing was booked)', () => {
    expect(isHumanOverride(decided('skip', [act('approve_vendor')]))).toBe(false)
  })

  it('machine skip + human skip + human submit -> override', () => {
    expect(isHumanOverride(decided('skip', [act('skip'), act('submit')]))).toBe(true)
    expect(isHumanOverride(decided('skip', [act('skip'), act('submit', 'submitted')]))).toBe(true)
  })

  it.each(['auto', 'skip'])(
    'machine %s + a human booking that FAILED is still an override (the human acted)',
    (machine) => {
      expect(isHumanOverride(decided(machine, [act('retry', 'failed')]))).toBe(true)
    },
  )

  it.each(['review', 'hold'])(
    'machine %s + a human booking that SUBMITTED is an override',
    (machine) => {
      for (const a of ['submit', 'retry', 'correct_and_submit', 'set_account']) {
        expect(isHumanOverride(decided(machine, [act(a, 'submitted')]))).toBe(true)
      }
    },
  )

  it.each(['review', 'hold'])(
    'machine %s + a human booking that did not submit is NOT an override',
    (machine) => {
      for (const r of ['failed', 'duplicate', 'conflict']) {
        expect(isHumanOverride(decided(machine, [act('correct_and_submit', r)]))).toBe(false)
      }
      expect(isHumanOverride(decided(machine, [act('submit')]))).toBe(false) // booking action without a ledgerResult
    },
  )

  it.each(['review', 'hold'])(
    'machine %s + skip or approve_vendor is NOT an override (nothing was booked)',
    (machine) => {
      expect(isHumanOverride(decided(machine, [act('skip')]))).toBe(false)
      expect(isHumanOverride(decided(machine, [act('approve_vendor')]))).toBe(false)
      expect(isHumanOverride(decided(machine, [act('skip', 'submitted')]))).toBe(false)
    },
  )

  it('any one qualifying entry among several is enough (earlier failed attempt, later success)', () => {
    expect(
      isHumanOverride(decided('review', [act('retry', 'failed'), act('retry', 'submitted')])),
    ).toBe(true)
  })

  it('duplicate entries do not change the verdict', () => {
    const dup = [act('submit', 'submitted'), act('submit', 'submitted')]
    expect(isHumanOverride(decided('review', dup))).toBe(true)
    expect(isHumanOverride(decided('review', [act('skip'), act('skip')]))).toBe(false)
  })

  it('no human action -> false, whatever the machine decided', () => {
    for (const m of ['auto', 'skip', 'review', 'hold']) {
      expect(isHumanOverride(decided(m))).toBe(false)
      expect(isHumanOverride(decided(m, []))).toBe(false)
    }
  })

  it('malformed humanActions (not an array) -> false, no throw', () => {
    for (const bad of ['submit', 5, null, {}, { action: 'submit' }, true]) {
      expect(isHumanOverride(decided('auto', bad))).toBe(false)
    }
  })

  it('unknown action strings and malformed entries are ignored (they never count as a human action)', () => {
    expect(isHumanOverride(decided('auto', [act('delete_everything')]))).toBe(false)
    expect(isHumanOverride(decided('auto', [null, 'submit', 7, {}, { at: AT }]))).toBe(false)
    expect(isHumanOverride(decided('auto', [act('delete_everything'), act('skip')]))).toBe(true)
    expect(isHumanOverride(decided('review', [act('mystery', 'submitted')]))).toBe(false)
  })

  it('machine decision absent or unknown -> false (nothing to override)', () => {
    expect(isHumanOverride({ humanActions: [act('submit', 'submitted')] })).toBe(false)
    expect(isHumanOverride({ decidedBy: {}, humanActions: [act('submit', 'submitted')] })).toBe(
      false,
    )
    expect(isHumanOverride(decided('martian', [act('submit', 'submitted')]))).toBe(false)
    expect(isHumanOverride({ decidedBy: 'auto', humanActions: [act('skip')] })).toBe(false)
  })

  it.each([null, undefined, 0, 'x', [], () => 1])(
    'non-object record %p -> false, no throw',
    (v) => {
      expect(isHumanOverride(v)).toBe(false)
    },
  )
})

describe('overrideRateByVendor', () => {
  it('empty input -> empty record', () => {
    expect(overrideRateByVendor([])).toEqual({})
  })

  it('counts decided and overridden per vendorKey', () => {
    const items = [
      decided('auto', [act('submit', 'submitted')], 'franz-bakery'), // overridden
      decided('auto', undefined, 'franz-bakery'),
      decided('review', [act('correct_and_submit', 'submitted')], 'franz-bakery'), // overridden
      decided('review', undefined, 'franz-bakery'),
      decided('auto', undefined, 'acme'),
    ]
    expect(overrideRateByVendor(items)).toEqual({
      'franz-bakery': { decided: 4, overridden: 2, rate: 0.5 },
      acme: { decided: 1, overridden: 0, rate: 0 },
    })
  })

  it('rate is overridden / decided, unrounded', () => {
    const items = [
      decided('auto', [act('skip')], 'v'),
      decided('auto', undefined, 'v'),
      decided('auto', undefined, 'v'),
    ]
    const r = overrideRateByVendor(items).v
    expect(r.decided).toBe(3)
    expect(r.overridden).toBe(1)
    expect(r.rate).toBeCloseTo(1 / 3, 10)
  })

  it('a missing, null, empty or non-string vendorKey is counted under "Other"', () => {
    const items = [
      decided('auto', [act('skip')]),
      decided('auto', undefined, null),
      decided('auto', undefined, ''),
      { ...decided('auto'), vendorKey: 42 },
      decided('auto', undefined, 'Other'),
    ]
    expect(overrideRateByVendor(items)).toEqual({ Other: { decided: 5, overridden: 1, rate: 0.2 } })
  })

  it('items lacking decidedBy are not decided: not counted, and a vendor with only such items has no entry', () => {
    const items = [
      { pk: 'DOC#a', sk: 'decision', vendorKey: 'ghost', humanActions: [act('skip')] },
      { pk: 'DOC#b', sk: 'decision', vendorKey: 'ghost', decidedBy: null },
      { pk: 'DOC#c', sk: 'decision', vendorKey: 'real', decidedBy: { action: 'auto' } },
      { pk: 'DOC#d', sk: 'decision', vendorKey: 'real', ledger: { result: 'submitted', at: AT } },
    ]
    const r = overrideRateByVendor(items)
    expect(Object.keys(r)).toEqual(['real'])
    expect(r.real).toEqual({ decided: 1, overridden: 0, rate: 0 })
  })

  it('rate is 0 (never NaN) when nothing is decided', () => {
    for (const r of Object.values(overrideRateByVendor([decided('auto'), decided('hold')]))) {
      expect(Number.isNaN(r.rate)).toBe(false)
    }
    expect(overrideRateByVendor([decided('hold')])).toEqual({
      Other: { decided: 1, overridden: 0, rate: 0 },
    })
  })

  it('junk entries in the input are skipped without throwing', () => {
    const items = [null, undefined, 3, 'x', [], decided('auto', [act('skip')], 'v')]
    expect(overrideRateByVendor(items as unknown[])).toEqual({
      v: { decided: 1, overridden: 1, rate: 1 },
    })
  })

  it('prototype-looking vendor keys are plain own keys (no pollution, no lost bucket)', () => {
    const r = overrideRateByVendor([
      decided('auto', [act('skip')], '__proto__'),
      decided('auto', undefined, 'constructor'),
    ])
    expect(Object.keys(r).sort()).toEqual(['__proto__', 'constructor'])
    expect(({} as Record<string, unknown>).decided).toBeUndefined()
  })

  it('machine skip + human skip is not counted as overridden; skip + skip + submit is', () => {
    const items = [
      decided('skip', [act('skip')], 'v'),
      decided('skip', [act('skip'), act('submit')], 'v'),
      decided('skip', [act('retry', 'failed')], 'v'),
      decided('skip', undefined, 'v'),
    ]
    expect(overrideRateByVendor(items)).toEqual({ v: { decided: 4, overridden: 2, rate: 0.5 } })
  })

  it('rate is computed from the integer counts (overridden / decided), exactly', () => {
    const items = [
      ...Array.from({ length: 7 }, () => decided('auto', [act('submit')], 'v')),
      ...Array.from({ length: 3 }, () => decided('auto', undefined, 'v')),
    ]
    const r = overrideRateByVendor(items).v
    expect(Number.isInteger(r.decided) && Number.isInteger(r.overridden)).toBe(true)
    expect(r.rate).toBe(r.overridden / r.decided)
    expect(r.rate).toBe(0.7)
  })

  it('agrees with isHumanOverride item by item', () => {
    const items = [
      decided('auto', [act('submit', 'failed')], 'v'),
      decided('hold', [act('skip')], 'v'),
      decided('hold', [act('set_account', 'submitted')], 'v'),
      decided('skip', [act('approve_vendor')], 'v'),
    ]
    expect(overrideRateByVendor(items).v.overridden).toBe(items.filter(isHumanOverride).length)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Time ordering (#20 reviewer finding): a human action counts only if it is strictly LATER than the
// machine decision now on the record (`Date.parse(action.at) > Date.parse(record.recordedAt)`).
// recordedAt missing/unparseable -> every action counts (older items). Action `at` missing/unparseable
// -> does not count when recordedAt is valid, counts when recordedAt is absent.
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:10.000Z' // human action
const T2 = '2026-01-01T00:00:20.000Z' // machine decision on the record
const T3 = '2026-01-01T00:00:30.000Z' // human action after the machine decision
const actAt = (action: string, at: unknown, ledgerResult?: string) => ({
  action,
  at,
  ...(ledgerResult ? { ledgerResult } : {}),
})
const decidedAt = (
  action: string,
  recordedAt: unknown,
  humanActions?: unknown,
  vendorKey?: string,
) => ({ ...decided(action, humanActions, vendorKey), recordedAt })

describe('isHumanOverride: the human action must be later than the machine decision', () => {
  it('approve_vendor BEFORE a machine auto decision (vendor_not_found -> approve -> reprocess -> auto) -> false', () => {
    expect(isHumanOverride(decidedAt('auto', T2, [actAt('approve_vendor', T1)]))).toBe(false)
  })

  it('the same item with a human submit AFTER recordedAt -> true', () => {
    expect(
      isHumanOverride(
        decidedAt('auto', T2, [actAt('approve_vendor', T1), actAt('submit', T3, 'submitted')]),
      ),
    ).toBe(true)
  })

  it.each(['review', 'hold'])(
    'machine %s + submitted booking BEFORE recordedAt -> false',
    (machine) => {
      expect(
        isHumanOverride(decidedAt(machine, T2, [actAt('correct_and_submit', T1, 'submitted')])),
      ).toBe(false)
    },
  )

  it('machine skip + human booking BEFORE recordedAt -> false (a later redelivery skip agrees)', () => {
    expect(isHumanOverride(decidedAt('skip', T2, [actAt('submit', T1, 'submitted')]))).toBe(false)
  })

  it('human skip BEFORE a machine auto decision (skip, then redelivery books) -> false', () => {
    expect(isHumanOverride(decidedAt('auto', T2, [actAt('skip', T1)]))).toBe(false)
  })

  it('equal timestamps do not count (strictly later)', () => {
    expect(isHumanOverride(decidedAt('auto', T2, [actAt('submit', T2, 'submitted')]))).toBe(false)
    expect(isHumanOverride(decidedAt('review', T2, [actAt('submit', T2, 'submitted')]))).toBe(false)
  })

  it('equal instants in different notations do not count; a later instant in another offset does', () => {
    expect(
      isHumanOverride(decidedAt('auto', '2026-01-01T01:00:00.000+01:00', [actAt('skip', T0)])),
    ).toBe(false)
    expect(
      isHumanOverride(decidedAt('auto', T2, [actAt('skip', '2026-01-01T01:00:21.000+01:00')])),
    ).toBe(true)
  })

  it('one millisecond later counts', () => {
    expect(
      isHumanOverride(decidedAt('auto', T2, [actAt('skip', '2026-01-01T00:00:20.001Z')])),
    ).toBe(true)
  })

  it('recordedAt missing -> every action counts (older items, back-compat)', () => {
    expect(isHumanOverride(decided('auto', [actAt('approve_vendor', T1)]))).toBe(true)
    expect(isHumanOverride(decided('review', [actAt('submit', T1, 'submitted')]))).toBe(true)
    expect(isHumanOverride(decidedAt('auto', undefined, [actAt('skip', T1)]))).toBe(true)
  })

  it.each([null, '', 'yesterday', 42, {}])(
    'recordedAt unparseable (%p) -> every action counts',
    (bad) => {
      expect(isHumanOverride(decidedAt('auto', bad, [actAt('skip', T0)]))).toBe(true)
      expect(isHumanOverride(decidedAt('review', bad, [actAt('submit', T0, 'submitted')]))).toBe(
        true,
      )
    },
  )

  it.each([undefined, null, '', 'not-a-date', 12345, {}])(
    'action `at` unparseable (%p) with a valid recordedAt -> does not count',
    (badAt) => {
      expect(isHumanOverride(decidedAt('auto', T2, [actAt('skip', badAt)]))).toBe(false)
      expect(isHumanOverride(decidedAt('review', T2, [actAt('submit', badAt, 'submitted')]))).toBe(
        false,
      )
    },
  )

  it('action `at` missing and recordedAt absent -> counts', () => {
    expect(isHumanOverride(decided('auto', [{ action: 'skip' }]))).toBe(true)
    expect(isHumanOverride(decided('auto', [actAt('skip', 'not-a-date')]))).toBe(true)
  })

  it('mixed list: one earlier and one later action -> true on the later one', () => {
    expect(
      isHumanOverride(decidedAt('auto', T2, [actAt('approve_vendor', T1), actAt('skip', T3)])),
    ).toBe(true)
    expect(
      isHumanOverride(
        decidedAt('review', T2, [
          actAt('submit', T1, 'submitted'), // earlier, would count if time were ignored
          actAt('retry', T3, 'failed'), // later, but did not submit
        ]),
      ),
    ).toBe(false)
    expect(
      isHumanOverride(
        decidedAt('review', T2, [actAt('retry', T1, 'failed'), actAt('retry', T3, 'submitted')]),
      ),
    ).toBe(true)
  })

  it('a later action that does not qualify under the machine rule is still ignored (existing semantics kept)', () => {
    expect(isHumanOverride(decidedAt('skip', T2, [actAt('skip', T3)]))).toBe(false)
    expect(isHumanOverride(decidedAt('review', T2, [actAt('skip', T3)]))).toBe(false)
    expect(isHumanOverride(decidedAt('hold', T2, [actAt('approve_vendor', T3)]))).toBe(false)
    expect(isHumanOverride(decidedAt('auto', T2, [actAt('delete_everything', T3)]))).toBe(false)
  })

  it('PINNED, definition under review: machine auto with a failed ledger + a LATER human skip counts as an override', () => {
    const item = {
      ...decidedAt('auto', T2, [actAt('skip', T3)]),
      ledger: { result: 'failed', at: T2 },
    }
    expect(isHumanOverride(item)).toBe(true)
  })

  it("PINNED, definition under review: machine hold (auto_submit_off) + a LATER human submit ('submitted') counts as an override", () => {
    const item = {
      ...decidedAt('hold', T2, [actAt('submit', T3, 'submitted')]),
      decidedBy: { stage: 'rules', action: 'hold', reasonCode: 'auto_submit_off' },
    }
    expect(isHumanOverride(item)).toBe(true)
  })
})

describe('overrideRateByVendor: follows the time ordering', () => {
  it('an approve_vendor before the auto decision is not an override; a later submit is', () => {
    const items = [
      decidedAt('auto', T2, [actAt('approve_vendor', T1)], 'acme'), // not overridden
      decidedAt('auto', T2, [actAt('approve_vendor', T1), actAt('submit', T3)], 'acme'), // overridden
      decidedAt('review', T2, [actAt('submit', T1, 'submitted')], 'acme'), // not (earlier)
      decidedAt('review', T2, [actAt('submit', T3, 'submitted')], 'acme'), // overridden
      decided('auto', [actAt('skip', T1)], 'acme'), // no recordedAt: counts
      decidedAt('auto', T2, undefined, 'acme'),
    ]
    expect(overrideRateByVendor(items)).toEqual({
      acme: { decided: 6, overridden: 3, rate: 0.5 },
    })
  })
})
