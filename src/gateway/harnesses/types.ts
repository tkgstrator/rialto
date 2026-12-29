/**
 * What the runner and the three CLI adapters agree on.
 *
 * An adapter only knows its CLI's flags and output format. Processes,
 * timeouts, isolation and clean-up are the runner's, so a new CLI is one
 * adapter and nothing else.
 */
import type { CanonicalChatRequest, CanonicalStreamEvent } from '@/core/ir'
import { GatewayError } from '@/core/ir'
import type { Account, Vendor } from '@/generated/prisma/client'

export const HARNESS_VENDORS = ['claude_cli', 'codex_cli', 'agy_cli'] as const
export type HarnessVendor = (typeof HARNESS_VENDORS)[number]

/** The part of an account a harness needs. */
export type HarnessAccount = Pick<Account, 'id' | 'vendor' | 'secretEnc'>

export const harnessVendorOf = (vendor: Vendor): HarnessVendor => {
  const known = HARNESS_VENDORS.find((candidate) => candidate === vendor)
  if (known === undefined) throw new GatewayError('internal_error', `${vendor} is not served by a CLI harness`)
  return known
}

export interface HarnessInput {
  upstreamModel: string
  /** The empty directory the CLI runs in. */
  cwd: string
  userPrompt: string
  systemPrompt?: string
  /** `systemPrompt` on disk, for adapters whose `systemPromptVia` is "file". */
  systemPromptFile?: string
  reasoning?: CanonicalChatRequest['reasoning']
}

export interface HarnessCommand {
  args: string[]
  stdin: string
}

export interface HarnessParser {
  /** Events for one line of stdout. A `finish` or an `error` is the last. */
  push: (line: string) => CanonicalStreamEvent[]
  /** The CLI's own id for this run, once it has printed one. */
  sessionId: () => string | undefined
}

export interface HarnessAdapter {
  /**
   * Prompts never travel as arguments: Linux caps a single argument at
   * 128 KiB, and arguments are visible to every user in `ps`.
   */
  systemPromptVia: 'file' | 'prompt'
  buildCommand: (input: HarnessInput) => HarnessCommand
  createParser: () => HarnessParser
  /** Files a run leaves in the account directory, relative to it. */
  leftovers?: (sessionId: string) => string[]
}
