/** Opening the accounts page must not start three CLIs every time. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { getHarnessVersions, resetHarnessVersionCache } from '@/gateway/harnesses/versions'
import { withEnv } from '../core/env-vars'
import { createFakeClis, type FakeClis } from './helpers'

const TTL_MS = 5 * 60_000
const fakes: { current: FakeClis | null } = { current: null }

/** Installs a `claude` that notes each start, and returns their count. */
const installCounted = (version: string): (() => number) => {
  if (fakes.current === null) throw new Error('no fake CLIs')
  const journal = path.join(path.dirname(fakes.current.dataDir), 'starts')
  fakes.current.install('claude', `echo started >> "${journal}"\necho "${version} (Claude Code)"`)
  return () => (existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').length : 0)
}

beforeEach(() => {
  fakes.current = createFakeClis()
  resetHarnessVersionCache()
})

afterEach(() => {
  resetHarnessVersionCache()
  fakes.current?.remove()
})

test('the CLIs are asked once within the TTL, and again after it', async () => {
  const starts = installCounted('2.1.1')
  expect(await getHarnessVersions(1_000)).toEqual({ claude_cli: '2.1.1', codex_cli: null, agy_cli: null })
  installCounted('2.1.2')
  expect((await getHarnessVersions(1_000 + TTL_MS - 1)).claude_cli).toBe('2.1.1')
  expect(starts()).toBe(1)
  expect((await getHarnessVersions(1_000 + TTL_MS)).claude_cli).toBe('2.1.2')
  expect(starts()).toBe(2)
})

test('requests made at the same time share one probe', async () => {
  const starts = installCounted('2.1.1')
  await Promise.all([getHarnessVersions(), getHarnessVersions(), getHarnessVersions()])
  expect(starts()).toBe(1)
})

test('agy is disabled until it is turned on, and only then missing', async () => {
  await withEnv({ RIALTO_ENABLE_AGY_CLI: undefined }, async () => {
    expect(await getHarnessVersions()).toEqual({ claude_cli: null, codex_cli: null, agy_cli: 'disabled' })
  })
  resetHarnessVersionCache()
  expect((await getHarnessVersions()).agy_cli).toBeNull()
  fakes.current?.install('agy', 'echo "agy 1.2.3"')
  resetHarnessVersionCache()
  expect((await getHarnessVersions()).agy_cli).toBe('1.2.3')
})

test('a reset asks again', async () => {
  const starts = installCounted('2.1.1')
  await getHarnessVersions(0)
  resetHarnessVersionCache()
  await getHarnessVersions(0)
  expect(starts()).toBe(2)
})
