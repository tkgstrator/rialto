import { expect, test } from 'bun:test'
import { bareModelName } from '@/core/model-name'
import { isApiKeyVendor, isCliVendor, VENDORS } from '@/core/vendors'
import { Vendor } from '@/generated/prisma/client'

test('the shared list is the one in the database, in the same order', () => {
  expect([...VENDORS]).toEqual(Object.values(Vendor))
})

test('every vendor takes exactly one kind of account', () => {
  for (const vendor of VENDORS) expect(isApiKeyVendor(vendor)).toBe(!isCliVendor(vendor))
})

test('bareModelName', () => {
  expect(bareModelName('models/gemini-2.5-pro')).toBe('gemini-2.5-pro')
  expect(bareModelName('openai/gpt-5')).toBe('openai/gpt-5')
  // Nothing is left to call it by, so it stays recognizably wrong.
  expect(bareModelName('models/')).toBe('models/')
})
