/** Run `body` with some environment variables changed, then restore them. */
export const withEnv = async (
  changes: Record<string, string | undefined>,
  body: () => unknown | Promise<unknown>
): Promise<void> => {
  const saved = Object.keys(changes).map((name) => [name, process.env[name]] as const)
  const apply = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  for (const [name, value] of Object.entries(changes)) apply(name, value)
  try {
    await body()
  } finally {
    for (const [name, value] of saved) apply(name, value)
  }
}
