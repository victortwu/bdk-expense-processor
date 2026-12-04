import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { BEDROCK_REGION } from '../config'

/**
 * One Bedrock client for every call site. 4 attempts (SDK default is 3) absorb throttling bursts.
 * Budget: backoff sleeps <= 1+2+4 = 7s per call, two sequential calls per document, so the worst
 * case stays well inside the 60s EventHandler timeout. Anything still failing is retried by SQS
 * (maxReceiveCount) and lands in the DLQ, never as a mid-call Lambda timeout.
 */
export const BEDROCK_MAX_ATTEMPTS = 4

export const bedrockClient = new BedrockRuntimeClient({
  region: BEDROCK_REGION,
  maxAttempts: BEDROCK_MAX_ATTEMPTS,
})
