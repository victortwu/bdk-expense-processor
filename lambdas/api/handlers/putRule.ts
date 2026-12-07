import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { ApiHandler, parseJsonBody, respond } from '../../shared/http/respond'
import { hasRuleKey, ruleKey } from '../../shared/keys'
import { QboRef } from '../../shared/qbo/types'
import { VendorRule } from '../../event-handler/types'
import { TABLE_NAME } from '../constants'

type PutRuleBody = Partial<
  Pick<
    VendorRule,
    | 'ruleType'
    | 'config'
    | 'qboVendorRef'
    | 'autoSubmit'
    | 'defaultExpenseAccountRef'
    | 'documentProfile'
    | 'noInvoiceNumber'
  >
> & {
  qboPaymentType?: string
  qboPaymentAccountRef?: QboRef
}

const MAX_DOCUMENT_PROFILE = 4000

/** Optional fields: absent = unchanged, `null` = REMOVE, otherwise SET. */
const OPTIONAL_FIELDS = [
  'qboPaymentType',
  'qboPaymentAccountRef',
  'defaultExpenseAccountRef',
  'autoSubmit',
  'documentProfile',
  'noInvoiceNumber',
] as const

/**
 * Partial update of RULE#{slug}: only attributes present in the body change, so a save that omits
 * `documentProfile` / `noInvoiceNumber` (or anything else) cannot drop them.
 * shortcut: `config` is replaced whole when sent (the UI always sends it whole); there is no
 * per-key merge. Upgrade if a client ever sends partial config.
 */
export const putRule: ApiHandler = async (event, ddbClient) => {
  const vendorName = event.pathParameters?.vendorName

  if (!vendorName || !hasRuleKey(vendorName)) {
    return respond(400, { message: 'vendorName path parameter is required' })
  }

  const body = parseJsonBody<PutRuleBody>(event)

  if (!body.ruleType) {
    return respond(400, { message: 'ruleType is required' })
  }

  if (!body.qboVendorRef || !body.qboVendorRef.value || !body.qboVendorRef.name) {
    return respond(400, { message: 'qboVendorRef with value and name is required' })
  }

  const { noInvoiceNumber } = body
  let documentProfile = body.documentProfile
  if (documentProfile != null) {
    if (typeof documentProfile !== 'string') {
      return respond(400, { message: 'documentProfile must be a string' })
    }
    documentProfile = documentProfile.trim()
    if (documentProfile.length > MAX_DOCUMENT_PROFILE) {
      return respond(400, {
        message: `documentProfile must be at most ${MAX_DOCUMENT_PROFILE} characters`,
      })
    }
  }
  if (noInvoiceNumber != null && typeof noInvoiceNumber !== 'boolean') {
    return respond(400, { message: 'noInvoiceNumber must be a boolean' })
  }
  // Normalised once: empty after trim means remove, same as null.
  const optional = { ...body, documentProfile: documentProfile === '' ? null : documentProfile }

  const now = new Date().toISOString()
  const names: Record<string, string> = {}
  const values: Record<string, unknown> = {}
  const sets: string[] = []
  const removes: string[] = []
  const set = (field: string, expr: string, value: unknown) => {
    names[`#${field}`] = field
    sets.push(`#${field} = ${expr}`)
    values[`:${field}`] = value
  }

  set('vendorName', ':vendorName', vendorName)
  set('ruleType', ':ruleType', body.ruleType)
  set('qboVendorRef', ':qboVendorRef', body.qboVendorRef)
  if (body.config != null) set('config', ':config', body.config)
  else set('config', 'if_not_exists(#config, :config)', {})
  set('updatedAt', ':updatedAt', now)
  set('createdAt', 'if_not_exists(#createdAt, :createdAt)', now)

  for (const field of OPTIONAL_FIELDS) {
    const value = optional[field]
    if (value === undefined) continue
    if (value === null) {
      names[`#${field}`] = field
      removes.push(`#${field}`)
    } else {
      set(field, `:${field}`, value)
    }
  }

  const UpdateExpression =
    `SET ${sets.join(', ')}` + (removes.length ? ` REMOVE ${removes.join(', ')}` : '')

  try {
    const res = await ddbClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: ruleKey(vendorName),
        UpdateExpression,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )

    return respond(200, res.Attributes)
  } catch (err) {
    console.error('Error putting rule:', err)
    return respond(500, { message: 'Failed to save rule' })
  }
}
