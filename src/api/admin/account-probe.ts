/** Checks an account's API key with its vendor, and records the verdict. */
import { GatewayError } from '@/core/ir'
import { getApiKeyProvider } from '@/gateway/providers/api-key-registry'
import type { AccountProbe, AuthCheck } from '@/gateway/providers/base'
import dayjs from '@/lib/dayjs'
import type { AccountRecord, AdminAccountStore } from './accounts'

/**
 * A check that failed says nothing about the key, so `unknown` lets requests
 * go on trying it. It does not replace `invalid`: that would send them back
 * to a key the vendor has refused because its network was down for a moment.
 */
const authChanges = (account: AccountRecord, auth: AuthCheck, checkedAt: Date) => {
  if (auth.state === 'live') return { authStatus: 'live', authError: null, authCheckedAt: checkedAt } as const
  if (auth.state === 'invalid') {
    return { authStatus: 'invalid', authError: auth.reason, authCheckedAt: checkedAt } as const
  }
  if (auth.state === 'present' || account.authStatus === 'invalid') return null
  return { authStatus: 'unknown', authError: auth.reason, authCheckedAt: checkedAt } as const
}

interface ProbeDeps {
  store: Pick<AdminAccountStore, 'update'>
  now: () => number
}

export const probeApiKeyAccount = async (account: AccountRecord, { store, now }: ProbeDeps): Promise<AccountProbe> => {
  const probe = await getApiKeyProvider(account.vendor).probe(account)
  const changes = authChanges(account, probe.auth, dayjs(now()).toDate())
  // The version is what was read before the check: the verdict on a key that
  // has been replaced since must not be stored against the new one.
  if (changes !== null && (await store.update(account.id, changes, account.version)) === null) {
    throw new GatewayError('conflict', 'The account was changed while it was being checked; try again.')
  }
  return probe
}
