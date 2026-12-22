/**
 * Lifts a subscription provider's quota mark once a reading contradicts it.
 *
 * When every account's window is spent the chain walker parks the whole
 * provider until the first of them resets, which on a weekly window is
 * days. An account can come back sooner: a banked reset spent from the
 * vendor's own app, or a limit the vendor lifted for everyone. Nothing sends
 * traffic to a parked provider while another candidate is live, so no
 * success ever disproved the mark, and callers stayed on per-token API keys
 * beside a subscription with capacity.
 *
 * Run by every successful tick, a manual Refresh's republish included.
 */

import { logger } from '../../logger'
import {
  accountRefusedSince,
  liftAccountExhaustion,
  liftProviderQuotaExhaustion,
  providerQuotaExhaustedUntil,
  quotaExhaustedProviders
} from '../failover-state'
import { readingIsFresh } from './provider-exhaustion'
import type { AccountQuotaView, QuotaWindowState } from './types'

const FIVE_HOURS_MS = 5 * 60 * 60_000
const WEEK_MS = 7 * 24 * 60 * 60_000

const isWeekLong = (w: QuotaWindowState): boolean => w.windowLengthMs !== null && w.windowLengthMs >= WEEK_MS

/**
 * Whether the account's own reading shows it can serve, whatever model is
 * asked for. Every window it reports must be under its limit, and a window
 * it does not report is unknown rather than free:
 *   - the weekly one is always required. With it spent the 5-hour window
 *     sits near 0%, so that alone looks like capacity and is not.
 *   - the 5-hour one may be missing only when the mark outlasts any 5-hour
 *     window, which means the mark cannot be resting on one.
 * A Codex plan metered by the week alone reports that week in the first
 * slot. That reading is whole: it has no 5-hour window to be missing.
 */
export function accountHasRecovered(account: AccountQuotaView, markedUntil: number, now: number): boolean {
  const reported = [account.fiveHour, account.weekly].filter((w): w is QuotaWindowState => w !== null)
  const weeklyOnly =
    account.kind === 'codex' && account.weekly === null && account.fiveHour !== null && isWeekLong(account.fiveHour)
  const fiveHourSettled = account.fiveHour !== null || markedUntil - now > FIVE_HOURS_MS
  const complete = weeklyOnly || (account.weekly !== null && fiveHourSettled)
  return complete && reported.every((w) => w.limit > 0 && w.used < w.limit)
}

/**
 * `eligible` holds the accounts the picker may hand out: a switched-off
 * account or provider, or credentials the vendor refuses, leave quota nobody
 * can spend.
 *
 * An account refused at or after its reading is not recovered, whatever the
 * reading says. Its 429 may have marked only the account and the model, so
 * the provider mark's own date does not show it.
 *
 * The recovered accounts lose their own marks along with the provider's.
 * The picker prefers any unmarked account over a marked one, so leaving
 * them would send the first requests to a spent peer. Model marks are not
 * touched: a per-model window can be spent on an account that has recovered.
 */
export function reconcileProviderMarks(
  accounts: readonly AccountQuotaView[],
  eligible: ReadonlySet<string>,
  now: number
): void {
  for (const provider of quotaExhaustedProviders()) {
    const until = providerQuotaExhaustedUntil(provider)
    if (until === null) continue
    const recovered = accounts.flatMap((a) =>
      a.providerName === provider &&
      eligible.has(a.subAccountId) &&
      readingIsFresh(a.refreshedAt, now) &&
      !accountRefusedSince(a.subAccountId, a.refreshedAt) &&
      accountHasRecovered(a, until, now)
        ? [{ id: a.subAccountId, readAt: a.refreshedAt }]
        : []
    )
    if (recovered.length === 0) continue
    if (!liftProviderQuotaExhaustion(provider, Math.max(...recovered.map((a) => a.readAt)))) continue
    for (const a of recovered) liftAccountExhaustion(a.id, a.readAt)
    logger.info(
      { provider, subAccountIds: recovered.map((a) => a.id) },
      '[routing-scheduler] account is under its limits again; provider quota mark lifted'
    )
  }
}
