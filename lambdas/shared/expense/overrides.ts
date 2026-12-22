/**
 * REQ-OBS-5 (F5): when did a human override the machine decision, and how often per vendor.
 * Pure and total over decision items: any input returns a value, never throws.
 */
import type { LedgerResult } from './decisionRecord'

export const HUMAN_ACTIONS = [
  'correct_and_submit',
  'set_account',
  'submit',
  'retry',
  'skip',
  'approve_vendor',
] as const
export type HumanActionName = (typeof HUMAN_ACTIONS)[number]

/** What a human booking can record: every outcome that means the human acted (not `refused`). */
export type HumanLedgerResult = Exclude<LedgerResult, 'refused'>

export interface HumanAction {
  action: HumanActionName
  at: string
  ledgerResult?: HumanLedgerResult
}

const KNOWN: ReadonlySet<unknown> = new Set(HUMAN_ACTIONS)
const BOOKING: ReadonlySet<unknown> = new Set([
  'correct_and_submit',
  'set_account',
  'submit',
  'retry',
])

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * Override = a known human action after a machine `auto` or `skip` decision, or a human booking
 * that submitted after a machine `review` or `hold`.
 */
export const isHumanOverride = (record: unknown): boolean => {
  if (!isObject(record) || !isObject(record.decidedBy) || !Array.isArray(record.humanActions)) {
    return false
  }
  const machine = record.decidedBy.action
  const humans = record.humanActions.filter(isObject).filter((h) => KNOWN.has(h.action))
  if (machine === 'auto' || machine === 'skip') return humans.length > 0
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
    entry.rate = entry.overridden / entry.decided
    byVendor.set(key, entry)
  }
  return Object.fromEntries(byVendor)
}
