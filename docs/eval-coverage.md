# Intent and invoice-number eval coverage

This page records what the existing intent evaluation covers, what it does not, and where each kind of fixture
belongs. It covers REQ-OBS-7 (issue #22). The stubbed end-to-end eval on the real handler path is F8 (#23).

## The existing private harness

The PRD calls it `test/integration`. It is not in this repository. It is a standalone package, `expense-eval`, in
`DataManagement/expense-eval` on the developer's machine. It is not under version control (no `.git` anywhere above
it), has no README, and is not deployed. It imports the production intent modules (`classifyIntent`, `decideBooking`)
from a sibling checkout by relative path.

**Fixtures.** 22 real vendor documents, each stored as a PDF plus a saved Textract text snapshot (44 files). They come
from real vendor emails, with signed deep-link tokens stripped.

| Vendor             | Bill | Reminder | Receipt | Statement | Non-financial (expected `unknown`) | Total |
| ------------------ | ---: | -------: | ------: | --------: | ---------------------------------: | ----: |
| West Coast Pita    |    5 |        0 |       4 |         1 |                                  0 |    10 |
| Seattle City Light |    1 |        1 |       1 |         0 |                                  0 |     3 |
| Liberty Mutual     |    0 |        5 |       0 |         0 |                                  4 |     9 |
| **All**            |    6 |        6 |       5 |         1 |                                  4 |    22 |

**Tier 1, OCR fidelity (offline, 9 checks).** Reads the saved snapshots and checks that the signals the classifier
needs survived OCR (vendor name, invoice number, amount, "past due", paid or approved wording, statement wording,
amount due and due date). It needs no AWS access.

**Tier 2, intent (4 checks, real Bedrock).** Sends each snapshot to the real `classifyIntent` with the vendor's
`documentProfile`, then runs the real `decideBooking` with an empty dedup lookup. It asserts:

- the over-booking gate: no document labeled reminder, receipt, statement or unknown may produce `book` (count must be 0);
- per document, `book` happens exactly when the label says it should;
- an accuracy figure and confusion matrix, printed but not asserted;
- that at least one bill exists (the "invoice number is extracted" check is a placeholder and asserts nothing about the number).

It needs AWS credentials with `bedrock:InvokeModel` and costs a few cents per run. Run it from the package with
`npm run test:intent` (Tier 1: `npm run test:ocr`).

### Risk

The harness and its fixtures exist on one machine only. A lost disk, a cleaned checkout or a changed relative path
silently removes the only intent regression guard. CI cannot run it. The fixtures hold real vendor documents, so
they cannot be moved into this public repository as they are. The over-booking gate also depends on a live model, so
a run is not repeatable.

## Gaps against the hard cases

| Hard case                                                                                      | Covered by the private harness?                       | Notes                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repeating footer code mistaken for an invoice number (CenturyLink, rule has `noInvoiceNumber`) | No                                                    | No CenturyLink documents. The harness never loads a vendor rule, so the `noInvoiceNumber` override is never exercised.                                                                                            |
| Autopay reminders (Liberty Mutual)                                                             | Yes, as reminders                                     | Five reminders. They are only checked for "does not book", and always at an empty dedup lookup.                                                                                                                   |
| Autopay scheduled and processed (Seattle City Light)                                           | Yes                                                   | One reminder, one receipt.                                                                                                                                                                                        |
| Multi-line receipts (Restaurant Depot), positive Total                                         | No                                                    | No Restaurant Depot documents.                                                                                                                                                                                    |
| Credit or return with a negative printed Total                                                 | No                                                    | `hasNegativeTotal` is only covered by unit tests.                                                                                                                                                                 |
| Email body plus attachment duplicate (same document twice in one text)                         | No                                                    | Fixtures are one document each.                                                                                                                                                                                   |
| Expected invoice number per document                                                           | No                                                    | `expected.invoiceNumber` is stored in the manifest but never asserted.                                                                                                                                            |
| Own invoice number repeated in `referencedInvoiceNumbers`                                      | No                                                    |                                                                                                                                                                                                                   |
| Dedup (`skip_duplicate`, `receipt_for_booked_charge`)                                          | No in the private harness; yes in the public e2e eval | The private harness lookup is always empty. The e2e eval seeds charge markers and checks the skip points at the seeded purchase id.                                                                               |
| Vendor name to rule resolution                                                                 | No in the private harness; yes in the public e2e eval | The harness passes `documentProfile` directly. It never goes through `ruleKey`. An eval that injects configuration is not evidence for the real path. The public e2e eval closes this for the synthetic set (F8). |
| Run without AWS or a network                                                                   | Tier 1 only                                           |                                                                                                                                                                                                                   |

## Where fixtures live

**Private (outside every repository, or an access-controlled private store).** Real vendor documents, real emails,
saved Textract text of them, and anything with a real invoice number, amount, name, address or account number. The
private harness stays the home of these. Backing it up and putting it under version control in a private repository
is a recommended follow-up, because of the risk above. Nothing from it may be copied into this repository.

**Public (this repository, `test/eval/fixtures/`).** Synthetic cases only. Every case has an invented vendor
document text written to reproduce a structural hazard, never a copy or paraphrase of a real document. The manifest
file carries a header comment that says SYNTHETIC. `test/eval/evalSet.test.ts` rejects any fixture text with a run of
11 or more digits, a US-style phone number, or an email address outside `example.com`, `example.org` and
`example.net`. It scans every string field of a case. This is a best-effort tripwire, not a guarantee: the author
must still write only synthetic text.

## The synthetic eval set

Each case in `test/eval/fixtures/cases.ts` (type in `types.ts`) holds: the vendor name as Parsely emits it, the rule
fields that matter (`noInvoiceNumber`, `documentProfile`, `ruleType`), synthetic extracted text, the model output to
stub, and the expected labels (`financialIntent`, invoice number after the rule override, `decideBooking` action and
reason). `evalSet.test.ts` checks that:

- every required hard case, and each of the labels bill, reminder, receipt and statement, is present;
- each `expected.financialIntent` equals what the real `parseIntentResponse` returns for the stubbed `modelOutput`;
- each `vendorName` resolves through the real `ruleKey` slug to the declared rule id;
- the labels agree with the real `parseIntentResponse`, `hasNegativeTotal` and `decideBooking`.

This is the deterministic half. It does not call Bedrock. `expected.financialIntent` is checked against the stubbed
model output, so the set proves the parser and the decision logic, not model accuracy (that is F8). The rule override and negative-Total handling live in the unexported `runIntentGate`, so the test mirrors
them; F8 exercises the real handler.

## Known behavior the set pins

- A footer code returned as `invoiceNumber` becomes a wrong charge identity unless the rule has `noInvoiceNumber`.
  With the override, the bill books on the vendor, amount and date key (`centurylink-footer-code-bill`; the booking-keys
  test shows the footer code would collide across months).
- With no invoice number, a redelivered document that was already booked is not skipped. It goes to review
  (`possible_duplicate_fallback_key`), because amount and date are not an identity (`centurylink-redelivery-fallback-key`).
- With an invoice number, a redelivery is skipped (`skip_duplicate`). This includes the attachment of an email
  arriving as its own event after the body was booked (`neutral-email-body-attachment-redelivery`).
- The same invoice number repeated, or in different spellings (`INV-1001`, `1001`), counts as one invoice
  (`neutral-own-number-listed-twice`, `neutral-same-number-spellings`). Two genuinely different numbers send a bill to
  review (`multiple_invoice_references`, `neutral-two-different-numbers`).
- A printed negative Total sends a bill to review (`non_positive_amount`, `restaurant-depot-multiline-negative-total`).
  The set pins only the `-$12.70` form. The other recognized forms (`(5.00)`, inline `Total -$5.00`) are covered by
  `test/unit/hasNegativeTotal.test.ts`, not by this set. `$-5.00` and `5.00-` are not detected today, so a document
  printed that way books as if positive. No test pins that gap.
- Unknown intent with low confidence goes to review (`low_intent_confidence`, `neutral-unknown-low-confidence`), and a
  markdown-fenced model answer parses (`neutral-fenced-model-output`).

## End-to-end eval on the real path (F8, `test/eval/e2e.eval.test.ts`)

Every case in the set runs through the real event handler: the rule item is seeded at the key the fixture declares
(`rule.ruleId`), and the handler must find it with its own `getVendorRule(vendorName)` slug lookup. The real
`classifyIntent`, `parseIntentResponse`, `decideBooking` and, for `catalog_reconcile` rules, `applyRules` run. Bedrock
is stubbed at the client: the intent call returns the fixture's `modelOutput`, and the line-item extraction call
returns the fixture's optional `extractionOutput` (default: a grand total equal to the stored amount). QBO `fetch` is
stubbed. The observed outcome comes from the QBO purchase POST count, the POST body line count, and the DOC# state.
A booked case must make exactly one `POST /purchases` and one `POST /purchases/{id}/attachments` (against a stubbed
synthetic `original.pdf`); every other outcome makes neither. Skip-duplicate cases must point at the seeded purchase id.

Fetch calls to any host other than the two stub hosts are recorded, and every case asserts that none occurred. The
fetch stub also throws on them, but the handler can swallow a thrown error, so the recorded list is the evidence. The
run prints one per-vendor JSON line (cases, booked, skipped, review, mismatches). Two negative tests prove the eval
can fail: a rule seeded under a non-slug key, and a booking case whose stubbed model output is flipped to a receipt.

This eval uses stubs only. Real-model runs stay in the private local harness (`DataManagement/expense-eval`, above).
