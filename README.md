# BDK Expense Processor

Turns Parsely financial documents into QuickBooks Online (QBO) purchases. An EventBridge `DocumentProcessed` event is queued,
classified, matched to a vendor rule and booked (or parked as `needs_input`). A JWT-protected HTTP API lets people review, correct,
book, skip and retry expenses and manage the vendor rules.

## Stacks

- `{Stage}-BDK-ExpenseProcessorEventStack` (`lib/stacks/expense-event-stack.ts`): DynamoDB table, KMS key, SQS queue + DLQ, EventBridge rule, event handler Lambda. Publishes its table name and key ARN to SSM.
- `{Stage}-BDK-ExpenseProcessorApiStack` (`lib/stacks/expense-api-stack.ts`): HTTP API + JWT authorizer + API Lambda. Reads the Event stack's SSM parameters.
- `Prod-BDK-ExpenseProcessorObservabilityStack` (`lib/stacks/expense-observability-stack.ts`): Prod-only CloudWatch alarms (provisional thresholds, no actions). See `docs/index.md`.

Deploy order: **Event stack, then Api stack** (the Api stack fails to deploy without the Event stack's SSM parameters).

## Docs

- Site: https://victortwu.github.io/bdk-expense-processor/ (API reference: https://victortwu.github.io/bdk-expense-processor/api.html)
- API: [docs/openapi.yaml](docs/openapi.yaml) (OpenAPI 3.1). `test/openapi.test.ts` keeps it in step with the stack's routes.
- Booking on/off switch per stage: [docs/auto-process-switch.md](docs/auto-process-switch.md).
- `POST /expenses/from-document/{documentId}`: [docs/e2-from-document-contract.md](docs/e2-from-document-contract.md).

## Develop

```sh
npm ci
npm test
```
