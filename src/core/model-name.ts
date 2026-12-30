/** Gemini SDKs write "models/<name>" where the others write the bare name. */
export const bareModelName = (model: string): string => {
  const stripped = model.replace(/^models\//, '')
  return stripped.length === 0 ? model : stripped
}
