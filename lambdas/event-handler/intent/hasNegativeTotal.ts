const MONEY = /^(-|\()?\s*\$?\s*\d[\d,]*\.\d{2}\)?$/
const TOTAL_LABEL = /^total:?(?:\s+(.+))?$/i
// OCR often puts the amount a few lines after its "Total" label, with filler like "0" between.
const LOOKAHEAD_LINES = 5

/**
 * True when the document's printed Total is negative, e.g. "Total" followed by "-$77.70" or
 * "(77.70)". Credits/returns can carry a positive stored amount, so the booking gate must also
 * read the printed total. Only an exact "Total" label counts (not "Subtotal" or "Total Savings");
 * the first money value after it is the total.
 *
 * Known limits (shortcut, fail toward today's behavior): `$-5.00`, `5.00-`, `CR` and cent-less
 * amounts are not recognised. A bare `Total` followed by an unrelated negative line within the
 * lookahead window flags the document, which only costs an extra review.
 */
export const hasNegativeTotal = (text: string): boolean => {
  const lines = text.split('\n').map((l) => l.trim())
  for (let i = 0; i < lines.length; i++) {
    const label = TOTAL_LABEL.exec(lines[i])
    if (!label) continue
    // "Total <amount>" on one line, or a bare "Total" label with the amount on a later line.
    const candidates = label[1] ? [label[1]] : lines.slice(i + 1, i + 1 + LOOKAHEAD_LINES)
    const money = candidates.map((c) => MONEY.exec(c)).find(Boolean)
    if (money) return Boolean(money[1])
  }
  return false
}
