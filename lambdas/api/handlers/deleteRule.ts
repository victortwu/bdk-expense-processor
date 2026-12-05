import { DeleteCommand } from '@aws-sdk/lib-dynamodb'
import { ApiHandler, respond } from '../../shared/http/respond'
import { hasRuleKey, ruleKey } from '../../shared/keys'
import { TABLE_NAME } from '../constants'

export const deleteRule: ApiHandler = async (event, ddbClient) => {
  const vendorName = event.pathParameters?.vendorName

  if (!vendorName || !hasRuleKey(vendorName)) {
    return respond(400, { message: 'vendorName path parameter is required' })
  }

  try {
    await ddbClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: ruleKey(vendorName),
        ConditionExpression: 'attribute_exists(pk)',
      }),
    )
    return respond(200, { message: `Rule deleted: ${vendorName}` })
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      return respond(404, { message: `Rule not found: ${vendorName}` })
    }
    console.error('Error deleting rule:', err)
    return respond(500, { message: 'Failed to delete rule' })
  }
}
