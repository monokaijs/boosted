import type { ProviderAccountResponse, ProviderLimitSnapshot, ProviderLimitWindow } from "@/features/agents/lib/api-client"
import { formatWindowDuration } from "@/lib/codex-usage"
import type { ProviderQuotaHistoryPoint } from "@/features/agents/components/session/provider-quota-context"

export type UsageWindow = { key: string; label: string; shortLabel: string; sort: number; window: ProviderLimitWindow }

export function usageWindows(snapshot: ProviderLimitSnapshot | null | undefined): UsageWindow[] {
  if (!snapshot) return []
  return ([snapshot.primary, snapshot.secondary] as const)
    .flatMap((window, index) => {
      if (!window) return []
      const minutes = window.windowDurationMins
      return [{
        key: minutes == null ? `slot-${index}` : `minutes-${minutes}`,
        label: formatWindowDuration(minutes),
        shortLabel: shortWindowLabel(minutes, index),
        sort: minutes ?? Number.MAX_SAFE_INTEGER + index,
        window: window as ProviderLimitWindow,
      }]
    })
    .sort((first, second) => first.sort - second.sort)
}

function shortWindowLabel(minutes: number | null | undefined, index: number) {
  if (minutes == null) return index === 0 ? "Short" : "Long"
  if (minutes % 1_440 === 0) return minutes === 10_080 ? "Weekly" : `${minutes / 1_440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

function usageLevel(used: number) {
  return used >= 80 ? "critical" : used >= 60 ? "warning" : "normal"
}

function formatReset(window: ProviderLimitWindow) {
  const resetsAt = window.resetsAt
  if (!resetsAt) return null
  const ms = resetsAt > 10_000_000_000 ? resetsAt : resetsAt * 1000
  const minutes = Math.round((ms - Date.now()) / 60_000)
  if (minutes <= 0) return "Resets soon"
  if (minutes < 60) return `Resets in ${minutes}m`
  if (minutes < 48 * 60) return `Resets in ${Math.round(minutes / 60)}h`
  return `Resets in ${Math.round(minutes / 1_440)}d`
}

/** Usage bars for one account. `compact` is the single-line form used in account cards. */
export function QuotaMeters({ account, windows, compact = false }: { account: ProviderAccountResponse; windows: UsageWindow[]; compact?: boolean }) {
  if (!windows.length) return null
  return (
    <div className="provider-meters" data-compact={compact || undefined} data-count={windows.length}>
      {windows.map((entry) => {
        const used = Math.max(0, Math.min(100, entry.window.usedPercent))
        const reset = compact ? null : formatReset(entry.window)
        return (
          <div className="provider-meter" key={entry.key}>
            <div className="provider-meter-label">
              <span>{compact ? entry.shortLabel : entry.label}</span>
              <b>{Math.round(used)}%{!compact && <small> used</small>}</b>
            </div>
            <div
              className="provider-meter-track"
              data-level={usageLevel(used)}
              role="progressbar"
              aria-label={`${account.displayName} ${entry.label} usage`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(used)}
            >
              <i style={{ width: `${used}%` }} />
            </div>
            {reset && <small className="provider-meter-reset">{reset}</small>}
          </div>
        )
      })}
    </div>
  )
}

export function QuotaTrend({ account, windows, history }: { account: ProviderAccountResponse; windows: UsageWindow[]; history: ProviderQuotaHistoryPoint[] }) {
  const width = 640
  const height = 112
  const plot = { left: 28, right: 628, top: 10, bottom: 84 }
  const samples = history.filter((point) => point.data[account.id]?.rateLimits).sort((first, second) => first.capturedAt - second.capturedAt)
  const end = samples.at(-1)?.capturedAt ?? Date.now()
  const start = end - 24 * 60 * 60_000
  const x = (capturedAt: number) => plot.left + (capturedAt - start) / (end - start) * (plot.right - plot.left)
  const y = (used: number) => plot.bottom - Math.max(0, Math.min(100, used)) / 100 * (plot.bottom - plot.top)
  const colors = ["var(--chat-accent)", "var(--success)"]
  const series = windows.map((window) => ({
    ...window,
    points: samples.flatMap((point) => {
      const match = usageWindows(point.data[account.id]?.rateLimits).find((candidate) => candidate.key === window.key)
      return match ? [{ capturedAt: point.capturedAt, used: match.window.usedPercent }] : []
    }),
  }))
  const hasTrend = series.some((item) => item.points.length > 1)
  return (
    <div className="provider-quota-trend">
      <div className="provider-quota-trend-header"><span>Last 24 hours</span><small>Recorded on this device</small></div>
      <div className="provider-quota-chart-wrap">
        <svg className="provider-quota-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${account.displayName} quota usage trend`}>
          <title>{account.displayName} quota usage trend</title>
          <desc>Quota percent used over the last 24 hours for each reported provider window.</desc>
          {[0, 50, 100].map((tick) => <g key={tick}><line className="provider-quota-grid" x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} /><text className="provider-quota-axis" x={plot.left - 5} y={y(tick) + 3} textAnchor="end">{tick}%</text></g>)}
          {series.map((item, index) => item.points.length > 1
            ? <polyline key={item.key} fill="none" stroke={colors[index % colors.length]} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={item.points.map((point) => `${x(point.capturedAt)},${y(point.used)}`).join(" ")} />
            : item.points.map((point) => <circle key={item.key} cx={x(point.capturedAt)} cy={y(point.used)} r="3.5" fill={colors[index % colors.length]} />))}
          <text className="provider-quota-axis" x={plot.left} y="104">24h ago</text>
          <text className="provider-quota-axis" x={plot.right} y="104" textAnchor="end">Now</text>
        </svg>
        {!hasTrend && <p className="provider-quota-chart-empty">Collecting trend data…</p>}
      </div>
      <div className="provider-quota-legend">{series.map((item, index) => <span key={item.key}><i style={{ background: colors[index % colors.length] }} />{item.label}</span>)}</div>
    </div>
  )
}
