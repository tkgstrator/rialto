/** Storing the sign-in of a CLI harness account. */
import type { z } from 'zod'
import { GatewayError } from '@/core/ir'
import { assertCredentialFile, endLoginSession } from '@/gateway/harnesses'
import { CREDENTIAL_FILE_NAMES, type CredentialsInputSchema } from './account-schemas'
import type { AccountRecord } from './accounts'
import type { AdminHarnessService } from './harness-bridge'

const assertValidJson = (content: string): void => {
  try {
    JSON.parse(content)
  } catch (cause) {
    throw new GatewayError('invalid_request', 'Credential file content must be valid JSON.', { cause })
  }
}

export const saveCliCredentials = async (
  harnesses: AdminHarnessService,
  account: AccountRecord,
  input: z.output<typeof CredentialsInputSchema>
): Promise<void> => {
  if (input.token !== undefined) {
    if (account.vendor !== 'claude_cli') {
      throw new GatewayError('invalid_request', 'Setup tokens are only supported for Claude CLI accounts.')
    }
    await harnesses.saveClaudeToken(account.id, input.token)
    return
  }
  if (input.content === undefined) return
  if (account.vendor !== 'claude_cli' && account.vendor !== 'codex_cli') {
    throw new GatewayError(
      'invalid_request',
      'Credential file upload is only supported for Claude CLI and Codex CLI accounts.'
    )
  }
  const expectedFile = CREDENTIAL_FILE_NAMES[account.vendor]
  const filename = input.filename === undefined ? expectedFile : input.filename
  if (filename !== expectedFile) {
    throw new GatewayError('invalid_request', `filename: expected ${expectedFile} for ${account.vendor}`)
  }
  assertValidJson(input.content)
  // Before the sign-in is ended: an upload that is refused must not cost it.
  assertCredentialFile(account.vendor, filename, input.content)
  // A sign-in under way would replace the file again when it completes.
  await endLoginSession(account.id)
  await harnesses.saveCredentialFile(account.vendor, account.id, filename, input.content)
}
