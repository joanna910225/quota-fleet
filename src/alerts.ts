import type { FleetState } from './protocol'

type Point = { at: number; left: number; reset: number | null }
export type AlertHistory = Record<string, { samples: Point[]; level: number }>

// Only sample completed probes. Re-rendering cached state must not change the slope.
export function sampleAlerts(state: FleetState, previous: AlertHistory = {}) {
  const history: AlertHistory = {}
  const notices: string[] = []
  const { reserveFloorPercent: floor, throttleWarnUsedPercent: warn } = state.policy
  const at = state.updatedAtMs
  for (const channel of state.channels) {
    if (!channel.authenticated || channel.statusError || state.policy.disabledProviders.includes(channel.id)) continue
    for (const w of channel.windows) {
      const key = JSON.stringify([channel.id, w.pool, w.key])
      const left = w.remainingPercent
      const reset = w.resetsAtMs
      const prior = previous[key]
      let samples = (prior?.samples || []).filter(p => at > p.at && at - p.at <= 15 * 60_000)
      const last = samples[samples.length - 1]
      // Some providers round “14 days” to whole days, moving the reported
      // timestamp forwards on every read. This is not a new billing window.
      const drift = w.minutesUntilReset != null && w.minutesUntilReset >= 1440 ? 86_400_000 : 120_000
      if (last && (left > last.left || (last.reset !== null && last.reset <= at) ||
          (last.reset !== null && reset !== null && Math.abs(last.reset - reset) > drift))) samples = []
      const start = samples[0]
      delete w.runwayMinutes
      if (start && left > 0 && start.left > left && at - start.at >= 120_000) {
        const minutes = Math.ceil(left * (at - start.at) / (start.left - left) / 60_000)
        if (w.minutesUntilReset == null || minutes < w.minutesUntilReset) w.runwayMinutes = minutes
      }
      const urgent = w.runwayMinutes != null && w.runwayMinutes <= 15
      const level = left === 0 ? 4 : left <= floor ? 3 : urgent || left <= floor + 10 ? 2 : left <= 100 - warn ? 1 : 0
      if (level && level > (start ? prior.level : 0)) {
        const action = ['', '降低推理强度和并发', '保存进度，准备交接', '建议换池', '额度已耗尽'][level]
        const eta = urgent ? ` · 预计约 ${w.runwayMinutes} 分钟耗尽` : ''
        notices.push(`${channel.shortLabel} ${w.label} 剩 ${left}%${eta} · ${action}`)
      }
      samples.push({ at, left, reset })
      history[key] = { samples: samples.slice(-60), level }
    }
  }
  return { history, notices }
}
