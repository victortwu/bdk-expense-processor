import {
  DECIDED_BY_ACTIONS,
  GUARDS,
  REASON_CODES,
  type DecisionRecord,
  type LlmCall,
  type LlmCallTrace,
} from '../expense/decisionRecord'
import type { MetricPoint } from './emitMetrics'

/**
 * Pure builders: stored facts in, metric points out. Only bounded enums and the vendor rule key become
 * dimensions; no document text, id, amount or name ever reaches a point. They never throw.
 */

const isOneOf = <T extends string>(list: readonly T[], v: unknown): v is T => list.includes(v as T)

const count = (name: string, dimensions?: Record<string, string>): MetricPoint => ({
  name,
  unit: 'Count',
  value: 1,
  ...(dimensions && { dimensions }),
})

const vendorOf = (vendorKey: unknown): string =>
  typeof vendorKey === 'string' && vendorKey ? vendorKey : 'Other'

export const decisionPoints = (record: DecisionRecord): MetricPoint[] => {
  try {
    const d = record?.decidedBy
    if (!isOneOf(DECIDED_BY_ACTIONS, d?.action)) return []
    const Action = d.action
    const ReasonCode = isOneOf(REASON_CODES, d.reasonCode) ? d.reasonCode : 'other'
    const result = record.ledger?.result
    return [
      count('BookingDecision'),
      count('BookingDecision', { Action }),
      count('BookingDecision', { Action, ReasonCode }),
      count('BookingDecision', { Vendor: vendorOf(record.vendorKey), Action }),
      ...(isOneOf(GUARDS, d.guard) ? [count('GuardFired', { Guard: d.guard })] : []),
      ...(d.reasonCode === 'duplicate_charge' ? [count('DuplicateSkipped')] : []),
      ...(result === 'submitted' || result === 'failed' || result === 'conflict'
        ? [count('LedgerWriteAttempted')]
        : []),
      ...(result === 'failed' ? [count('LedgerWriteFailed')] : []),
      ...(record.overrides?.invoiceNumberChanged === true
        ? [count('NoInvoiceNumberOverride')]
        : []),
    ]
  } catch {
    return []
  }
}

export const llmPoints = (LlmCall: LlmCall, trace: LlmCallTrace): MetricPoint[] => {
  try {
    const ModelId = typeof trace.modelId === 'string' && trace.modelId ? trace.modelId : 'unknown'
    return [
      {
        name: 'ModelLatency',
        unit: 'Milliseconds',
        value: trace.latencyMs,
        dimensions: { LlmCall, ModelId },
      },
      ...(trace.parseFailed ? [count('ParseFailure', { LlmCall })] : []),
      // The rollup set is what the alarm uses: alarms cannot sum over ModelId.
      ...(trace.errorName === 'ThrottlingException'
        ? [count('ModelThrottled'), count('ModelThrottled', { ModelId })]
        : []),
    ]
  } catch {
    return []
  }
}

export const humanOverridePoint = (vendorKey: unknown): MetricPoint =>
  count('HumanOverride', { Vendor: vendorOf(vendorKey) })
