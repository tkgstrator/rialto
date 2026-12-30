/**
 * Keeping an account's directory from outliving the account.
 *
 * A sign-in, an upload and a CLI all write into that directory, and each
 * creates it when it is missing. One that began before a deletion and wrote
 * after it would leave a live credential behind that no account points to.
 */
import { GatewayError } from '@/core/ir'

/** The last piece of work queued for each account that has any. */
const tails = new Map<string, Promise<void>>()

/** Being deleted right now. */
const closing = new Set<string>()

/**
 * Gone for good. Kept, because a request or a quota check may still hold the
 * row it read before. Ids are never used again, so nothing leaves this set.
 */
const deleted = new Set<string>()

interface AccountUse {
  stop: () => void
  /** Never rejects. */
  ended: Promise<unknown>
}

const uses = new Map<string, Set<AccountUse>>()

/**
 * For whatever changes an account's sign-in: one at a time per account,
 * in the order of the calls. `work` has to look the account up itself, since
 * it may be gone by the time its turn comes.
 */
export const withAccountLock = <T>(accountId: string, work: () => Promise<T>): Promise<T> => {
  const previous = tails.get(accountId)
  const result = previous === undefined ? work() : previous.then(work)
  const settle = (): void => {
    if (tails.get(accountId) === tail) tails.delete(accountId)
  }
  const tail: Promise<void> = result.then(settle, settle)
  tails.set(accountId, tail)
  return result
}

/** Call between looking the account up and writing, with no await after it. */
export const assertNotClosing = (accountId: string): void => {
  if (closing.has(accountId)) throw new GatewayError('conflict', 'This account is being deleted.')
}

/** For the CLIs. The code makes the router go on with the next account. */
export const assertAccountUsable = (accountId: string): void => {
  if (closing.has(accountId) || deleted.has(accountId)) {
    throw new GatewayError('service_unavailable', 'The upstream account has been deleted.')
  }
}

/** Lets a deletion stop, and wait for, something that uses the directory. */
export const trackAccountUse = (accountId: string, use: AccountUse): void => {
  const known = uses.get(accountId)
  const current = known === undefined ? new Set<AccountUse>() : known
  uses.set(accountId, current)
  current.add(use)
  void use.ended.then(() => {
    current.delete(use)
    if (current.size === 0 && uses.get(accountId) === current) uses.delete(accountId)
  })
}

export const endAccountUses = async (accountId: string): Promise<void> => {
  const current = uses.get(accountId)
  if (current === undefined) return
  const running = [...current]
  for (const { stop } of running) stop()
  await Promise.all(running.map(({ ended }) => ended))
}

interface AccountDeletion {
  /** Ends what may be holding the lock, so that `remove` gets its turn. */
  prepare: () => Promise<void>
  remove: () => Promise<void>
}

/** From the first line on nothing new starts, unless the deletion fails. */
export const deleteUnderLock = async (accountId: string, { prepare, remove }: AccountDeletion): Promise<void> => {
  closing.add(accountId)
  try {
    await prepare()
    await withAccountLock(accountId, async () => {
      // Again: another deletion that failed may have opened it meanwhile.
      closing.add(accountId)
      await remove()
      deleted.add(accountId)
    })
  } finally {
    closing.delete(accountId)
  }
}
