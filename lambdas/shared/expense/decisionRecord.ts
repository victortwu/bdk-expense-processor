/**
 * The machine decision record: `DOC#{id}/decision`, a separate item from the booking state
 * (spec .kiro/specs/expense-observability/spec.md, D1-D6). Written by `recordDecision` only,
 * with flat SET assignments so fields owned by other writers survive.
 */
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { decisionKey } from '../keys'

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

/** Per-record facts collected while the booking path runs; flushed once at the end. */
export interface DecisionTrace {
  /** True once this run wrote the booking state. */
  committed: boolean
  documentId?: string
  tenantId?: string
  intent?: RawIntent
}

export interface DecisionRecord {
  documentId: string
  tenantId: string
  recordedAt: string
  intent?: IntentSnapshot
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

/** The record to store for `trace`, or undefined when nothing should be written. */
export const toDecisionRecord = (trace: DecisionTrace): DecisionRecord | undefined =>
  trace.committed && trace.documentId && trace.tenantId && trace.intent
    ? {
        documentId: trace.documentId,
        tenantId: trace.tenantId,
        recordedAt: new Date().toISOString(),
        intent: toIntentSnapshot(trace.intent.result, trace.intent.source),
      }
    : undefined

/** One flat `SET #a = :a, ...` over the defined fields of `record`. */
export const recordDecision = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  record: DecisionRecord,
): Promise<void> => {
  // The key attributes are never part of the SET.
  const entries = Object.entries(record).filter(
    ([name, value]) => value !== undefined && name !== 'pk' && name !== 'sk',
  )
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
