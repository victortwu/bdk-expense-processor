# BDK Expense Processor

Expense automation for Berliner Doner Kebab (BDK). It turns financial documents processed by Parsely (invoices, receipts, bills) into QuickBooks Online (QBO) purchases, and parks anything uncertain for a person to review. A JWT-protected HTTP API lets people review, correct, book, skip and retry expenses and manage the per-vendor booking rules.

This is one customer deployment built on generic components:

- [Parsely](https://victortwu.github.io/data-management-cdk/): the multi-tenant document pipeline that emits `DocumentProcessed` events and holds the documents.
- [Parsely QBO Service](https://victortwu.github.io/data-management-qbo-service/): the QuickBooks Online adapter this service books through.

Docs in this site:

- [API reference (Redoc)](api.html) and the raw [OpenAPI 3.1 file](openapi.yaml)
- [Auto-process switch runbook](auto-process-switch.md): arm and disarm automatic booking.
- [`POST /expenses/from-document/{documentId}` contract](e2-from-document-contract.md)
- [Intent and invoice-number eval coverage](eval-coverage.md): what the intent eval covers and where fixtures belong.
- Source: [victortwu/bdk-expense-processor](https://github.com/victortwu/bdk-expense-processor)

## What it does

```
Parsely DocumentProcessed event (EventBridge)
  -> SQS queue (+ DLQ)
  -> EventHandler Lambda
       1. resolve the vendor (alias match, then LLM classification)
       2. intent gate: an LLM labels the document bill, reminder, receipt, statement or unknown
       3. deterministic decision: book, skip, or send to review
       4. vendor rule: choose the QBO account and line items
       5. book through the QBO Service, attach the PDF, record the result
  -> expense row (DynamoDB) visible and editable through the Expense API
```

Accrual policy: the bill is the booking event. Reminders and statements never book. A receipt books nothing unless it references a charge that is already booked, and a receipt for an unrecorded bill goes to review. The intent LLM is advisory. The booking decision is a pure function with no AWS or LLM calls, so it can be unit tested.

## Decision record

For each document whose booking state it writes, the event handler also writes a `DOC#{documentId}/decision` item next to the expense row: the intent model's answer before any rule override, `overrides` (whether the vendor's `noInvoiceNumber` rule ran and changed the invoice numbers, plus a short hash of the document profile, never its text), and `decidedBy` (stage, action, reason code and the guard that fired) and `llm` (per Bedrock call, `intent` and `line_items`: model id, a short hash of the prompt that was sent, latency, whether the answer fell back as unparseable, and the error name if the call failed and the run still committed (practically never, because a failed call stops the run before the state is saved); never prompt, document or model text). The machine write also stores `vendorKey` (the vendor rule slug, or `Other`) and `ledger` (the result and time of the last booking attempt, only when one was made; a later run that attempts no booking leaves it in place, while `decidedBy` is the latest run's decision). When a person acts through the API (correct and submit, set account, submit, retry, skip, approve vendor), a `humanActions` entry (action, time, and the booking outcome for bookings; never request text) is appended to the same item, best effort, at most 50. Bulk submit, retry and skip write their entries after the loop, concurrently. A decision item created by a person holds only `documentId` and `humanActions`. A human skip after a machine skip is not counted as an override, and only human actions after the machine decision (`recordedAt`) count. `GET /expenses/{documentId}` returns `decidedBy` (only its documented fields); list and stats responses do not. The write happens after the booking attempt, the handler waits for it at most 2 seconds, and it is best effort: if it fails, the booking and the expense row are unchanged.

## Safety model

- **Bias to not booking.** Low confidence, unknown intent, and any ambiguity produce `needs_input` (review) instead of a purchase.
- **Dedup markers.** Each charge (vendor plus normalized invoice number) has a `CHARGE#` marker in DynamoDB. A reservation is written atomically before the QBO call, so two concurrent bookings of the same charge cannot both post. A reservation older than two minutes is treated as orphaned from a crashed Lambda and can be taken over. The final marker carries the QBO purchase id.
- **Human hold.** An expense a person has taken over has `bookingOwner: human` and automation leaves it alone. Overrides for skipped or already-booked charges exist only on the explicit `correct-and-submit` action.
- **Guards.** A document that references several distinct invoice numbers is treated as a payment or statement and goes to review. Non-positive amounts and negative printed totals never book. Per-vendor flags handle vendors whose documents carry no usable invoice number.
- **Throttling.** Production limits event handler concurrency and receive count so bulk backfills do not exhaust Bedrock or QBO rate limits. Messages that fail repeatedly go to the DLQ.
- **Arming switch.** `autoProcess` per stage enables or disables the queue consumer. Disarmed, events buffer in the queue for up to 14 days. See the [runbook](auto-process-switch.md).

## Stacks

| Stack | Contents |
|-------|----------|
| `{Stage}-BDK-ExpenseProcessorEventStack` | DynamoDB table, KMS key, SQS queue and DLQ, EventBridge rule, event handler Lambda. Publishes table name and key ARN to SSM. |
| `{Stage}-BDK-ExpenseProcessorApiStack` | HTTP API, JWT authorizer, API Lambda. Reads the Event stack's SSM parameters. |

Deploy the Event stack first, then the Api stack.

## Authentication

Every Expense API route sits behind the Cognito JWT authorizer shared with Parsely. Send the Cognito ID token for user calls. Only `POST /expenses/from-document/{documentId}` reads the token's tenant claim and forwards the caller's token to Parsely.

## Runbooks

- Arm, disarm, or re-enable the queue consumer: [auto-process-switch.md](auto-process-switch.md).
- Review a held expense: list with `GET /expenses?status=needs_input`, fix it with `correct-and-submit`, or `skip` it. See the [API reference](api.html).
- Retry a failed booking: `POST /expenses/retry`.

## Develop

```bash
npm ci
npm test
```

`test/openapi.test.ts` fails when `docs/openapi.yaml` and the stack's routes differ.
