import { bedrockClient, BEDROCK_MAX_ATTEMPTS } from '../../lambdas/shared/aws/bedrockClient'

describe('shared Bedrock client', () => {
  test('retries throttled calls up to the documented budget', async () => {
    expect(await bedrockClient.config.maxAttempts()).toBe(BEDROCK_MAX_ATTEMPTS)
    expect(BEDROCK_MAX_ATTEMPTS).toBeLessThanOrEqual(4) // keeps worst-case sleeps inside the 60s Lambda timeout
  })
})
