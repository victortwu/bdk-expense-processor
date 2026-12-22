import { GetCommand } from '@aws-sdk/lib-dynamodb'
import { expenseRepo } from '../../shared/expense/expenseRepo'
import { ApiHandler, respond } from '../../shared/http/respond'
import { decisionKey } from '../../shared/keys'
import { safelyRead } from '../../shared/utils/safely'
import { TABLE_NAME } from '../constants'

const REQUIRED = ['stage', 'action', 'reasonCode'] as const
const OPTIONAL = ['guard', 'outcome'] as const

/** The stored decidedBy reduced to its documented string fields, or undefined when it is not one. */
const pickDecidedBy = (value: unknown): Record<string, string> | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  if (!REQUIRED.every((k) => typeof v[k] === 'string')) return undefined
  return Object.fromEntries(
    [...REQUIRED, ...OPTIONAL].filter((k) => typeof v[k] === 'string').map((k) => [k, v[k]]),
  ) as Record<string, string>
}

export const getExpense: ApiHandler = async (event, ddbClient) => {
  const documentId = event.pathParameters?.documentId

  if (!documentId) {
    return respond(400, { message: 'documentId path parameter is required' })
  }

  try {
    const expense = await expenseRepo(ddbClient, TABLE_NAME).get(documentId)

    if (!expense) {
      return respond(404, { message: `Expense not found: ${documentId}` })
    }

    // Best effort (spec D7): a failed or empty decision read leaves the response as the state alone.
    const decision = await safelyRead('Decision read failed', async () => {
      const { Item } = await ddbClient.send(
        new GetCommand({ TableName: TABLE_NAME, Key: decisionKey(documentId) }),
      )
      return Item
    })
    const decidedBy = pickDecidedBy(decision?.decidedBy)

    return respond(200, decidedBy ? { ...expense, decidedBy } : expense)
  } catch (err) {
    console.error('Error getting expense:', err)
    return respond(500, { message: 'Failed to get expense' })
  }
}
