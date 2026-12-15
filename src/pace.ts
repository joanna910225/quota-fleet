import type { PaceMode, PoolPaceSummary, QuotaWindow } from './protocol'

export function inferWindowMinutes(key: string, label: string, explicit?: number | null): number | null {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.round(explicit)
  }
  const hay = `${key} ${label}`.toLowerCase()
  if (hay.includes('5h') || hay.includes('5-hour') || hay.includes('session')) return 300
  if (hay.includes('week') || /\bwk\b/.test(hay)) return 10_080
  if (hay.includes('month') || /\bmo\b/.test(hay)) return 43_200
  if (hay.includes('24h') || hay.includes('day') || hay.includes('daily')) return 1440
  return null
}

export function classifyPaceMode(
  pace: number,
  remainingPercent: number,
  windowMinutes: number | null,
  minutesUntilReset: number | null,
  reserveFloor: number
): PaceMode {
  if (remainingPercent <= reserveFloor || pace < 0.85) return 'CONSERVE'
  if (remainingPercent < reserveFloor + 10) return 'BALANCED'
  if (
    pace >= 2.0 ||
    (windowMinutes !== null &&
      windowMinutes >= 10_080 &&
      minutesUntilReset !== null &&
      minutesUntilReset <= 720 &&
      remainingPercent >= reserveFloor + 15)
  ) {
    return 'HAMMER'
  }
  if (pace >= 1.25) return 'PUSH'
  return 'BALANCED'
}

export function enrichWindowPace(w: QuotaWindow, reserveFloor: number): QuotaWindow {
  const winMins = inferWindowMinutes(w.key, w.label, w.windowMinutes)
  if (typeof w.minutesUntilReset !== 'number' || !Number.isFinite(w.minutesUntilReset) || !winMins || winMins <= 0) {
    return { ...w, windowMinutes: winMins, pace: null, paceMode: null }
  }
  const remMins = Math.max(3, w.minutesUntilReset)
  const timeRemFrac = Math.min(1, Math.max(0.001, remMins / winMins))
  const quotaRemFrac = Math.min(1, Math.max(0, w.remainingPercent / 100))
  const rawPace = quotaRemFrac / timeRemFrac
  const pace = Math.min(99.9, Math.floor(rawPace * 100 + 0.5) / 100)
  const paceMode = classifyPaceMode(pace, w.remainingPercent, winMins, w.minutesUntilReset, reserveFloor)
  return { ...w, windowMinutes: winMins, pace, paceMode }
}

export function summarizePoolPace(poolWins: QuotaWindow[], reserveFloor: number): PoolPaceSummary | null {
  const paced = poolWins.filter((w) => typeof w.pace === 'number' && Boolean(w.paceMode))
  if (paced.length === 0) return null

  const conserveWins = paced.filter((w) => w.remainingPercent <= reserveFloor || w.paceMode === 'CONSERVE')
  if (conserveWins.length > 0) {
    const tightest = conserveWins.reduce((a, b) => (b.pace! < a.pace! ? b : a))
    return { pace: tightest.pace!, paceMode: 'CONSERVE' }
  }

  const sustained = paced.filter((w) => (w.windowMinutes ?? 0) >= 10_080)
  const candidates = sustained.length > 0 ? sustained : paced
  if (candidates.some((w) => w.pace! < 1.0)) {
    const pick = candidates.reduce((a, b) => (b.pace! < a.pace! ? b : a))
    return { pace: pick.pace!, paceMode: pick.paceMode! }
  }

  const surplus = candidates.filter((w) => w.paceMode === 'HAMMER' || w.paceMode === 'PUSH')
  if (surplus.length > 0) {
    const rank = (m: PaceMode) => (m === 'HAMMER' ? 3 : 2)
    const pick = surplus.reduce((a, b) => {
      const ra = rank(a.paceMode!)
      const rb = rank(b.paceMode!)
      if (rb !== ra) return rb > ra ? b : a
      return b.pace! > a.pace! ? b : a
    })
    return { pace: pick.pace!, paceMode: pick.paceMode! }
  }

  const pick = candidates.reduce((a, b) => (b.pace! < a.pace! ? b : a))
  return { pace: pick.pace!, paceMode: 'BALANCED' }
}

export function computeChannelPace(
  rawWindows: QuotaWindow[],
  reserveFloor: number
): {
  windows: QuotaWindow[]
  pace: number | null
  paceMode: PaceMode | null
  poolPaces: Record<string, PoolPaceSummary>
} {
  const windows = rawWindows.map((w) => enrichWindowPace(w, reserveFloor))
  const byPool = new Map<string, QuotaWindow[]>()
  const poolWorsts: Record<string, number> = {}
  for (const w of windows) {
    const pool = w.pool || 'default'
    const arr = byPool.get(pool) ?? []
    arr.push(w)
    byPool.set(pool, arr)
    poolWorsts[pool] = Math.max(poolWorsts[pool] ?? 0, w.usedPercent)
  }

  const poolPaces: Record<string, PoolPaceSummary> = {}
  for (const [pool, pwins] of byPool.entries()) {
    const summary = summarizePoolPace(pwins, reserveFloor)
    if (summary) poolPaces[pool] = summary
  }

  const maxAllowed = Math.max(5, 100 - reserveFloor)
  const allEntries = Object.entries(poolPaces)
  const routable = allEntries.filter(([pool]) => (poolWorsts[pool] ?? 0) < maxAllowed)
  const active = routable.length > 0 ? routable : allEntries
  if (active.length === 0) {
    return { windows, pace: null, paceMode: null, poolPaces }
  }

  const conserve = active.filter(([, info]) => info.paceMode === 'CONSERVE')
  if (conserve.length > 0) {
    const pick = conserve.reduce((a, b) => (b[1].pace < a[1].pace ? b : a))[1]
    return { windows, pace: pick.pace, paceMode: 'CONSERVE', poolPaces }
  }

  const surplus = active.filter(([, info]) => info.paceMode === 'HAMMER' || info.paceMode === 'PUSH')
  if (surplus.length > 0) {
    const rank = (m: PaceMode) => (m === 'HAMMER' ? 3 : 2)
    const pick = surplus.reduce((a, b) => {
      const ra = rank(a[1].paceMode)
      const rb = rank(b[1].paceMode)
      if (rb !== ra) return rb > ra ? b : a
      return b[1].pace > a[1].pace ? b : a
    })[1]
    return { windows, pace: pick.pace, paceMode: pick.paceMode, poolPaces }
  }

  const pick = active.reduce((a, b) => (b[1].pace < a[1].pace ? b : a))[1]
  return { windows, pace: pick.pace, paceMode: 'BALANCED', poolPaces }
}

export function formatPaceShort(pace: number): string {
  if (pace >= 10) return `${Math.round(pace)}x`
  const rounded = Math.floor(pace * 10 + 0.5) / 10
  return `${rounded.toFixed(1)}x`
}
