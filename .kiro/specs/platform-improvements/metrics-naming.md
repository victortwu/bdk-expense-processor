# Expense Processor Metrics Naming (BDK)

**Status:** Draft for review. **Last updated:** 2026-12-09.
**Serves:** REQ-OBS-6 (metrics and alarms, "naming shared with the Parsely PRD"). Also uses REQ-OBS-2, REQ-OBS-3, REQ-OBS-4, REQ-OBS-5 as inputs, and the platform principle "failed extra writes never fail a booking or a document" (PRD section 4).
**Parent PRD:** `prd.md` in this folder.

This note applies the shared convention to this service. The shared convention is a generic note kept in the upstream document-intelligence service. It owns the general rules: namespace per service, PascalCase metric and dimension names, camelCase log fields, units, the 4-dimension limit, the rollup dimension set, and the Powertools usage notes. This note does not restate those rules. It lists only what is specific to the expense processor. If the two disagree, change the shared note first, then this one.

## 1. Choices for this service

| Item | Value |
|---|---|
| Namespace | `ExpenseProcessor` |
| `Service` dimension | `api` for the API Lambdas, `event-handler` for the `DocumentProcessed` consumer (matches the folder names under `lambdas/`) |
| `Environment` dimension | `beta`, `prod`. Alarms exist for `prod` only. |
| Document text | Never in a metric, dimension or metadata (REQ-OBS-6). |

Two Powertools points the shared convention corrects, both verified on `@aws-lambda-powertools/metrics` 2.33.0:

- `Service` does not come from `POWERTOOLS_SERVICE_NAME`. Powertools always adds a lowercase `service` default dimension. Each `Metrics` instance in this service calls `clearDefaultDimensions()` and then `setDefaultDimensions({ Service, Environment })`, or every record carries an extra `service` dimension and the rollup set is wrong.
- Metrics with different dimension sets need separate flushes (`publishStoredMetrics()` once per group), because all metrics in one flush share the same dimension sets. `BookingDecision` has two detail sets (`Action`+`ReasonCode`, `Vendor`+`Action`), so it is flushed apart from metrics with other dimensions.

## 2. Dimensions

| Dimension | Values | Used on |
|---|---|---|
| `Action` | `auto`, `review`, `skip` | `BookingDecision` |
| `ReasonCode` | The reason codes of the decision trace (REQ-OBS-2). A fixed enum in code, so the set is bounded. | `BookingDecision` |
| `Guard` | The guards that can fire: non-positive amount, multi-invoice, dedup. Fixed enum. | `GuardFired` |
| `LlmCall` | The two LLM calls named in REQ-OBS-4. Fixed enum. | `ParseFailure`, `ModelLatency`, `ModelThrottled` |
| `ModelId` | Few values. | `ModelLatency`, `ModelThrottled` |
| `Vendor` | The rule key (slug) of the vendor, only on the two metrics below, in a separate dimension set. Anything without a rule is `Other`. | `HumanOverride`, `BookingDecision` |

Why `Vendor` is allowed here: REQ-OBS-5 asks for an override rate per vendor, and REQ-OBS-6 asks for the override rate. The vendor set is bounded by the rules table. It is kept off every other metric, and always as its own dimension set beside the `Service`+`Environment` rollup, so it never multiplies with `ReasonCode`.

Not dimensions: `documentId`, `tenantId`, expense id, invoice number, vendor name text, amounts, ledger ids. The PRD does not require any of them. They go in structured log fields and Metrics metadata (shared note, section 5), and per-expense questions are answered with Logs Insights.

## 3. Metric catalogue

| Metric | Unit | Dimension sets (besides the rollup) | Requirement |
|---|---|---|---|
| `BookingDecision` | Count | `Action`+`ReasonCode`; `Vendor`+`Action` | REQ-OBS-6 (auto-book rate, needs_review by reason code), REQ-OBS-2 |
| `DuplicateSkipped` | Count | none | REQ-OBS-6 |
| `GuardFired` | Count | `Guard` | REQ-OBS-2, REQ-OBS-6 |
| `HumanOverride` | Count | `Vendor` | REQ-OBS-5, REQ-OBS-6 (override rate = `HumanOverride / BookingDecision`) |
| `LedgerWriteFailed` | Count | none | REQ-OBS-6 (ledger failure rate) |
| `LedgerWriteAttempted` | Count | none | REQ-OBS-6 (denominator for the failure rate) |
| `ParseFailure` | Count | `LlmCall` | REQ-OBS-4, REQ-OBS-6 |
| `ModelLatency` | Milliseconds | `LlmCall`, `ModelId` | REQ-OBS-4 |
| `ModelThrottled` | Count | `ModelId` | REQ-OBS-6 (Bedrock throttling) |
| `CatalogMatchBelowThreshold` | Count | none | REQ-OBS-4 (match score versus `matchThreshold`) |
| `NoInvoiceNumberOverride` | Count | none | REQ-OBS-3 (the rule changed the model's invoice number) |
| `ObservabilityWriteFailed` | Count | none | PRD section 4 (extra write failed, logged and counted) |

Rates in REQ-OBS-6 are metric math over these counts:

- auto-book rate = `BookingDecision` where `Action=auto` over all `BookingDecision`
- ledger failure rate = `LedgerWriteFailed / LedgerWriteAttempted`
- override rate = `HumanOverride / BookingDecision`, per vendor through the `Vendor` set

## 4. Structured log fields that accompany the metrics

These are logged on the same record and are never dimensions.

| Log field | Source requirement |
|---|---|
| `decidedBy` (action, reason code, guard) | REQ-OBS-2 |
| `ruleVersion`, `documentProfileHash` | REQ-OBS-3, REQ-RULE-2 |
| `modelId`, `promptHash`, `latencyMs`, `parseFailed` | REQ-OBS-4 |
| `catalogMatchScore`, `matchThreshold` | REQ-OBS-4 |
| `documentId`, `tenantId`, `expenseId` | lookup keys (metadata only) |

Score and latency detail stay in logs. The counts and the `ModelLatency` metric are what dashboards and alarms use.

## 5. Alarms (REQ-OBS-6)

All on `prod`, each with a minimum-volume guard:

- ledger failure rate above a threshold
- parse failures above a threshold, per `LlmCall`
- Bedrock throttling above a threshold (`ModelThrottled`)
- `ObservabilityWriteFailed` above zero for a sustained window (a silent loss of traces)

Thresholds are set in the F6 issue from the first weeks of Beta data, not here.

## 6. Rule levers

REQ-RULE-4 (rule effectiveness API) is not served by these metrics. It needs per-rule and per-vendor counts with trends over stored decision records, so it reads the stored records, not CloudWatch. If a rule id were later added as a dimension, that is a PRD change, because rule ids are unbounded.
