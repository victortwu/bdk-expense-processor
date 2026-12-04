import { bedrockClient, BEDROCK_MAX_ATTEMPTS } from '../../lambdas/shared/aws/bedrockClient'

describe('shared Bedrock client', () => {
  test('retries throttled calls with adaptive backoff', async () => {
    expect(await bedrockClient.config.maxAttempts()).toBe(BEDROCK_MAX_ATTEMPTS)
    const { retryMode } = bedrockClient.config
    expect(typeof retryMode === 'function' ? await retryMode() : retryMode).toBe('adaptive')
  })
})
