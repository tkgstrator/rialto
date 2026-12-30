import { cn } from 'cn'
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import type { Overview } from '@/app/api-client'
import { cellClass, DataTable, formatCompact, formatCost, formatNumber, formatTime, numericClass } from '@/app/layout'
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent
} from '@/components/ui/chart'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import dayjs from '@/lib/dayjs'

// Blue, orange, aqua: colour-vision safe in this order, stepped per theme.
const BLUE = { light: '#257de0', dark: '#338ced' }
const CHART_CONFIG = {
  promptTokens: { label: 'Input', theme: BLUE },
  replyTokens: { label: 'Output', theme: { light: '#f47230', dark: '#e76624' } },
  cachedTokens: { label: 'Cache', theme: { light: '#00b894', dark: '#00a888' } },
  requests: { label: 'Requests', theme: BLUE }
} satisfies ChartConfig

const toPoints = (overview: Overview) =>
  overview.series.map((point) => ({
    label: dayjs(point.start).format(overview.bucket === 'hour' ? 'HH:mm' : 'MMM D'),
    start: point.start,
    promptTokens: point.inputTokens,
    replyTokens: point.outputTokens,
    cachedTokens: point.cacheReadTokens + point.cacheWriteTokens,
    requests: point.requests
  }))

type Point = ReturnType<typeof toPoints>[number]

// Shared margins, stroke, and tick styling keep both charts aligned and AA-readable.
const CHART_MARGIN = { top: 8, right: 8, left: 0, bottom: 0 } as const
const barProps = { maxBarSize: 24, stroke: 'var(--card)', strokeWidth: 1, isAnimationActive: false } as const
const axisProps = { tickLine: false, axisLine: false, tick: { fill: 'var(--muted-foreground)' } } as const
const chartContainerClass =
  'aspect-auto h-56 w-full [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-axis-tick-value]:fill-muted-foreground'

function TokenChart({ points }: { points: Point[] }) {
  return (
    <ChartContainer config={CHART_CONFIG} className={chartContainerClass} aria-label='Tokens over time'>
      <BarChart data={points} margin={CHART_MARGIN}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey='label' minTickGap={24} {...axisProps} />
        <YAxis width={48} tickFormatter={formatCompact} {...axisProps} />
        <ChartTooltip itemSorter={() => 0} content={<ChartTooltipContent />} />
        <ChartLegend itemSorter={() => 0} content={<ChartLegendContent />} />
        <Bar dataKey='promptTokens' stackId='tokens' fill='var(--color-promptTokens)' {...barProps} />
        <Bar dataKey='replyTokens' stackId='tokens' fill='var(--color-replyTokens)' {...barProps} />
        <Bar
          dataKey='cachedTokens'
          stackId='tokens'
          fill='var(--color-cachedTokens)'
          radius={[4, 4, 0, 0]}
          {...barProps}
        />
      </BarChart>
    </ChartContainer>
  )
}

function RequestChart({ points }: { points: Point[] }) {
  return (
    <ChartContainer config={CHART_CONFIG} className={chartContainerClass} aria-label='Requests over time'>
      <BarChart data={points} margin={CHART_MARGIN}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey='label' minTickGap={24} {...axisProps} />
        <YAxis width={48} allowDecimals={false} tickFormatter={formatCompact} {...axisProps} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend itemSorter={() => 0} content={<ChartLegendContent />} />
        <Bar dataKey='requests' fill='var(--color-requests)' radius={[4, 4, 0, 0]} {...barProps} />
      </BarChart>
    </ChartContainer>
  )
}

const SERIES_COLUMNS = [
  { label: 'Start' },
  { label: 'Requests', numeric: true },
  { label: 'Input', numeric: true },
  { label: 'Output', numeric: true },
  { label: 'Cache', numeric: true }
]

export function Traffic({ overview }: { overview: Overview }) {
  const points = toPoints(overview)
  return (
    <Tabs defaultValue='chart' className='gap-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='text-base font-medium'>Traffic</h2>
        <TabsList aria-label='Traffic view'>
          <TabsTrigger value='chart'>Chart</TabsTrigger>
          <TabsTrigger value='table'>Table</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value='chart' className='grid gap-4 lg:grid-cols-2'>
        <figure className='flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-4'>
          <figcaption className='text-xs font-medium text-muted-foreground'>Tokens</figcaption>
          <TokenChart points={points} />
        </figure>
        <figure className='flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-4'>
          <figcaption className='text-xs font-medium text-muted-foreground'>Requests</figcaption>
          <RequestChart points={points} />
        </figure>
      </TabsContent>
      <TabsContent value='table'>
        <DataTable label='Traffic over time' columns={SERIES_COLUMNS}>
          {points.map((point) => (
            <tr key={point.start}>
              <td className={cellClass}>{formatTime(point.start)}</td>
              <td className={numericClass}>{formatNumber(point.requests)}</td>
              <td className={numericClass}>{formatNumber(point.promptTokens)}</td>
              <td className={numericClass}>{formatNumber(point.replyTokens)}</td>
              <td className={numericClass}>{formatNumber(point.cachedTokens)}</td>
            </tr>
          ))}
        </DataTable>
      </TabsContent>
    </Tabs>
  )
}

const MODEL_COLUMNS = [
  { label: 'Model' },
  { label: 'Requests', numeric: true },
  { label: 'Errors', numeric: true },
  { label: 'Input', numeric: true },
  { label: 'Output', numeric: true },
  { label: 'Cache', numeric: true },
  { label: 'Cost', numeric: true }
]

export function ModelBreakdown({ models }: { models: Overview['models'] }) {
  return (
    <div className='flex flex-col gap-3'>
      <h2 className='text-base font-medium'>By model</h2>
      <div className='hidden md:block'>
        <DataTable label='Usage by model' columns={MODEL_COLUMNS}>
          {models.map((row) => (
            <tr key={row.model}>
              <td className={cn(cellClass, 'font-mono text-xs')}>{row.model}</td>
              <td className={numericClass}>{formatNumber(row.requests)}</td>
              <td className={numericClass}>{formatNumber(row.errors)}</td>
              <td className={numericClass}>{formatCompact(row.inputTokens)}</td>
              <td className={numericClass}>{formatCompact(row.outputTokens)}</td>
              <td className={numericClass}>{formatCompact(row.cacheReadTokens + row.cacheWriteTokens)}</td>
              <td className={numericClass}>{formatCost(row.costUsd)}</td>
            </tr>
          ))}
        </DataTable>
      </div>
      <section aria-label='Usage by model' className='md:hidden'>
        <ul className='divide-y rounded-lg border bg-card'>
          {models.map((row) => (
            <li key={row.model} className='flex flex-col gap-2.5 p-4'>
              <div className='flex items-baseline justify-between gap-2'>
                <span className='min-w-0 truncate font-mono text-xs font-medium'>{row.model}</span>
                <span className='shrink-0 text-xs font-medium tabular-nums'>{formatCost(row.costUsd)}</span>
              </div>
              <dl className='grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs'>
                <div>
                  <dt className='text-muted-foreground'>Requests · Errors</dt>
                  <dd className='tabular-nums'>
                    {formatNumber(row.requests)} · {formatNumber(row.errors)}
                  </dd>
                </div>
                <div>
                  <dt className='text-muted-foreground'>Tokens (in / out / cache)</dt>
                  <dd className='tabular-nums'>
                    {formatCompact(row.inputTokens)} / {formatCompact(row.outputTokens)} /{' '}
                    {formatCompact(row.cacheReadTokens + row.cacheWriteTokens)}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
