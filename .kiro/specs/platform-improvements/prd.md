# BDK Data Platform PRD: Measurement, Search, Rule Levers, MCP and UI

**Status:** Draft for review. **Owner:** Victor. **Last updated:** 2026-12-09.
**Role:** Master document. Epics and GitHub issues are derived from this PRD. Change the PRD first, then the epics and issues, then specs.

```
PRD (this file)  ->  Epics  ->  Issues  ->  Spec per issue (.kiro/specs)  ->  Red tests -> Green -> PR
Parsely PRD (generic, upstream): data-management-cdk/.kiro/specs/parsely-quality-search-mcp/prd.md
```

The Parsely PRD is a child document for the generic upstream service and contains no BDK content. This PRD owns everything BDK-specific and the program-level decisions.

## 1. Problem

1. **No visibility.** We cannot see why a document was booked, skipped or sent to review, or how often humans correct the result. Prod is automated and writes to the real ledger, so unexplained decisions are costly.
2. **Rules are weak levers.** A rule has one deterministic override (`noInvoiceNumber`) and one advisory text field (`documentProfile`). Policy such as the confidence floor, "reminders never book" and the booking mode is hard-coded in `decideBooking`.
3. **Hard to find things.** Documents and expenses cannot be filtered in combination, date handling is awkward (post-limit filter, calendar-only picker), and there is no text search.
4. **Agents cannot operate the services.** No MCP servers exist. A June 2026 draft spec exists for Parsely only.
5. **The UI does not show effectiveness** of Classifications or Rules.

## 2. Goals

- G1. Measure before changing: observability and evals first, in both services (Parsely and the expense processor).
- G2. Make rules deterministic, versioned, testable levers, with the LLM extracting facts and never deciding to book.
- G3. Make documents and expenses easy to find (filters, presets, text search).
- G4. Expose each service as an MCP server (thin wrapper), with chat UIs as separate projects.
- G5. Show users how well classifications and rules work.

## 3. Non-goals

- Changing prompts, models or classification behavior before the review checkpoints say it is justified (REQ-OBS-9, PRS-OBS-7).
- Letting the LLM auto-book beyond today's behavior. A narrow opt-in band is a possible later option, off by default.
- Exposing raw ledger write tools to any chat UI.
- Moving Parsely or QBO docs toward BDK specifics (separation rule in steering).

## 4. Principles

1. **Fail-safe direction:** under-book, never double-book. Existing guards (non-positive amount, multi-invoice, dedup) are a floor that rules can only make stricter.
2. **Additive first:** new attributes, metrics and endpoints. No change to the `DocumentProcessed` event or default behavior.
3. **Failed extra writes never fail a booking or a document.**
4. **Test first, red to green** (steering "TDD Red-to-Green"). QE and tests run on Beta or stubs, never Prod and never the real ledger. Real documents never go into public fixtures.
5. **Tenant isolation:** tenant from the verified token only. MCP servers forward the caller's token and never hold data-access credentials.
6. **Docs travel with code:** OpenAPI and Pages docs update in the same PR as any API change.
7. **Separation:** Parsely and QBO stay generic and are tracked in their own PRD and issues.

## 5. Requirements

### 5.1 Expense observability and evals (Epic F)

| ID | Requirement | Issue |
|---|---|---|
| REQ-OBS-1 | Store the raw intent-stage output on each expense before any override or guard changes it. | F1 |
| REQ-OBS-2 | Store a decision trace (`decidedBy`): action, reason code, guard that fired. Exposed on the expense detail endpoint and in the OpenAPI spec. | F2 |
| REQ-OBS-3 | Record when `noInvoiceNumber` changed the model's invoice number, the `documentProfile` hash used, and the rule version once versioning exists. | F3 |
| REQ-OBS-4 | Record model id, prompt hash, latency, parse failures for both LLM calls, and the catalog match score versus `matchThreshold`. | F4 |
| REQ-OBS-5 | Preserve the machine decision next to later human actions (correct and submit, skip, retry, ledger result) so an override rate per vendor is computable. | F5 |
| REQ-OBS-6 | Metrics and alarms: auto-book rate, needs_review by reason code, duplicate skips, override rate, ledger failure rate, parse failures, Bedrock throttling. Naming shared with the Parsely PRD. No document text in metrics. | F6 |
| REQ-OBS-7 | An intent and invoice-number eval set including the known hard cases (repeating footer code, autopay reminders, multi-line receipts, email body plus attachment duplicate). First check the coverage of the existing `test/integration` harness. | F7 |
| REQ-OBS-8 | An end-to-end eval script on the real path (vendorName, rule lookup, intent, decision) with the ledger stubbed. | F8 |
| REQ-OBS-9 | A review report after a few weeks of data; it confirms or changes the scope of the rule-lever requirements. | F9 |

### 5.2 Rule levers (Epic E, HELD until REQ-OBS-9)

Rules become data records (conditions and actions) evaluated in code. The LLM extracts facts. A fixed guard floor stays.

| ID | Requirement | Issue |
|---|---|---|
| REQ-RULE-1 | Typed condition/action rule model: conditions on vendor, intent, amount, text, confidence, document type; actions for booking mode (auto, review, never), intent override, invoice number source, amount policy, required review with a reason. First match or priority decides. Defaults reproduce today's behavior. Bad edits fail closed. Replaces `noInvoiceNumber` with a migration. `PUT /rules` keeps all fields. | E3 |
| REQ-RULE-2 | Versioning and rollback for rules. Every decision trace references a rule version. | E4 |
| REQ-RULE-3 | `POST /rules/{vendor}/simulate` replays a vendor's recent documents against a draft rule using stored intent results (no model calls, no ledger calls) and returns count changes and affected documents. | E5 |
| REQ-RULE-4 | Rule effectiveness metrics API: documents decided, auto-book, review, override and failure rates per rule and vendor, with trends. | E6 |
| REQ-RULE-5 | Rule suggestions from repeated corrections, shown with a simulation result. A person approves. Never auto-applied. | E7 |
| REQ-RULE-6 | Rule editor in the UI: condition builder, simulate with a before and after diff, version history, rollback. | E8 |
| REQ-RULE-7 | Rule effectiveness view and a "Decided by" line and filter on every expense. | E9 |

### 5.3 Searchability (Epic B, expense side)

Document-side requirements are PRS-SRCH-1 to 9 in the Parsely PRD.

| ID | Requirement | Issue |
|---|---|---|
| REQ-SRCH-1 | Expense list: combined filters, correct date handling, presets, indexes for listed access patterns, cheaper stats. OpenAPI updated. | B10 |
| REQ-SRCH-2 | Expense text search reusing the engine chosen in PRS-SRCH-6, with a tenant isolation test. | B11 |
| REQ-SRCH-3 | Decision record: shared search service versus per-service search (shared library with per-service indexes is the middle option). | B12 |

### 5.4 MCP servers (Epic D)

Parsely side: PRS-MCP-1 to 4. This PRD supersedes the June 2026 draft spec (`DataManagement/.kiro/specs/mcp-server.md`): tools come from OpenAPI operationIds with a drift test, the server calls the API with the caller's token and has no direct data access.

| ID | Requirement | Issue |
|---|---|---|
| REQ-MCP-1 | Expense MCP server, read-only tools first, drift test, token forwarded. | D2 |
| REQ-MCP-2 | Expense write tools (submit, retry, skip, rule edits, deletes) with a documented confirmation contract. Every write passes through the existing booking guards. No raw ledger writes. | D3 |
| REQ-MCP-3 | Tenant isolation tests for every tool. | D5 |
| REQ-MCP-4 | A QBO MCP server stays internal to the expense service. Not exposed to chat UIs. Low priority, built only on a concrete need. | D4 |
| REQ-MCP-5 | (Future, separate project) a BDK chat UI custom to BDK. A Parsely chat UI is a separate project in the Parsely PRD. Neither starts before its server and tenant tests. | D6 |

### 5.5 UI (Epic C)

| ID | Requirement | Issue |
|---|---|---|
| REQ-UI-1 | Rebuild the date range control: presets, typed input, open-ended ranges, clear, apply on change. Client-side presets until the API presets exist. | C1 |
| REQ-UI-2 | Documents filter bar with combined filters (status, type, vendor, confidence, date, amount), shareable URLs, existing table truncation rules respected. | C2 |
| REQ-UI-3 | Classifications page shows effectiveness (match rate, correction rate, unclassified, low confidence, unmatched vendor) from the Parsely metrics. After the first Parsely checkpoint. | C3 |
| REQ-RULE-6, REQ-RULE-7 | See 5.2. Tracked in the frontend repo as E8 and E9. | E8, E9 |

**Decision (2026-12-09): authentication for MCP callers.** Both token types are supported. Every MCP server forwards the bearer token it receives and never substitutes its own credentials, so each API's authorizer and tenant mapping remain the only gate.

- **Machine tokens** (client credentials, one tenant per client via the client-to-tenant map): unattended agents and developer tools. First increment is read-only scope, one client per agent, secrets in Secrets Manager and never in shared client config. A machine client gets write scope only for a named, reviewed use. No machine client gets write scope on the expense MCP server in Prod without a deliberate decision.
- **Per-user tokens:** chat UIs for signed-in people. The UI passes its own token through. Write tools start with per-user tokens only. Routes that forward the caller's identity (for example from-document) need a user token, because machine tokens carry no tenant.
- Write tools are hidden from tokens that lack the write scope. Each tool call logs the token subject or client id. Machine clients are not shared between people.
- Write tools on the expense side still pass through the booking guards whatever the token type, and the ledger service stays internal.
- The authorization-code flow with PKCE for desktop clients that need a user identity is deferred until a concrete need exists, and would be its own issue.

## 6. Phasing and dependencies

| Wave | Work | Notes |
|---|---|---|
| 1 | Epic A (Parsely) and Epic F (expense), in parallel | Priority. Agree the shared metrics naming note first. |
| 1 | Epic B document layer 1 and the search engine spike, Epic C (REQ-UI-1, REQ-UI-2) | Parallel |
| Anytime | Epic D | Additive wrapper. PRS-MCP-1 is better after PRS-SRCH-1. |
| After checkpoints | REQ-UI-3, then Epic E | Data from PRS-OBS-7 and REQ-OBS-9 decides scope |
| 2 | Search pipeline, document and expense search | After the engine decision |

Same-repo collisions: Epics A and B both change `data-management-cdk`, so use separate worktrees and small PRs.

## 7. Success measures

- A baseline exists for classification accuracy (per field, vendor, type) and for booking decisions (auto-book, review and override rates per vendor).
- Every booking decision carries a trace that names its reason and rule version.
- A narrow date range returns full pages. Combined filters work on documents and expenses.
- A draft rule can be simulated before saving, with no model or ledger calls.
- The MCP tool list matches the OpenAPI operations (drift tests green).
- No change to `DocumentProcessed` consumers. No new double bookings.

## 8. Risks

| Risk | Mitigation |
|---|---|
| A change to the live automated pipeline books wrongly | Fail-safe direction, Beta first, TDD red to green, two adversarial reviews, real-path eval, `cdk diff` |
| Rule engine complexity | Pure evaluator, simulate, versioning, guard floor, held until data justifies it |
| Prompt injection through documents into an agent | Document text returned as data, writes need client-side confirmation, no raw ledger tools |
| Cross-tenant leak via search or MCP | Token forwarding only, per-tool isolation tests |
| Public repos expose real documents in fixtures | Fixtures kept private |
| Cost of an external search engine | Spike includes a cost floor and a "no extra engine" option |

## 9. Decision log

| Date | Decision |
|---|---|
| 2026-12-09 | Observability and evals first; classification and prompt changes wait for data. |
| 2026-12-09 | Rule levers (Epic E) held until the review checkpoints. |
| 2026-12-09 | MCP is its own epic, additive, one server per service. Chat UIs are separate projects. |
| 2026-12-09 | Rules are deterministic, with the LLM as extractor and advisory only. |
| 2026-12-09 | PRD is the master document; epics and issues derive from it. |
| 2026-12-09 | MCP auth: support machine tokens (read-only first, one client per agent) and per-user tokens (chat UIs, write tools first). Servers forward tokens and never hold data-access credentials. See section 5.4. |

## 10. Open questions

1. Real accuracy and truncation rates (answered by REQ-OBS and PRS-OBS).
2. Search engine choice and whether expenses share it (PRS-SRCH-6, REQ-SRCH-3).
3. Resolved 2026-12-09: both token types are supported (decision in section 5.4). Open only: whether a desktop client ever needs the authorization-code flow.
4. Whether an opt-in narrow LLM auto-book band is ever wanted (decide after REQ-OBS-9).

## 11. Traceability (epic issues)

| Epic | Issue |
|---|---|
| A, Parsely observability | data-management-cdk#22 |
| B, Parsely searchability | data-management-cdk#31 |
| B, expense side | bdk-expense-processor#25 |
| C, UI | bdk-data-management-frontend#35 |
| D, Parsely MCP | data-management-cdk#41 |
| D, expense MCP | bdk-expense-processor#35 |
| E, rule levers (held) | bdk-expense-processor#29 |
| F, expense observability | bdk-expense-processor#15 |
