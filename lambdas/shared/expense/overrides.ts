/**
 * REQ-OBS-5 (F5): when did a human override the machine decision, and how often per vendor.
 * Pure and total over decision items: any input returns a value, never throws.
 */
export const BOOKING_ACTIONS = ['correct_and_submit', 'set_account', 'submit', 'retry'] as const
export const HUMAN_ACTIONS = [...BOOKING_ACTIONS, 'skip', 'approve_vendor'] as const
export type HumanActionName = (typeof HUMAN_ACTIONS)[number]

const KNOWN: ReadonlySet<unknown> = new Set(HUMAN_ACTIONS)
const BOOKING: ReadonlySet<unknown> = new Set(BOOKING_ACTIONS)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * Override = a known human action after a machine `auto` decision, a human booking (any result)
 * after a machine `skip` (a human skip agrees with it), or a human booking that submitted after a
 * machine `review` or `hold`. Only actions strictly later than the decision on the record
 * (`recordedAt`) count. Without a parseable `recordedAt` every action counts; with one, an action
 * without a parseable `at` does not.
 */
export const isHumanOverride = (record: unknown): boolean => {
  if (!isObject(record) || !isObject(record.decidedBy) || !Array.isArray(record.humanActions)) {
    return false
  }
  const machine = record.decidedBy.action
  const decidedAt = typeof record.recordedAt === 'string' ? Date.parse(record.recordedAt) : NaN
  const humans = record.humanActions
    .filter(isObject)
    .filter(
      (h) => Number.isNaN(decidedAt) || (typeof h.at === 'string' && Date.parse(h.at) > decidedAt),
    )
  if (machine === 'auto') return humans.some((h) => KNOWN.has(h.action))
  if (machine === 'skip') return humans.some((h) => BOOKING.has(h.action))
  if (machine === 'review' || machine === 'hold') {
    return humans.some((h) => BOOKING.has(h.action) && h.ledgerResult === 'submitted')
  }
  return false
}

export interface OverrideRate {
  decided: number
  overridden: number
  rate: number
}

/** Per `vendorKey` ('Other' when missing or not a non-empty string); items without `decidedBy` are not counted. */
export const overrideRateByVendor = (items: readonly unknown[]): Record<string, OverrideRate> => {
  const byVendor = new Map<string, OverrideRate>()
  for (const item of items) {
    if (!isObject(item) || !isObject(item.decidedBy)) continue
    const key = typeof item.vendorKey === 'string' && item.vendorKey ? item.vendorKey : 'Other'
    const entry = byVendor.get(key) ?? { decided: 0, overridden: 0, rate: 0 }
    entry.decided += 1
    if (isHumanOverride(item)) entry.overridden += 1
    byVendor.set(key, entry)
  }
  for (const entry of byVendor.values()) entry.rate = entry.overridden / entry.decided
  return Object.fromEntries(byVendor)
}
