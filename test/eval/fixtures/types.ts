/**
 * SYNTHETIC EVAL FIXTURE TYPES (REQ-OBS-7, issue #22).
 *
 * Everything under test/eval/fixtures/ is SYNTHETIC: invented vendors' document text, invented
 * numbers, no real document, email, name, address or account number. Real vendor documents live
 * only in the private local harness (see docs/eval-coverage.md) and must never be copied here.
 */
import type { BookingOutcome, FinancialIntent } from '../../../lambdas/event-handler/intent/types'

/** The structural hazards the set must cover. Each tag names one known hard case. */
export type HardCase =
  | 'repeating-footer-code'
  | 'autopay-reminder'
  | 'multiline-receipt-positive-total'
  | 'multiline-receipt-negative-total'
  | 'email-body-attachment-duplicate'
  | 'own-number-in-references'

/** The rule fields that matter to the intent gate (a subset of VendorRule). */
export interface EvalRule {
  /** Expected DynamoDB partition key, e.g. 'RULE#centurylink'. Must equal ruleKey(vendorName).pk. */
  ruleId: string
  ruleType: 'catalog_reconcile' | 'amount_range'
  documentProfile?: string
  noInvoiceNumber?: boolean
}

export interface EvalCase {
  /** Unique, kebab-case. Required ids are listed in evalSet.test.ts. */
  id: string
  hardCases: HardCase[]
  /** Vendor name as Parsely emits it (free text, not a slug). */
  vendorName: string
  rule: EvalRule
  /** Synthetic QBO vendor id used as `vendorId` for charge keys. */
  vendorId: string
  /** Synthetic OCR/email text that reproduces the structural hazard. */
  extractedText: string
  /** What Parsely would put in detail.amounts[0] (before the negative-Total override). */
  storedAmount: number
  documentDate: string
  /**
   * What the model would plausibly return. An object is JSON.stringify'd; a string is passed as-is
   * (use a string for fenced or malformed output).
   */
  modelOutput: Record<string, unknown> | string
  /**
   * What the line-item extraction call (catalog_reconcile rules only) returns. An object is
   * JSON.stringify'd; a string is passed as-is (use a non-JSON string for unparseable output).
   * Default when absent: grandTotal = storedAmount, no tax, no delivery, no non-food items.
   */
  extractionOutput?: Record<string, unknown> | string
  /** Charge keys already booked (for dedup and receipt-for-booked-bill cases). */
  bookedChargeKeys?: string[]
  expected: {
    /**
     * The label the STUBBED modelOutput must parse to. This checks the parser and the booking
     * logic against the stub. It is not a measure of model accuracy (that is F8, real Bedrock).
     * 'unknown' is allowed for cases where the model output is unparseable or unsure.
     */
    financialIntent: FinancialIntent
    /** Invoice number after the rule override. undefined = none (fallback charge key). */
    invoiceNumber?: string
    /** decideBooking action, and reason where the outcome carries one. */
    action: BookingOutcome['action']
    reason?: string
    /**
     * Outcome AFTER the rules stage, when it differs from the intent decision (the intent gate said
     * `book`, then applyRules refused or shaped the booking). Read by the end-to-end eval only;
     * the deterministic mirror in evalSet.test.ts keeps comparing `action` above.
     */
    final?: {
      /** e.g. 'book', 'needs_input:math_error'. */
      action: string
      reason?: string
      /** Number of lines in the QBO purchase POST body (book only). */
      lines?: number
    }
  }
}
