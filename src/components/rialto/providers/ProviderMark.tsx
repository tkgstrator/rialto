import { ServerIcon, SquarePlusIcon } from 'lucide-react'
import { apiKeyProviderBaseName } from '@/shared/api-key-provider-id'
import { apiKeyVendorName } from '@/shared/custom-provider'

const files = new Map([
  ['antigravity', 'antigravity.svg'],
  ['openai', 'openai.svg'],
  ['anthropic', 'claude-color.svg'],
  ['gemini-cli', 'gemini-color.svg'],
  ['google', 'google-color.svg'],
  ['deepseek', 'deepseek-color.svg'],
  ['minimax', 'minimax-color.svg'],
  ['mistral', 'mistral-color.svg'],
  ['moonshot-ai', 'moonshot.svg'],
  ['qwen', 'qwen-color.svg'],
  ['xai', 'xai.svg'],
  ['groq', 'groq.svg'],
  ['openrouter', 'openrouter-color.svg']
])

const monochrome = new Set(['openai', 'moonshot-ai', 'xai', 'groq'])

export function ProviderMark({ provider, label = provider }: { provider: string; label?: string }) {
  const name = provider.toLowerCase()
  const vendor = apiKeyVendorName(name)
  if (
    /^opencode(?:-zen|-go|-console)?$/.test(apiKeyProviderBaseName(name)) ||
    /^opencode(?: (?:zen|go|console))?$/i.test(label)
  ) {
    return (
      <span aria-hidden className='inline-flex size-4 shrink-0'>
        <img
          alt=''
          src='/provider-icons/opencode-light.svg'
          width={16}
          height={16}
          className='size-full object-contain dark:hidden'
        />
        <img
          alt=''
          src='/provider-icons/opencode-dark.svg'
          width={16}
          height={16}
          className='hidden size-full object-contain dark:block'
        />
      </span>
    )
  }
  const antigravity = /^(?:google-)?antigravity(?:-|$)/.test(vendor) || /^(?:google )?antigravity$/i.test(label)
  let brand = vendor
  if (antigravity) brand = 'antigravity'
  else if (vendor === 'claude-code' || vendor.startsWith('claude-code-')) brand = 'anthropic'
  else if (vendor === 'codex' || vendor.startsWith('codex-')) brand = 'openai'
  const file = files.get(brand)
  if (vendor === 'custom') return <SquarePlusIcon aria-hidden className='size-4 shrink-0 text-muted-foreground' />
  if (file === undefined) return <ServerIcon aria-hidden className='size-4 shrink-0 text-muted-foreground' />

  const src = `/provider-icons/${file}`
  if (monochrome.has(brand)) {
    return (
      <span
        aria-hidden
        className='size-4 shrink-0 bg-current [mask-size:contain] [mask-repeat:no-repeat]'
        style={{ maskImage: `url(${src})` }}
      />
    )
  }
  return <img alt='' aria-hidden src={src} width={16} height={16} className='size-4 shrink-0 object-contain' />
}
