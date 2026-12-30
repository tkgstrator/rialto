/** Deleting an account must take its sign-in with it, or say that it did not. */
import { describe, expect, test } from 'bun:test'
import type { AccountRecord, AdminAccountStore } from '@/api/admin/accounts'
import { type AdminHarnessService, defaultAdminHarnessService } from '@/api/admin/harness-bridge'
import { createServer } from '@/server'
import { withEnv } from '../core/env-vars'
import { account } from '../gateway/helpers'

const setup = (removeAccountDirectory: AdminHarnessService['removeAccountDirectory']) => {
  const rows = new Map<string, AccountRecord>([
    ['cli', account('cli', 'codex_cli')],
    ['key', account('key', 'openai')]
  ])
  const steps: string[] = []
  const store: AdminAccountStore = {
    list: async () => [...rows.values()],
    find: async (id) => {
      const row = rows.get(id)
      return row === undefined ? null : row
    },
    findMany: async () => [],
    create: async () => Promise.reject(new Error('not used')),
    update: async (id, data) => {
      const row = rows.get(id)
      if (row === undefined) return null
      const next = { ...row, ...data }
      rows.set(id, next)
      steps.push(`enabled=${next.enabled}`)
      return next
    },
    remove: async (id) => {
      steps.push('row')
      return rows.delete(id)
    }
  }
  const app = createServer({
    admin: {
      accounts: store,
      harnesses: {
        ...defaultAdminHarnessService,
        cancelLoginSession: () => {
          steps.push('cancel')
          return true
        },
        removeAccountDirectory: async (vendor, id) => {
          steps.push('directory')
          await removeAccountDirectory(vendor, id)
        }
      },
      pool: {
        clearAccountCooldown: async () => undefined,
        evictAccount: () => {
          steps.push('evict')
        }
      }
    }
  })
  const remove = async (id: string): Promise<{ status: number; text: string }> => {
    const result = { status: 0, text: '' }
    await withEnv({ RIALTO_ADMIN_TOKEN: 'admin' }, async () => {
      const response = await app.request(`/api/accounts/${id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer admin' }
      })
      result.status = response.status
      result.text = await response.text()
    })
    return result
  }
  return { rows, steps, remove }
}

describe('DELETE /accounts/:id', () => {
  test('a sign-in that cannot be removed is reported, and the account kept to try again', async () => {
    const disk = { isBroken: true }
    const { rows, steps, remove } = setup(async () => {
      if (disk.isBroken) throw Object.assign(new Error('EACCES: /data/accounts/codex_cli/cli'), { code: 'EACCES' })
    })
    const failed = await remove('cli')
    expect(failed.status).toBe(500)
    expect(failed.text).toContain('could not be deleted')
    expect(failed.text).not.toContain('/data')
    expect(rows.get('cli')?.enabled).toBe(false)
    expect(steps).toEqual(['enabled=false', 'cancel', 'directory'])

    disk.isBroken = false
    expect((await remove('cli')).status).toBe(200)
    expect(rows.has('cli')).toBe(false)
    expect(steps.slice(3)).toEqual(['enabled=false', 'cancel', 'directory', 'row', 'evict'])
  })

  test('an API key account has no directory to remove', async () => {
    const { steps, remove } = setup(async () => undefined)
    expect((await remove('key')).status).toBe(200)
    expect(steps).toEqual(['row', 'evict'])
  })
})
