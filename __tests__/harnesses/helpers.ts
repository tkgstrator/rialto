/**
 * Stand-in CLIs: shell scripts named `claude`, `codex` and `agy`, put first
 * on PATH. The real runner starts them, so these tests cover the processes,
 * the environment and the clean-up as well as the parsing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CanonicalChatRequest, CanonicalStreamEvent } from '@/core/ir'
import type { HarnessAccount, HarnessParser, HarnessVendor } from '@/gateway/harnesses/types'

const NAMES = [
  'PATH',
  'RIALTO_DATA_DIR',
  'RIALTO_ENABLE_AGY_CLI',
  'RIALTO_HARNESS_CONCURRENCY',
  'RIALTO_HARNESS_QUEUE_TIMEOUT_MS'
] as const

export interface FakeClis {
  dataDir: string
  install: (name: 'claude' | 'codex' | 'agy', script: string) => void
  remove: () => void
}

export const createFakeClis = (): FakeClis => {
  const root = mkdtempSync(path.join(tmpdir(), 'rialto-harness-test-'))
  const bin = path.join(root, 'bin')
  const dataDir = path.join(root, 'data')
  mkdirSync(bin)
  const before = NAMES.map((name) => [name, process.env[name]] as const)
  process.env.PATH = `${bin}:/usr/bin:/bin`
  process.env.RIALTO_DATA_DIR = dataDir
  // Off by default, which is what isolation.test.ts is about.
  process.env.RIALTO_ENABLE_AGY_CLI = 'true'
  return {
    dataDir,
    install: (name, script) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 }),
    remove: () => {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/** A script that reads its prompt, then prints `lines` as a CLI would. */
export const printing = (lines: readonly unknown[], after = ''): string =>
  ['cat > /dev/null', "cat <<'FIXTURE'", ...lines.map((line) => JSON.stringify(line)), 'FIXTURE', after].join('\n')

export const chatRequest = (overrides: Partial<CanonicalChatRequest> = {}): CanonicalChatRequest => ({
  surface: 'openai-chat',
  model: 'some-model',
  stream: false,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'What is 17*23?' }] }],
  ...overrides
})

export const harnessAccount = (vendor: HarnessVendor, id = 'acct-1'): HarnessAccount => ({
  id,
  vendor,
  secretEnc: null
})

export const parseAll = (parser: HarnessParser, lines: readonly unknown[]): CanonicalStreamEvent[] =>
  lines.flatMap((line) => parser.push(typeof line === 'string' ? line : JSON.stringify(line)))

/** Resolves to what `promise` rejects with. */
export const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    (error: unknown) => error
  )

/** Shell snippet that blocks until `markerPath` exists while exiting cleanly on SIGTERM/SIGINT. */
export const waitForMarkerScript = (markerPath: string): string =>
  `trap 'exit 143' TERM INT\nuntil [ -f "${markerPath}" ]; do sleep 0.01; done`

/** Shell snippet that signals start via `startedMarker` and then blocks until `releaseMarker` appears. */
export const touchAndWaitScript = (startedMarker: string, releaseMarker: string): string =>
  `mkdir -p "$(dirname "${startedMarker}")"\ntouch "${startedMarker}"\n${waitForMarkerScript(releaseMarker)}`

/** Polls a deterministic condition (e.g. marker file) until true or timeout. */
export const waitForCondition = (check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> =>
  new Promise((resolve, reject) => {
    if (check()) return resolve()
    const deadline = performance.now() + timeoutMs
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer)
        return resolve()
      }
      if (performance.now() >= deadline) {
        clearInterval(timer)
        reject(new Error(`Timed out waiting for ${label}`))
      }
    }, 10)
  })
