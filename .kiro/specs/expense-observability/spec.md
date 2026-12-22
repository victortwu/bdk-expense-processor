# Spec: Expense observability (Epic F, bdk-expense-processor#15)

**Source PRD:** `../platform-improvements/prd.md` section 5.1, REQ-OBS-1 to REQ-OBS-9.
**Metrics naming:** `../platform-improvements/metrics-naming.md` (branch `docs/metrics-naming`).
**Status:** Draft. Decisions D1-D7 are fixed for F1-F5. F6 (section 7a) is implemented on branch `feat/f6-metrics` (not deployed; Beta metrics unverified); alarm thresholds are provisional; F7-F8 are specified in section 8.

## 0. Safety contract (applies to every F issue)

Prod is live and every booking is a real ledger write. All Epic F code is additive:

1. **No behavior change.** Prompts, rules, `decideBooking`, ingestion, the event stack wiring, the
   `DOC#{id}/state` item and every API response field that exists today stay byte-for-byte the same.
   `decideBooking.ts` and the prompt strings are not edited.
2. **Isolation.** Observability data is written by a separate call that is wrapped (`safely`): any
   error (DynamoDB, marshalling, a bug in a builder) is logged once at WARN as `Observability write failed` with
   `errorName` only, and is swallowed. It never throws, never changes control flow, never changes
   what the booking path writes, and is never awaited before a ledger write.
3. **No document text** in metrics or dimensions. The stored record may hold the model's rationale
   (capped) because it lives in the private table, not in a log or a metric.
4. Each F issue ships a negative test: the observability write rejects, and the booking (QBO POST,
   CHARGE# marker, DOC# state, notifications, SQS ack) is identical to a run without Epic F.

## 1. Decisions

| Id | Decision | Why |
|---|---|---|
| D1 | Store observability on a **separate item** `{pk: DOC#{id}, sk: 'decision'}` (builder `decisionKey` in `lambdas/shared/keys.ts`). It has no `status` and no `updatedAt` attribute. | The state item is the booking source of truth; nothing in Epic F writes to it. Scans filter `sk = 'state'`, and the `ByStatus` GSI needs `status`+`updatedAt`, so list, stats and the GSI do not see the new item. State item size does not grow. |
| D2 | The pipeline writes the machine fields with **one `UpdateCommand` (SET) per processed record**, issued once in the per-record `finally`, only when this run's pipeline state write succeeded. | One write per record, after the booking finished (cannot delay or alter it). SET (not Put) keeps human-action fields (F5). Human-hold and idempotency skips write nothing, so the machine decision survives human edits. |
| D3 | The per-record facts are collected in memory (`DecisionTrace`) while the handler runs. In `finally`, `safely` runs `toDecisionRecord(trace)` (undefined when nothing should be written) and `recordDecision(ddb, table, record)`. `safely` is bounded at 2000 ms: on timeout it logs `ObservabilityTimeout` and returns (worst case +2 s per record, batch size 1, Lambda timeout 60 s), and it swallows every error including a failing log call. Each pipeline write sets every machine field its run produced (`decidedBy`, `overrides` and `llm` are replaced as whole maps; a committing run that made no model call, for example vendor-not-found on redelivery, leaves an earlier `llm` in place). A field from an earlier run survives only when a later run stopped before that stage (rare: the vendor stopped resolving between deliveries); `recordedAt` and `decidedBy.stage` identify the latest run. No REMOVE is issued (decided during F3 RED). The record type never contains `pk`/`sk`. | Keeps `index.ts` changes to a few `trace.x = ...` lines; the builder and writer are pure/unit-testable. |
| D4 | `decidedBy` is derived **outside** `decideBooking` by a pure mapper from its `BookingOutcome` (and from the vendor and rules stages). Unknown reason strings map to `other`. | `decideBooking` is not edited; the reason-code set stays a bounded enum for metrics. |
| D5 | Stage-2 raw output (F1) is the parsed `classifyIntent` result **before** the `noInvoiceNumber` override. Raw model text is not stored. | REQ-OBS-1 asks for the result before overrides; raw text can echo document text. |
| D6 | Size caps: `intentRationale` 1000 chars, `referencedInvoiceNumbers` 50 entries of 64 chars, invoice number 64 chars. Capping truncates (no ellipsis) so that both code points and UTF-16 units are within the cap and a surrogate pair is never split; references beyond 50 are dropped. Caps apply to the stored record only, never to what `decideBooking` sees. Absent optional values are omitted, never `undefined` (the DocumentClient has no `removeUndefinedValues`). | Bounded item size (AC "record size growth checked"); a test asserts a worst-case record is < 8 KB. |
| D7 | `getExpense` returns the existing state body plus an optional `decidedBy` (F2) read from the decision item. If that read fails or the item is absent, the field is omitted and the response is otherwise unchanged (still 200). | REQ-OBS-2 requires exposure on the detail endpoint; the extra read must not break the endpoint. |

## 2. The decision record

```ts
// lambdas/shared/expense/decisionRecord.ts (shared by event-handler and api)
interface DecisionRecord {
  pk: string            // DOC#{documentId}
  sk: 'decision'
  documentId: string
  tenantId: string
  recordedAt: string    // ISO; set by every pipeline write
  intent?: IntentSnapshot          // F1
  decidedBy?: DecidedBy            // F2
  overrides?: OverrideTrace        // F3
  llm?: Partial<Record<LlmCall, LlmCallTrace>>   // F4
  ledger?: LedgerTrace             // F5 (machine path ledger result)
  humanActions?: HumanAction[]     // F5 (appended by API handlers)
}
```

## 3. F1 (#16): raw Stage-2 output (REQ-OBS-1)

`intent: { financialIntent, invoiceNumber?, referencedInvoiceNumbers, intentConfidence, intentRationale, source }`
where `source` is `model` (classifyIntent ran) or `missing_extracted_text` (the gate's built-in fallback).
Captured from `classified` in `runIntentGate`, i.e. before `noInvoiceNumber` clears the numbers.
Written for every financial document whose intent gate ran, whatever the outcome. A run with nothing to store (for example vendor not found before F2 adds `decidedBy`) writes no record. A swallowed write is not retried; the next pipeline run for a re-processable record rewrites it.

Acceptance: stored for new expenses; a `noInvoiceNumber` vendor's record still shows the model's
invoice number; worst-case record size asserted; a failing decision write is logged and the
booking, state and SQS outcome are unchanged.

## 4. F2 (#17): decision trace `decidedBy` (REQ-OBS-2)

`decidedBy: { stage, action, reasonCode, guard?, outcome? }`

| `stage` | When |
|---|---|
| `vendor` | No QBO vendor resolved (`vendor_not_found`). |
| `intent` | The intent gate returned anything but `book`, or returned `book` and the rules stage then booked or readied it. |
| `rules` | The intent gate said `book` and `applyRules` returned `needs_input`, or the gate did not run (non-financial document; defensive path). |

`action` (metrics `Action` dimension): `auto` (booking attempted automatically), `review` (a human must act),
`skip` (no booking needed), `hold` (`ready`, `autoSubmit: false`).
`outcome` is the raw `BookingOutcome.action` when the intent gate ran.

`reasonCode` (fixed enum, metrics `ReasonCode` dimension):
`bill`, `duplicate_charge`, `low_intent_confidence`, `reminder`, `statement`, `unknown_intent`,
`receipt_for_booked_charge`, `receipt_without_recorded_bill`, `multiple_invoice_references`,
`non_positive_amount`, `possible_duplicate_fallback_key`, `vendor_not_found`,
`rules_math_error`, `rules_pick_expense_account`, `rules_unmatched_items`, `rules_new_vendor`,
`auto_submit_off`, `rules_ready` (gate did not run, rules readied it), `other`.

`guard` (fixed enum, metrics `Guard` dimension): `confidence_floor` (low_intent_confidence),
`multi_invoice` (multiple_invoice_references), `non_positive_amount`, `dedup`
(duplicate_charge, possible_duplicate_fallback_key).

Edge rules (decided 2026-12-20 during F2 RED):
- `applyRules` `needs_input` without a `needsInputType` maps to `rules_pick_expense_account` (the same default the handler uses for the notification). Any other unexpected type maps to `other`.
- `ready` without a `qboPayload` (nothing booked) maps to `{ action: 'hold', reasonCode: 'other' }`.
- `outcome` is one of `book`, `skip_duplicate`, `informational`, `needs_review`, and is absent when the gate did not run.
- `getExpense` returns `decidedBy` only when the stored value is an object; anything else is omitted.
- OpenAPI: `Expense` is shared by list and detail, so the detail response is `allOf [Expense, { decidedBy }]`.
- `stage` for an auto or held booking is `intent` when the gate ran and `rules` when it did not (non-financial). `auto` means a booking was attempted; the ledger result is F5's `ledger` field.
- `decidedBy` is the machine decision at processing time; human actions never rewrite it (F5 records them separately).

Exposed as `decidedBy` on `GET /expenses/{documentId}` (D7) and in `docs/openapi.yaml`
(new `DecidedBy` schema, optional property on the detail response only; list responses unchanged).

## 5. F3 (#18): overrides (REQ-OBS-3)

`overrides: { noInvoiceNumberApplied, invoiceNumberChanged, documentProfileHash? }`
- `noInvoiceNumberApplied`: the vendor rule has `noInvoiceNumber: true` and the gate ran.
- `invoiceNumberChanged`: the override removed a model invoice number or referenced numbers.
- `documentProfileHash`: first 16 hex chars of SHA-256 of the `documentProfile` string passed to
  `classifyIntent`; absent when no profile.
- A whitespace-only profile counts as a profile (classifyIntent tests truthiness). `invoiceNumberChanged` is true when the override cleared a model invoice number OR at least one referenced number. With `noInvoiceNumber` and missing extracted text, `overrides` is `{ noInvoiceNumberApplied: true, invoiceNumberChanged: false }` with no hash.
- `ruleVersion`: deferred to E4 (REQ-RULE-2). Rules have no versions today (`sk: 'v0'`); not stored.

## 6. F4 (#19): processing context (REQ-OBS-4), implemented (green)

`llm.intent` and `llm.line_items`: `{ modelId, promptHash, latencyMs, parseFailed, errorName? }`.
`promptHash` = first 16 hex chars of SHA-256 of the effective system prompt. Measured by a thin
`timedModelCall` wrapper around the existing `bedrockClient.send` calls; recording is wrapped and
rethrows the original error unchanged. `errorName` (capped at 64 chars) is carried on the trace sink and feeds the F6 throttling metric. A failing Bedrock call stops the run before the state is committed, so nothing is stored for it; `errorName` is stored only if a run commits after a failed call (practically never). Prompt text is not edited. `parseFailed` is true exactly when
the parser took its fallback path (tagged by `asParseFallback`, read by `isParseFallback`).

**Gap (needs Victor):** REQ-OBS-4 asks for "the catalog match score versus `matchThreshold`", but no
code computes a match score; `matchThreshold` is defined in `ConfigDefaults` and never read. F4
records `matchThreshold` only if a score exists; proposal: drop this clause from REQ-OBS-4 or
redefine it (for example the vendor resolution path). PRD change first.

## 7. F5 (#20) and F6 (#21), outline

- F5 (#20), implemented (green): the machine path stores `ledger: { result, at }` (result = the
  `bookExpense` outcome kind returned by `bookReady`, `at` = the time `bookExpense` returned, before
  alerts are emitted; replaced as a whole, absent when no booking was attempted). `ledger` is the
  result of the LAST booking attempt: a later committing run that attempts no booking leaves it in
  place, while `decidedBy` is the latest run's decision. It also stores `vendorKey` (the rule slug
  when a vendor rule was found, else `Other`). Both go in the same single flat SET as the other
  machine fields (D2).
  Human contract: each API action that took effect appends ONE `{ action, at, ledgerResult? }` to
  `humanActions` on the decision item with one `UpdateCommand` (`list_append(if_not_exists(...))`,
  `documentId` via `if_not_exists`, cap 50 via `ConditionExpression`; a write past the cap is dropped
  silently), `safely`-wrapped and awaited after the outcome is known (`recordHumanAction`). The bulk
  handlers (`submit`, `retry`, `skip`) collect entries during the loop and write them concurrently
  after it (`recordHumanActions`), so the added time is about one `safely` timeout whatever the batch
  size. A human-created decision item holds only `documentId` and `humanActions` (no `tenantId`: the
  API is single-tenant today; add `tenantId` from the verified token if tenant-scoped scans are
  needed). Actions:
  `correct_and_submit`, `set_account`, `submit`, `retry` (bulk, per document), `skip` (per document
  skipped), `approve_vendor` (transition succeeded). `ledgerResult` is the booking outcome kind
  (`submitted`, `failed`, `duplicate`, `conflict`); a `refused` outcome, a 4xx pre-check or a throwing
  booking records nothing. No request free text is stored; `GET /expenses/{id}` is unchanged.
  Override (`isHumanOverride` in `lambdas/shared/expense/overrides.ts`): a known human action after the
  machine decision (`recordedAt`) on a machine `auto` decision; a human booking action (any
  `ledgerResult`) after the machine decision (`recordedAt`) on a machine `skip` (a human skip agrees
  with a machine skip); or a human booking action with `ledgerResult: submitted` after the machine
  decision (`recordedAt`) on a machine `review` or `hold`. Actions at or before `recordedAt`, or
  without a parseable `at`, do not count; when `recordedAt` is missing or unparseable every action
  counts. Per-vendor override rate: Scan items with `sk = 'decision'` and pass them to
  `overrideRateByVendor` (`{ decided, overridden, rate }` per `vendorKey`). F6 emits the
  `HumanOverride{Vendor}` metric.
- F6: see section 7a.

## 7a. F6 (#21): metrics and alarms (REQ-OBS-6)

**Status:** implemented and green on `feat/f6-metrics`; not pushed or deployed. Documented in `docs/index.md` (Metrics and alarms).

Names, dimensions and the catalogue are in `metrics-naming.md` (branch `docs/metrics-naming`). F6
adds the decisions below, verified against the installed `@aws-lambda-powertools/metrics` **2.35.0**
(pinned exactly, same minor as the installed logger and commons; the naming note says 2.33.0).

| Id | Decision | Why |
|---|---|---|
| D8 | One module `lambdas/shared/metrics/` (pure point builders + one emitter). Metrics are emitted from the places the data already exists: the event-handler `finally` (decision metrics, from the same `DecisionRecord` that `toDecisionRecord` builds, so they are emitted even when the DynamoDB write fails), the LLM trace sink (`ModelLatency`, `ParseFailure`, `ModelThrottled`, also for runs that never commit), and `recordHumanAction` (`HumanOverride`). | No new data path; one definition of every value. |
| D9 | The emitter groups points by dimension set and flushes each group with its own `Metrics` instance: `clearDefaultDimensions()`, then `setDefaultDimensions({ Service, Environment })`, then `addDimensions(extra)`, `addMetric`, `publishStoredMetrics()`. `singleMetric()` is NOT used: verified on 2.35.0 that it re-adds the lowercase `service` dimension (the instance default is not cleared for it). Verified too: one flush yields exactly one dimension set (defaults + added), `addDimensions` are cleared after a flush, empty dimension values are dropped with a console warning, publishing nothing only warns. | Rollup and detail sets must be separate EMF records. |
| D10 | `Service` is `event-handler` or `api`. `Environment` is the lower-cased stage prefix of `AWS_LAMBDA_FUNCTION_NAME` (`Beta-BDK-ExpenseProcessor-Api` gives `beta`), else `unknown`. No CDK or environment-variable change. | The event and API stacks stay untouched. |
| D11 | `BookingDecision` is emitted in four sets: rollup (`Service`, `Environment`), `Action`, `Action`+`ReasonCode`, `Vendor`+`Action`. The extra `Action`-only set (not in the naming note) is what makes the auto-book rate and an anomaly alarm on `Action=review` possible, because CloudWatch alarms cannot use `SEARCH`. `Action` values are the `decidedBy.action` values: `auto`, `review`, `skip`, `hold` (the naming note lists only the first three). `Vendor` is `vendorKey` (a rule slug or `Other`). | Alarmable rates. Decision metrics are emitted by the run that completes: a run that throws emits none (its redelivery counts), and a failed record write keeps them. Known limitation: a run that throws after the state reached a terminal status writes its decision record but emits no decision metrics, and its redelivery hits the idempotency skip, so that decision is undercounted (rare). |
| D12 | The ledger failure rate denominator `LedgerWriteAttempted` counts `ledger.result` in `submitted`, `failed`, `conflict` (QBO was called); `LedgerWriteFailed` counts `failed`. `DuplicateSkipped` counts `decidedBy.reasonCode = duplicate_charge`. `GuardFired{Guard}` counts `decidedBy.guard`. `NoInvoiceNumberOverride` counts `overrides.invoiceNumberChanged`. `CatalogMatchBelowThreshold` is NOT emitted: no code computes a match score (section 6 gap). | Defined from stored facts only. |
| D13 | `HumanOverride{Vendor}` is emitted once per false-to-true flip of `isHumanOverride` (a reprocess can reset it, so a later action counts again), by the human write that causes it (`UpdateItem` with `ReturnValues: ALL_NEW`; compare the record with and without its last action). A missing return value emits nothing. | No extra read; no double counting. |
| D14 | `ObservabilityWriteFailed` is emitted by `safely` when an observability write fails or times out (`safelyRead` failures are not counted). A decision-record build failure is also counted as `ObservabilityWriteFailed`. | PRD section 4: failed extra writes are logged and counted. |

Emission is isolated like every other extra write: the emitter never throws, never awaits anything
that can hang (EMF is one stdout line), and a failure is logged once at WARN with `errorName` only
(and does not itself emit a metric). No document text, invoice number, amount, vendor display name,
tenant or document id is ever a metric name, dimension or value.

Alarms (Prod only) live in a new stack `ExpenseObservabilityStack`
(`lib/stacks/expense-observability-stack.ts`, instantiated by `createStacks` only for stages with
`alarms: true`), so the event and API stacks do not change. Thresholds below are PROVISIONAL (set
from Beta data later, flagged for Victor); each has a minimum-volume guard; no alarm action (no
notification target exists yet, to be chosen by Victor):

- ledger failure rate: `IF(LedgerWriteAttempted >= 5, 100 * FILL(LedgerWriteFailed, 0) / LedgerWriteAttempted, 0) >= 20`, 3 of 3 periods of 5 min (needs about 15 attempts in 15 min to open)
- ledger failure count: `LedgerWriteFailed` Sum >= 3 in 60 min, 1 of 1 (low volume)
- `ParseFailure` per `LlmCall` (intent, line_items): Sum >= 3 in 15 min
- `ModelThrottled`: Sum >= 5 in 5 min
- `ObservabilityWriteFailed`: Sum >= 1 in each of 3 consecutive 15 min periods
- needs_review jump: anomaly detection on `BookingDecision{Action=review}` (band 3, low volume; INSUFFICIENT_DATA for about two weeks while the detector trains; the alarm DependsOn the detector), flagged as provisional; 8 alarms in all

Not covered (gap): a per-reason-code jump alarm (19 alarms, or a SEARCH dashboard widget instead),
and "Metrics in CloudWatch in Beta" which needs a Beta deploy (not done here).

## 8. F7 (#22) and F8 (#23), outline

- F7: the harness the PRD calls `test/integration` lives outside every repo in
  `DataManagement/expense-eval` (local only, real documents, not version controlled). F7 documents
  its coverage and adds **synthetic** labeled fixtures (no real content) for the hard cases to the
  public repo; real-document fixtures stay in the private harness.
- F8: a jest eval on the real path: Parsely `vendorName` -> `ruleKey` -> rule item (in-memory table)
  -> `classifyIntent` (real parser; Bedrock stubbed by fixture output, or real Beta Bedrock when
  `EVAL_REAL_BEDROCK=1` with a private fixture dir) -> `decideBooking` -> handler outcome, QBO
  `fetch` stubbed (any real QBO URL fails the test). Reports per-vendor outcomes.

## 9. F9 (#24)

Blocked on calendar time: needs a few weeks of Prod data after F1-F6 deploy. Not started.
