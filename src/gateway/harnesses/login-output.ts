/** Reading the link, and the code, a CLI prints for a headless sign-in. */
import { GatewayError } from '@/core/ir'
import type { HarnessProcess } from './runner'
import type { HarnessVendor } from './types'

const INSTRUCTIONS_TIMEOUT_MS = 30_000

export type HeadlessLoginVendor = Exclude<HarnessVendor, 'claude_cli'>

export interface LoginInstructions {
  url: string
  /** Codex: to be typed in at `url`. */
  userCode?: string
  /** agy: whether `submitLoginCode` has to be called with what `url` gives. */
  needsCode: boolean
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal colour codes is the point
const ANSI = /\u001b\[[0-9;]*m/g

/** Undefined until the output has everything the user needs. */
export const parseLoginOutput = (vendor: HeadlessLoginVendor, output: string): LoginInstructions | undefined => {
  const text = output.replace(ANSI, '')
  const url = /https:\/\/\S+/.exec(text)
  if (url === null) return undefined
  if (vendor === 'agy_cli') return { url: url[0], needsCode: true }
  const userCode = /^\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})\s*$/m.exec(text)
  return userCode === null ? undefined : { url: url[0], userCode: userCode[1], needsCode: false }
}

/** Rejects, and stops the CLI, when it ends or stalls without any. */
export const readInstructions = (vendor: HeadlessLoginVendor, child: HarnessProcess): Promise<LoginInstructions> =>
  new Promise((resolve, reject) => {
    const fail = (): void => {
      child.terminate()
      reject(new GatewayError('upstream_error', 'The CLI did not offer a way to sign in.'))
    }
    const timer = setTimeout(fail, INSTRUCTIONS_TIMEOUT_MS)
    const read = async (): Promise<void> => {
      const lines: string[] = []
      // Read to the end, not just to the link: a full pipe would block it.
      for await (const line of child.lines()) {
        lines.push(line)
        const instructions = parseLoginOutput(vendor, lines.join('\n'))
        if (instructions === undefined) continue
        clearTimeout(timer)
        resolve(instructions)
      }
    }
    // Without instructions by now there will be none. Otherwise the promise
    // is settled already and this changes nothing.
    const finish = (): void => {
      clearTimeout(timer)
      fail()
    }
    read().then(finish, finish)
  })
