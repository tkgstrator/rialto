import { describe, expect, test } from 'bun:test'
import { assertSafeTestDatabaseUrl } from '../../e2e/db-guard'

describe('assertSafeTestDatabaseUrl', () => {
  const testUrl = 'postgres://rialto_test@localhost:5432/rialto_test'

  test('accepts distinct test database target', () => {
    expect(assertSafeTestDatabaseUrl(testUrl, 'postgres://postgres@localhost:5432/rialto')).toBe('rialto_test')
    expect(assertSafeTestDatabaseUrl(testUrl)).toBe('rialto_test')
  })

  test('rejects non-test database names such as contest or rialto', () => {
    expect(() => assertSafeTestDatabaseUrl('postgres://postgres@localhost:5432/contest')).toThrow(/non-test database/)
    expect(() => assertSafeTestDatabaseUrl('postgres://postgres@localhost:5432/rialto')).toThrow(/non-test database/)
  })

  test('rejects omitted dev database defaulting to username matching test DB', () => {
    expect(() => assertSafeTestDatabaseUrl(testUrl, 'postgres://rialto_test@localhost/')).toThrow(
      /same database target/
    )
  })

  test('rejects leading-zero port query override resolving to same target', () => {
    expect(() => assertSafeTestDatabaseUrl(testUrl, 'postgres://rialto_test@localhost/rialto_test?port=05432')).toThrow(
      /same database target/
    )
  })

  test('rejects loopback host aliases and query-only differences', () => {
    expect(() =>
      assertSafeTestDatabaseUrl(testUrl, 'postgres://rialto_test@127.0.0.1:5432/rialto_test?sslmode=disable')
    ).toThrow(/same database target/)
    expect(() => assertSafeTestDatabaseUrl(testUrl, 'postgres://rialto_test@[::1]/rialto_test')).toThrow(
      /same database target/
    )
  })

  test('fails closed when DATABASE_URL target identity cannot be established', () => {
    expect(() => assertSafeTestDatabaseUrl(testUrl, 'postgres://localhost/')).toThrow(/Cannot establish DATABASE_URL/)
  })
})
