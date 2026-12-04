import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { BEDROCK_REGION } from '../config'

/**
 * One Bedrock client for every call site. 4 attempts (SDK default is 3) absorb throttling bursts.
 * Sleep budget: full-jitter backoff <= 0.5+1+2 = 3.5s per call (7s if SMITHY_NEW_RETRIES_2026 is
 * enabled), two sequential calls per document, so sleeps stay well inside the 60s EventHandler
 * timeout. A hung attempt is not bounded here (no requestTimeout); if the Lambda times out, SQS
 * redelivers and maxReceiveCount eventually routes the message to the DLQ.
 */
export const BEDROCK_MAX_ATTEMPTS = 4

export const bedrockClient = new BedrockRuntimeClient({
  region: BEDROCK_REGION,
  maxAttempts: BEDROCK_MAX_ATTEMPTS,
})
