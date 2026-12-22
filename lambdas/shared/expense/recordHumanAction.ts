/**
 * Appends one human action to the decision item (`DOC#{id}/decision`), never to the state item.
 * A `refused` booking never took effect and records nothing. Isolated by `safely` (D2): it never
 * throws and never alters the caller's response. At most MAX_HUMAN_ACTIONS entries are kept; a
 * write past the cap is dropped silently.
 */
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { decisionKey } from '../keys'
import { safely } from '../utils/safely'
import type { LedgerResult } from './decisionRecord'
import { isHumanOverride, type HumanActionName } from './overrides'
import { emitMetrics } from '../metrics/emitMetrics'
import { humanOverridePoint } from '../metrics/points'

const MAX_HUMAN_ACTIONS = 50

const withoutLastAction = (item: Record<string, unknown>): Record<string, unknown> => ({
  ...item,
  humanActions: (item.humanActions as unknown[]).slice(0, -1),
})

export const recordHumanAction = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  documentId: string,
  action: HumanActionName,
  ledgerResult?: LedgerResult,
): Promise<void> => {
  if (ledgerResult === 'refused') return
  const entry = { action, at: new Date().toISOString(), ...(ledgerResult ? { ledgerResult } : {}) }
  await safely('Observability write failed', async () => {
    try {
      const { Attributes: item } = await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: decisionKey(documentId),
          UpdateExpression:
            'SET #humanActions = list_append(if_not_exists(#humanActions, :empty), :entry), #documentId = if_not_exists(#documentId, :documentId)',
          ConditionExpression: 'attribute_not_exists(#humanActions) OR size(#humanActions) < :cap',
          ExpressionAttributeNames: {
            '#humanActions': 'humanActions',
            '#documentId': 'documentId',
          },
          ExpressionAttributeValues: {
            ':empty': [],
            ':entry': [entry],
            ':cap': MAX_HUMAN_ACTIONS,
            ':documentId': documentId,
          },
          ReturnValues: 'ALL_NEW',
        }),
      )
      // D13: only the write that flips isHumanOverride to true counts, so a document counts once.
      if (item && isHumanOverride(item) && !isHumanOverride(withoutLastAction(item))) {
        emitMetrics('api', [humanOverridePoint(item.vendorKey)])
      }
    } catch (err) {
      if ((err as Error).name !== 'ConditionalCheckFailedException') throw err
    }
  })
}

export interface PendingHumanAction {
  documentId: string
  action: HumanActionName
  ledgerResult?: LedgerResult
}

/** Batch form: writes run concurrently after the loop, so added latency is about one `safely` timeout. */
export const recordHumanActions = async (
  ddb: DynamoDBDocumentClient,
  tableName: string,
  entries: readonly PendingHumanAction[],
): Promise<void> => {
  await Promise.all(
    entries.map((e) => recordHumanAction(ddb, tableName, e.documentId, e.action, e.ledgerResult)),
  )
}
