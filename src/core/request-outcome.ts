/** How a logged request ended. Bundled into the browser: no server imports. */

/**
 * A request counts as an error when it ended in HTTP >= 400 or recorded a
 * midstream `errorCode`, excluding client cancellations (499).
 */
export const isErrorLog = ({ status, errorCode }: { status: number; errorCode: string | null }): boolean =>
  status !== 499 && (status >= 400 || errorCode !== null)
