/**
 * The CLI harnesses' public face: account lifecycle, sign-in and quota, plus
 * chat execution, which the CLI providers implement.
 */
import type { ProviderChatArgs, ProviderChatResult } from '../providers/base'
import { getCliProvider } from '../providers/cli-registry'

export { assertNotClosing, deleteUnderLock, withAccountLock } from './account-lock'
export { assertCredentialFile, saveClaudeToken, saveCredentialFile } from './credentials'
export {
  cancelLoginSession,
  endLoginSession,
  getLoginSession,
  type HeadlessLoginVendor,
  type LoginInstructions,
  type LoginOutcome,
  type LoginSession,
  type LoginSessionSnapshot,
  type LoginSessionStatus,
  removeAccountDirectory,
  startHeadlessLogin,
  submitLoginCode
} from './login'
export { probeAccountQuota, type QuotaCollector, startQuotaCollector } from './quota'
export { stopHarnessProcesses } from './runner'
export type { HarnessAccount, HarnessVendor } from './types'
export { assertVendorEnabled } from './vendor-gate'
export { getHarnessVersions } from './versions'

export type CliHarnessInput = ProviderChatArgs
export type CliHarnessResult = ProviderChatResult

export const executeCliHarness = async (input: CliHarnessInput): Promise<CliHarnessResult> =>
  getCliProvider(input.account.vendor).executeChat(input)
