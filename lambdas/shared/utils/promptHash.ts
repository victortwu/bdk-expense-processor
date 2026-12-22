import { createHash } from 'node:crypto'

/** First 16 hex chars of SHA-256 (UTF-8) of the prompt; a missing prompt hashes as ''. */
export const promptHash = (prompt?: string | null): string =>
  createHash('sha256')
    .update(prompt ?? '', 'utf8')
    .digest('hex')
    .slice(0, 16)
