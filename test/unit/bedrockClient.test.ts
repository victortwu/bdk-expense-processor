import { bedrockClient, BEDROCK_MAX_ATTEMPTS } from '../../lambdas/shared/aws/bedrockClient'

describe('shared Bedrock client', () => {
  test('is configured with the documented retry attempts', async () => {
    expect(await bedrockClient.config.maxAttempts()).toBe(BEDROCK_MAX_ATTEMPTS)
  })
})
