/**
 * Default wiring between the admin API and the CLI harness / account-pool
 * modules, with clean DI types so tests can substitute every dependency.
 */
import { type AccountPool, accountPool } from '@/core/account-pool'
import {
  cancelLoginSession,
  getHarnessVersions,
  getLoginSession,
  type HarnessAccount,
  type HarnessVendor,
  type HeadlessLoginVendor,
  type LoginInstructions,
  type LoginOutcome,
  type LoginSession,
  type LoginSessionSnapshot,
  probeAccountQuota,
  removeAccountDirectory,
  saveClaudeToken,
  saveCredentialFile,
  startHeadlessLogin,
  submitLoginCode
} from '@/gateway/harnesses'
import type { AccountProbe } from '@/gateway/harnesses/quota'

export interface AdminHarnessService {
  getHarnessVersions: () => Promise<Record<HarnessVendor, string | null>>
  probeAccountQuota: (account: HarnessAccount) => Promise<AccountProbe>
  startHeadlessLogin: (vendor: HeadlessLoginVendor, accountId: string) => Promise<LoginSession>
  getLoginSession: (accountId: string) => LoginSessionSnapshot | null
  submitLoginCode: (accountId: string, code: string) => Promise<LoginOutcome>
  cancelLoginSession: (accountId: string) => boolean
  saveClaudeToken: (accountId: string, token: string) => Promise<void>
  saveCredentialFile: (vendor: HarnessVendor, accountId: string, filename: string, content: string) => Promise<void>
  removeAccountDirectory: (vendor: HarnessVendor, accountId: string) => Promise<void>
}

export type AdminAccountPool = Pick<AccountPool, 'clearAccountCooldown' | 'evictAccount'>

export const defaultAdminHarnessService: AdminHarnessService = {
  getHarnessVersions,
  probeAccountQuota: (account) => probeAccountQuota(account),
  startHeadlessLogin: (vendor, accountId) => startHeadlessLogin(vendor, accountId),
  getLoginSession,
  submitLoginCode,
  cancelLoginSession,
  saveClaudeToken: (accountId, token) => saveClaudeToken(accountId, token),
  saveCredentialFile: (vendor, accountId, filename, content) =>
    saveCredentialFile(vendor, accountId, filename, content),
  removeAccountDirectory
}

export const defaultAdminAccountPool: AdminAccountPool = accountPool

// ---------------------------------------------------------------- views

export const serializeInstructions = (instructions: LoginInstructions) => ({
  url: instructions.url,
  userCode: instructions.userCode === undefined ? null : instructions.userCode,
  needsCode: instructions.needsCode
})

export const outcomeOfSnapshot = (snapshot: LoginSessionSnapshot): LoginOutcome | null => {
  if (snapshot.status === 'succeeded') return { status: 'signed-in' }
  if (snapshot.status === 'cancelled') return { status: 'cancelled' }
  if (snapshot.status === 'failed') {
    return { status: 'failed', reason: snapshot.error === undefined ? 'The sign-in was not completed' : snapshot.error }
  }
  return null
}
