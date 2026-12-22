/**
 * The machine decision record: `DOC#{id}/decision`, a separate item from the booking state
 * (spec .kiro/specs/expense-observability/spec.md, D1-D6). Written by `recordDecision` only,
 * with flat SET assignments so fields owned by other writers survive.
 */
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { BookOutcome } from '../booking/bookExpense'
import { decisionKey } from '../keys'
import { promptHash } from '../utils/promptHash'

/** The fixed enums of `decidedBy` (spec section 4). `docs/openapi.yaml` must list the same values. */
export const DECISION_STAGES = ['vendor', 'intent', 'rules'] as const
export const DECIDED_BY_ACTIONS = ['auto', 'review', 'skip', 'hold'] as const
export const GUARDS = ['confidence_floor', 'multi_invoice', 'non_positive_amount', 'dedup'] as const
export const REASON_CODES = [
  'bill',
  'duplicate_charge',
  'low_intent_confidence',
  'reminder',
  'statement',
  'unknown_intent',
  'receipt_for_booked_charge',
  'receipt_without_recorded_bill',
  'multiple_invoice_references',
  'non_positive_amount',
  'possible_duplicate_fallback_key',
  'vendor_not_found',
  'rules_math_error',
  'rules_pick_expense_account',
  'rules_unmatched_items',
  'rules_new_vendor',
  'auto_submit_off',
  'rules_ready',
  'other',
] as const
/** The raw `BookingOutcome.action` values. */
export const DECISION_OUTCOMES = [
  'book',
  'skip_duplicate',
  'informational',
  'needs_review',
] as const

export type DecisionStage = (typeof DECISION_STAGES)[number]
export type DecidedByAction = (typeof DECIDED_BY_ACTIONS)[number]
export type Guard = (typeof GUARDS)[number]
export type ReasonCode = (typeof REASON_CODES)[number]
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number]

export interface DecidedBy {
  stage: DecisionStage
  action: DecidedByAction
  reasonCode: ReasonCode
  guard?: Guard
  outcome?: DecisionOutcome
}

/** `model` = classifyIntent ran; `missing_extracted_text` = the gate's built-in fallback. */
export type IntentSource = 'model' | 'missing_extracted_text'

/** The Stage-2 result before the noInvoiceNumber override, capped for storage (D5, D6). */
export interface IntentSnapshot {
  financialIntent: string
  invoiceNumber?: string
  referencedInvoiceNumbers: string[]
  intentConfidence: string
  intentRationale: string
  source: IntentSource
}

/** The Stage-2 result as the intent gate produced it, before truncation. */
export interface RawIntent {
  result: Omit<IntentSnapshot, 'source'>
  source: IntentSource
}

/** What the intent gate (decideBooking) answered. Loosely typed on purpose: the mapper must be total. */
export interface GateFacts {
  action: unknown
  reason?: unknown
}

/** What the rules stage (applyRules) and the vendor's autoSubmit flag said. */
export interface RulesFacts {
  status: unknown
  needsInputType?: unknown
  hasPayload: boolean
  autoSubmit: boolean
}

/** What the vendor rule fed the intent gate. The profile text is hashed at flush time, never stored. */
export interface OverrideInputs {
  noInvoiceNumber: boolean
  documentProfile?: string
}

/** How vendor-rule overrides shaped the Stage-2 result (REQ-OBS-3). */
export interface OverrideTrace {
  noInvoiceNumberApplied: boolean
  invoiceNumberChanged: boolean
  /** First 16 hex chars of SHA-256 of the profile passed to classifyIntent. */
  documentProfileHash?: string
}

export type LlmCall = 'intent' | 'line_items'

/** One Bedrock call (REQ-OBS-4). No prompt, document, model output or error message, ever. */
export interface LlmCallTrace {
  modelId: string
  /** First 16 hex chars of SHA-256 of the system prompt actually sent. */
  promptHash: string
  /** Wall time of the send, including SDK-internal retries and response parsing. */
  latencyMs: number
  /** The parser took its fallback path. */
  parseFailed: boolean
  /** Set only when the call threw. */
  errorName?: string
}

/** Receives one call's trace. Fire and forget: a failure of it must never reach the caller. */
export type LlmTraceSink = (trace: LlmCallTrace) => unknown

export type LlmTrace = Partial<Record<LlmCall, LlmCallTrace>>

/** The `bookExpense` outcome kind. */
export type LedgerResult = BookOutcome['kind']

/** The machine booking's ledger result, replaced as a whole (F5). */
export interface LedgerTrace {
  result: LedgerResult
  at: string
}

/** Per-record facts collected while the booking path runs; flushed once at the end. */
export interface DecisionTrace {
  /** True once this run wrote the booking state. */
  committed: boolean
  documentId?: string
  tenantId?: string
  intent?: RawIntent
  /** The intent gate ran and answered this. */
  gate?: GateFacts
  /** The vendor-rule inputs of the intent gate; set only when it ran. */
  overrideInputs?: OverrideInputs
  /** The rules stage ran and answered this. */
  rules?: RulesFacts
  /** No QBO vendor was resolved. */
  vendorNotFound?: boolean
  /** The Bedrock calls that completed or failed in this run. */
  llm?: LlmTrace
  /** The `bookExpense` outcome of this run; absent when no booking was attempted. */
  ledger?: LedgerTrace
  /** The vendor rule slug, or 'Other' when no rule was found. */
  vendorKey?: string
}

export interface DecisionRecord {
  documentId: string
  tenantId: string
  recordedAt: string
  intent?: IntentSnapshot
  decidedBy?: DecidedBy
  overrides?: OverrideTrace
  llm?: LlmTrace
  ledger?: LedgerTrace
  vendorKey?: string
}

const MAX_RATIONALE = 1000
const MAX_REFERENCES = 50
const MAX_INVOICE_NUMBER = 64

/** Cut to at most `max` UTF-16 units (so also at most `max` code points), never mid surrogate pair. */
const truncate = (value: string, max: number): string => {
  if (value.length <= max) return value
  const cut = value.slice(0, max)
  const last = cut.charCodeAt(max - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

export const toIntentSnapshot = (
  intent: Omit<IntentSnapshot, 'source'>,
  source: IntentSource,
): IntentSnapshot => ({
  financialIntent: intent.financialIntent,
  ...(intent.invoiceNumber
    ? { invoiceNumber: truncate(intent.invoiceNumber, MAX_INVOICE_NUMBER) }
    : {}),
  referencedInvoiceNumbers: intent.referencedInvoiceNumbers
    .slice(0, MAX_REFERENCES)
    .map((ref) => truncate(ref, MAX_INVOICE_NUMBER)),
  intentConfidence: intent.intentConfidence,
  intentRationale: truncate(intent.intentRationale, MAX_RATIONALE),
  source,
})

/** decideBooking reasons that are reason codes, with the guard each one trips. A Map: no prototype keys. */
const GATE_REASONS = new Map<string, { reasonCode: ReasonCode; guard?: Guard }>([
  ['low_intent_confidence', { reasonCode: 'low_intent_confidence', guard: 'confidence_floor' }],
  ['reminder', { reasonCode: 'reminder' }],
  ['statement', { reasonCode: 'statement' }],
  ['unknown_intent', { reasonCode: 'unknown_intent' }],
  ['receipt_for_booked_charge', { reasonCode: 'receipt_for_booked_charge' }],
  ['receipt_without_recorded_bill', { reasonCode: 'receipt_without_recorded_bill' }],
  [
    'multiple_invoice_references',
    { reasonCode: 'multiple_invoice_references', guard: 'multi_invoice' },
  ],
  ['non_positive_amount', { reasonCode: 'non_positive_amount', guard: 'non_positive_amount' }],
  [
    'possible_duplicate_fallback_key',
    { reasonCode: 'possible_duplicate_fallback_key', guard: 'dedup' },
  ],
])

const RULES_REASONS = new Map<unknown, ReasonCode>([
  [undefined, 'rules_pick_expense_account'], // same default the handler uses for the notification
  ['pick_expense_account', 'rules_pick_expense_account'],
  ['math_error', 'rules_math_error'],
  ['unmatched_items', 'rules_unmatched_items'],
  ['new_vendor', 'rules_new_vendor'],
])

const OUTCOMES: ReadonlySet<unknown> = new Set(DECISION_OUTCOMES)

/** The gate outcome decided the record without the rules stage (anything but `book`). */
const fromGate = (gate: GateFacts): DecidedBy => {
  const outcome = OUTCOMES.has(gate.action) ? (gate.action as DecisionOutcome) : undefined
  const found = typeof gate.reason === 'string' ? GATE_REASONS.get(gate.reason) : undefined
  const base = { stage: 'intent', ...(outcome ? { outcome } : {}) } as const
  if (gate.action === 'skip_duplicate') {
    return { ...base, action: 'skip', reasonCode: 'duplicate_charge', guard: 'dedup' }
  }
  const action = gate.action === 'informational' ? 'skip' : 'review'
  return {
    ...base,
    action,
    reasonCode: found?.reasonCode ?? 'other',
    ...(found?.guard ? { guard: found.guard } : {}),
  }
}

/**
 * Total and pure: `decidedBy` for the facts in `trace`, or undefined when no decision stage ran.
 * Unknown reasons, actions or types map to `other` or are omitted; the raw strings are never stored.
 */
export const toDecidedBy = (trace: DecisionTrace): DecidedBy | undefined => {
  if (trace.vendorNotFound) {
    return { stage: 'vendor', action: 'review', reasonCode: 'vendor_not_found' }
  }
  const { gate, rules } = trace
  if (gate && gate.action !== 'book') return fromGate(gate)
  if (!rules) return undefined
  const outcome = gate ? ({ outcome: 'book' } as const) : {}
  if (rules.status === 'needs_input') {
    return {
      stage: 'rules',
      action: 'review',
      reasonCode: RULES_REASONS.get(rules.needsInputType) ?? 'other',
      ...outcome,
    }
  }
  const stage = gate ? 'intent' : 'rules'
  if (rules.status !== 'ready' || !rules.hasPayload) {
    return { stage, action: 'hold', reasonCode: 'other', ...outcome }
  }
  return rules.autoSubmit
    ? { stage, action: 'auto', reasonCode: gate ? 'bill' : 'rules_ready', ...outcome }
    : { stage, action: 'hold', reasonCode: 'auto_submit_off', ...outcome }
}

/** Overrides for the gate facts in `trace`, or undefined when the gate did not run. */
export const toOverrideTrace = (trace: DecisionTrace): OverrideTrace | undefined => {
  const { overrideInputs: inputs, intent } = trace
  if (!inputs || !intent) return undefined
  const { noInvoiceNumber, documentProfile } = inputs
  const { invoiceNumber, referencedInvoiceNumbers } = intent.result
  return {
    noInvoiceNumberApplied: noInvoiceNumber,
    invoiceNumberChanged:
      noInvoiceNumber && (!!invoiceNumber || referencedInvoiceNumbers.length > 0),
    // classifyIntent only saw the profile when the model ran.
    ...(documentProfile && intent.source === 'model'
      ? {
          documentProfileHash: promptHash(documentProfile),
        }
      : {}),
  }
}

/** Copies only the known fields, so nothing else can reach the stored record. */
const toLlmTrace = (llm: LlmTrace): LlmTrace =>
  Object.fromEntries(
    Object.entries(llm).map(([call, t]) => [
      call,
      {
        modelId: t.modelId,
        promptHash: t.promptHash,
        latencyMs: t.latencyMs,
        parseFailed: t.parseFailed,
        ...(t.errorName !== undefined ? { errorName: t.errorName } : {}),
      },
    ]),
  )

/** The record to store for `trace`, or undefined when nothing should be written. */
export const toDecisionRecord = (trace: DecisionTrace): DecisionRecord | undefined => {
  if (!trace.committed || !trace.documentId || !trace.tenantId) return undefined
  const decidedBy = toDecidedBy(trace)
  if (!trace.intent && !decidedBy) return undefined
  const overrides = toOverrideTrace(trace)
  return {
    documentId: trace.documentId,
    tenantId: trace.tenantId,
    recordedAt: new Date().toISOString(),
    ...(trace.intent ? { intent: toIntentSnapshot(trace.intent.result, trace.intent.source) } : {}),
    ...(decidedBy ? { decidedBy } : {}),
    ...(overrides ? { overrides } : {}),
    ...(trace.llm && Object.keys(trace.llm).length > 0 ? { llm: toLlmTrace(trace.llm) } : {}),
    ...(trace.ledger ? { ledger: { result: trace.ledger.result, at: trace.ledger.at } } : {}),
    ...(trace.vendorKey ? { vendorKey: trace.vendorKey } : {}),
  }
}

/** One flat `SET #a = :a, ...` over the defined fields of `record`. */
export const recordDecision = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  record: DecisionRecord,
): Promise<void> => {
  const entries = Object.entries(record).filter(([, value]) => value !== undefined)
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: decisionKey(record.documentId),
      UpdateExpression: `SET ${entries.map(([name]) => `#${name} = :${name}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(entries.map(([name]) => [`#${name}`, name])),
      ExpressionAttributeValues: Object.fromEntries(
        entries.map(([name, value]) => [`:${name}`, value]),
      ),
    }),
  )
}
