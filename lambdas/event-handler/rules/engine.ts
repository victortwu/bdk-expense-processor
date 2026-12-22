import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { TABLE_NAME } from '../constants'
import { DocumentProcessedDetail, RuleResult, VendorRule, ConfigDefaults } from '../types'
import type { LlmTraceSink } from '../../shared/expense/decisionRecord'
import { QboRef } from '../../shared/qbo/types'
import { configDefaultsKey, hasRuleKey, ruleKey } from '../../shared/keys'
import { catalogReconcile } from './strategies/catalogReconcile'
import { amountRange } from './strategies/amountRange'
import { simpleVendor } from './strategies/simpleVendor'

const DEFAULT_CONFIG: ConfigDefaults = {
  paymentAccountRef: { value: '1', name: 'Default Credit Card' },
  catchAllAccountRef: { value: '99', name: 'Uncategorized Expense' },
  matchThreshold: 0.9,
  arithmeticTolerance: 0.05,
}

export const getConfig = async (ddb: DynamoDBDocumentClient): Promise<ConfigDefaults> => {
  try {
    const result = await ddb.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: configDefaultsKey(),
      }),
    )
    if (result.Item) {
      return { ...DEFAULT_CONFIG, ...result.Item } as ConfigDefaults
    }
  } catch (err) {
    console.error('Error fetching config defaults:', err)
  }
  return DEFAULT_CONFIG
}

export const getVendorRule = async (
  ddb: DynamoDBDocumentClient,
  vendorName: string,
): Promise<VendorRule | null> => {
  if (!hasRuleKey(vendorName)) return null
  const result = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: ruleKey(vendorName) }))
  return (result.Item as VendorRule) || null
}

export interface ApplyRulesParams {
  detail: DocumentProcessedDetail
  extractedText: string
  isMultiLine: boolean
  qboVendorId: string
  qboVendorRef: QboRef
  rule: VendorRule | null
  config: ConfigDefaults
  /** Observability only: receives the line-item extraction call's trace. */
  onLlmTrace?: LlmTraceSink
}

export const applyRules = async (params: ApplyRulesParams): Promise<RuleResult> => {
  const {
    detail,
    extractedText,
    isMultiLine,
    qboVendorId,
    qboVendorRef,
    rule,
    config,
    onLlmTrace,
  } = params

  let result: RuleResult

  // If an explicit rule exists, use its strategy
  if (rule) {
    switch (rule.ruleType) {
      case 'catalog_reconcile':
        result = await catalogReconcile(detail, extractedText, rule, config, onLlmTrace)
        break
      case 'amount_range':
        result = amountRange(detail, rule.config, rule, config)
        break
      default:
        result = await inferStrategy(
          detail,
          extractedText,
          isMultiLine,
          qboVendorId,
          config,
          onLlmTrace,
        )
    }
  } else {
    result = await inferStrategy(
      detail,
      extractedText,
      isMultiLine,
      qboVendorId,
      config,
      onLlmTrace,
    )
  }

  // Stamp the QBO vendor ref onto the payload if ready
  if (result.status === 'ready' && result.qboPayload) {
    result.qboPayload.entityRef = qboVendorRef
  }

  return result
}

const inferStrategy = async (
  detail: DocumentProcessedDetail,
  extractedText: string,
  isMultiLine: boolean,
  qboVendorId: string,
  config: ConfigDefaults,
  onLlmTrace?: LlmTraceSink,
): Promise<RuleResult> => {
  if (isMultiLine) {
    return catalogReconcile(detail, extractedText, null, config, onLlmTrace)
  }
  return simpleVendor(detail, qboVendorId, config)
}
