import { GetCommand } from '@aws-sdk/lib-dynamodb'
import { expenseRepo } from '../../shared/expense/expenseRepo'
import { ApiHandler, respond } from '../../shared/http/respond'
import { decisionKey } from '../../shared/keys'
import { safelyRead } from '../../shared/utils/safely'
import { TABLE_NAME } from '../constants'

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
    const decidedBy = decision?.decidedBy
    const isObject =
      typeof decidedBy === 'object' && decidedBy !== null && !Array.isArray(decidedBy)

    return respond(200, isObject ? { ...expense, decidedBy } : expense)
  } catch (err) {
    console.error('Error getting expense:', err)
    return respond(500, { message: 'Failed to get expense' })
  }
}
