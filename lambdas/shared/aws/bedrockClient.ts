import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { BEDROCK_REGION } from '../../event-handler/constants'

/** Bedrock throttles (ThrottlingException) bursts; adaptive mode backs off and paces calls. */
export const BEDROCK_MAX_ATTEMPTS = 6

export const bedrockClient = new BedrockRuntimeClient({
  region: BEDROCK_REGION,
  maxAttempts: BEDROCK_MAX_ATTEMPTS,
  retryMode: 'adaptive',
})
