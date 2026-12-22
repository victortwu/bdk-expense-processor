import { expenseRepo } from '../../shared/expense/expenseRepo'
import { PendingHumanAction, recordHumanActions } from '../../shared/expense/recordHumanAction'
import { ExpenseStatus } from '../../shared/expense/status'
import { ApiError, ApiHandler, parseJsonBody, respond } from '../../shared/http/respond'
import { TABLE_NAME } from '../constants'

const MAX_REASON_LENGTH = 500

export const skipExpenses: ApiHandler = async (event, ddb) => {
  const { documentIds, reason } = parseJsonBody<{
    documentIds?: string[]
    reason?: string
  }>(event)
  if (!Array.isArray(documentIds) || documentIds.length === 0) {
    throw new ApiError(400, 'documentIds array is required')
  }

  const repo = expenseRepo(ddb, TABLE_NAME)
  const skipReason =
    typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_LENGTH) || undefined : undefined
  const pending: PendingHumanAction[] = []
  const results: { documentId: string; success: boolean; error?: string }[] = []

  for (const documentId of documentIds) {
    try {
      // A submitted expense is booked in QBO — skipping it would hide that from the dashboard.
      const skipped = await repo.transition(documentId, {
        notFrom: [ExpenseStatus.Submitted],
        to: ExpenseStatus.Skipped,
        set: { bookingOwner: 'human', skipReason },
      })
      if (skipped) {
        results.push({ documentId, success: true })
        pending.push({ documentId, action: 'skip' })
      } else {
        const existing = await repo.get(documentId)
        results.push({
          documentId,
          success: false,
          error: existing
            ? `Cannot skip expense with status: ${existing.status}`
            : 'Expense not found',
        })
      }
    } catch (err) {
      console.error(`Error skipping expense ${documentId}:`, err)
      results.push({
        documentId,
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error',
      })
    }
  }

  await recordHumanActions(ddb, TABLE_NAME, pending)

  const skipped = results.filter((r) => r.success).length
  return respond(200, { skipped, failed: results.length - skipped, results })
}
