import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { recoveryPools } from './protocol'
import { notify, startGuard } from './guard'
import { sampleAlerts, type AlertHistory } from './alerts'
import { computeChannelPace, formatPaceShort } from './pace'
import type { CapacityTier, ChannelState, CustomCliInput, FleetPolicy, FleetState, StatusBarTone, TripEntry } from './protocol'

const STORAGE_STATE_KEY = 'fleetState'
const STORAGE_MOCK_KEY = 'mockFleetState'
const POLL_INTERVAL_MS = 180_000

let policyRefresh: ReturnType<typeof setTimeout> | null = null
let stopGuard: (() => void) | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let eventDebounceTimer: ReturnType<typeof setTimeout> | null = null
let inFlightProbe: Promise<FleetState> | null = null
let mutationQueue: Promise<void> = Promise.resolve()

function defaultEmptyState(): FleetState {
  return {
    schemaVersion: 1,
    updatedAtMs: Date.now(),
    probeError: null,
    policy: {
      version: 1,
      reserveFloorPercent: 20,
      throttleWarnUsedPercent: 50,
      nearResetMinutes: 30,
      disabledProviders: [],
      trippedProviders: {},
      channelTiers: {},
      notes: {}
    },
    statusBar: {
      text: 'Quota Fleet',
      tone: 'neutral',
      tooltip: 'Click to inspect live AI subscription quotas & models'
    },
    activeCount: 0,
    channels: []
  }
}

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(operation, operation)
  mutationQueue = result.then(() => undefined, () => undefined)
  return result
}

function shortTooltipWindowLabel(raw: string): string {
  return raw
    .replace(/^5h (Session|Window)$/i, '5h')
    .replace(/^Weekly$/i, 'Wk')
    .replace(/^Monthly( Plan)?$/i, 'Mo')
    .replace(/^Gemini 5h$/i, 'Gem5h')
    .replace(/^Gemini Weekly$/i, 'GemWk')
    .replace(/^Claude\/3P 5h$/i, '3P5h')
    .replace(/^Claude\/3P Weekly$/i, '3PWk')
}

function clampTooltip(raw: string, maxLen = 250): string {
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`
}

function sanitizeTiers(raw: Record<string, CapacityTier> | undefined): Record<string, CapacityTier> {
  const out: Record<string, CapacityTier> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [pid, val] of Object.entries(raw)) {
    if (val === 'abundant' || val === 'standard' || val === 'scarce') {
      out[pid] = val
    }
  }
  return out
}

function sanitizeTripped(raw: Record<string, TripEntry> | undefined, nowMs: number): Record<string, TripEntry> {
  const active: Record<string, TripEntry> = {}
  if (!raw || typeof raw !== 'object') return active
  for (const [pid, info] of Object.entries(raw)) {
    if (info && typeof info.untilMs === 'number' && info.untilMs > nowMs) {
      active[pid] = {
        untilMs: info.untilMs,
        reason: info.reason || 'Rate limit cooldown'
      }
    }
  }
  return active
}

function markProbeFailure(base: FleetState, error: unknown): FleetState {
  const message = error instanceof Error ? error.message : String(error)
  const channels = base.channels.map((channel) =>
    channel.authenticated
      ? {
          ...channel,
          enabledForOrchestration: false,
          watermark: 'UNKNOWN_QUOTA' as const,
          recommendation: 'Latest quota probe failed; excluded from orchestration until telemetry is refreshed.'
        }
      : channel
  )
  return {
    ...base,
    probeError: `Latest quota probe failed: ${message}`,
    channels,
    statusBar: {
      text: 'Quota: telemetry unavailable',
      tone: 'warning',
      tooltip: 'Latest quota probe failed; open Quota Fleet for details.'
    }
  }
}

function recomputeDerivedState(base: FleetState): FleetState {
  const nowMs = Date.now()
  if (base.probeError) {
    return {
      ...base,
      channels: base.channels.map((channel) =>
        channel.authenticated
          ? {
              ...channel,
              enabledForOrchestration: false,
              watermark: 'UNKNOWN_QUOTA' as const,
              recommendation: 'Latest quota probe failed; excluded from orchestration until telemetry is refreshed.'
            }
          : { ...channel, enabledForOrchestration: false }
      ),
      activeCount: base.channels.filter((channel) => channel.authenticated).length,
      statusBar: {
        text: 'Quota: telemetry unavailable',
        tone: 'warning',
        tooltip: 'Latest quota probe failed; open Quota Fleet for details.'
      }
    }
  }

  const trippedMap = sanitizeTripped(base.policy.trippedProviders, nowMs)
  const tierMap = sanitizeTiers(base.policy.channelTiers)
  const policy: FleetPolicy = {
    ...base.policy,
    trippedProviders: trippedMap,
    channelTiers: tierMap
  }
  const disabledSet = new Set(policy.disabledProviders)
  const reserveFloor = policy.reserveFloorPercent
  const warnUsed = policy.throttleWarnUsedPercent
  const nearResetMin = policy.nearResetMinutes
  const maxAllowed = Math.max(5, 100 - reserveFloor)

  const channels: ChannelState[] = base.channels.map((ch) => {
    const tier: CapacityTier = tierMap[ch.id] || ch.tier || 'standard'
    const { windows, pace, paceMode, poolPaces } = computeChannelPace(ch.windows, reserveFloor)
    const baseCh: ChannelState = { ...ch, tier, windows, pace, paceMode, poolPaces }
    const enabled = !disabledSet.has(ch.id)
    if (!ch.authenticated) {
      return {
        ...baseCh,
        enabledForOrchestration: false,
        watermark: 'INACTIVE',
        recommendation: 'Not signed in or credentials unavailable.'
      }
    }
    if (!enabled) {
      return {
        ...baseCh,
        enabledForOrchestration: false,
        watermark: 'DISABLED',
        recommendation: 'Paused by user policy toggle; excluded from orchestration.'
      }
    }
    const tripInfo = trippedMap[ch.id]
    if (tripInfo) {
      const mins = Math.max(1, Math.ceil((tripInfo.untilMs - nowMs) / 60_000))
      return {
        ...baseCh,
        enabledForOrchestration: false,
        watermark: 'RED_RESERVED',
        recommendation: `Circuit breaker tripped (${tripInfo.reason}) — cooling down for ${mins}m.`
      }
    }
    if (windows.length === 0) {
      const quotaExpected = ch.quotaExpected ?? true
      if (quotaExpected) {
        return {
          ...baseCh,
          enabledForOrchestration: false,
          watermark: 'UNKNOWN_QUOTA',
          recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.'
        }
      }
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'UNMETERED',
        recommendation: 'Authenticated CLI without % telemetry — eligible per channel toggle (auto-trips on rate limit).'
      }
    }

    const poolWorsts: Record<string, number> = {}
    for (const w of windows) {
      const pool = w.pool || 'default'
      poolWorsts[pool] = Math.max(poolWorsts[pool] ?? 0, w.usedPercent)
    }
    const poolEntries = Object.entries(poolWorsts)
    const worstUsed = Math.max(...poolEntries.map(([, u]) => u))

    if (poolEntries.every(([, u]) => u >= maxAllowed)) {
      return {
        ...baseCh,
        enabledForOrchestration: false,
        watermark: 'RED_RESERVED',
        recommendation: `Protected reserve reached (${worstUsed}% used, floor ${reserveFloor}% left). Reroute tasks.`
      }
    }

    if (poolEntries.some(([, u]) => u >= maxAllowed)) {
      const healthy = poolEntries.filter(([, u]) => u < maxAllowed).map(([p, u]) => `${p} (${100 - u}% left)`)
      const exhausted = poolEntries.filter(([, u]) => u >= maxAllowed).map(([p, u]) => `${p} (${100 - u}% left)`)
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'AMBER_THROTTLE',
        recommendation: `Sub-pool reserve reached on ${exhausted.join(', ')} — route only to healthy sub-pool: ${healthy.join(', ')}.`
      }
    }

    const harvestWin = windows.find(
      (w) =>
        w.minutesUntilReset !== null &&
        w.minutesUntilReset <= nearResetMin &&
        w.usedPercent < maxAllowed &&
        (poolWorsts[w.pool || 'default'] ?? 0) < maxAllowed
    )
    if (harvestWin) {
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'HARVEST_SOON',
        recommendation: `${harvestWin.label} resets in ${harvestWin.minutesUntilReset}m (${harvestWin.remainingPercent}% left) — prioritize before reset!`
      }
    }

    const poolPaceValues = Object.values(poolPaces)
    const paceWaivesWarn =
      poolPaceValues.length > 0 &&
      poolPaceValues.every((info) => info.paceMode === 'HAMMER' || info.paceMode === 'PUSH')
    if (worstUsed >= warnUsed && !paceWaivesWarn) {
      const paceHint = pace !== null && paceMode ? ` (pace ${pace.toFixed(2)}x ${paceMode})` : ''
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'AMBER_THROTTLE',
        recommendation: `Moderate usage (${worstUsed}% used${paceHint}). Reserve for Approve/Reject gates or lighter models.`
      }
    }

    const remPct = 100 - worstUsed
    if (pace !== null && paceMode === 'HAMMER') {
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'GREEN',
        recommendation: `Surplus pace (${pace.toFixed(2)}x HAMMER, ${remPct}% remaining) — prioritize heavy tasks & high/max effort before reset.`
      }
    }
    if (pace !== null && paceMode === 'PUSH') {
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'GREEN',
        recommendation: `Ahead of pace (${pace.toFixed(2)}x PUSH, ${remPct}% remaining) — surplus headroom for flagship & high effort.`
      }
    }
    if (pace !== null && paceMode === 'CONSERVE') {
      return {
        ...baseCh,
        enabledForOrchestration: true,
        watermark: 'GREEN',
        recommendation: `Fast burn (${pace.toFixed(2)}x CONSERVE, ${remPct}% remaining) — burning ahead of clock; step down effort or concurrency.`
      }
    }

    return {
      ...baseCh,
      enabledForOrchestration: true,
      watermark: 'GREEN',
      recommendation: `Plenty of headroom (${remPct}% remaining). Full flagship & high effort available.`
    }
  })

  const active = channels.filter((c) => c.authenticated)
  const parts: string[] = []
  let tone: StatusBarTone = 'success'

  for (const c of active) {
    if (disabledSet.has(c.id)) continue
    if (trippedMap[c.id]) {
      parts.push(`${c.shortLabel} !`)
    } else if (c.windows.length > 0) {
      const minRem = Math.min(...c.windows.map((w) => w.remainingPercent))
      parts.push(`${c.shortLabel} ${minRem}%`)
    } else if (c.watermark === 'UNMETERED') {
      parts.push(`${c.shortLabel} ✓`)
    } else {
      parts.push(`${c.shortLabel} ?`)
    }

    if (c.watermark === 'RED_RESERVED') tone = 'danger'
    else if ((c.watermark === 'AMBER_THROTTLE' || c.watermark === 'UNKNOWN_QUOTA') && tone !== 'danger') tone = 'warning'
  }

  const text = parts.length > 0 ? parts.slice(0, 4).join(' · ') : 'Quota: Paused / None'
  if (parts.length === 0) tone = 'neutral'

  const tooltip = clampTooltip(
    active
      .map((c) => {
        if (trippedMap[c.id]) return `${c.shortLabel}: Cooldown`
        if (c.windows.length > 0) {
          const paceTag =
            typeof c.pace === 'number' && c.paceMode
              ? ` (${formatPaceShort(c.pace)}${c.paceMode !== 'BALANCED' ? ` ${c.paceMode}` : ''})`
              : ''
          const wins = c.windows.map((w) => `${shortTooltipWindowLabel(w.label)} ${w.remainingPercent}%`).join(', ')
          return `${c.shortLabel}: ${wins}${paceTag}`
        }
        if (c.watermark === 'UNMETERED') return `${c.shortLabel}: Ready`
        if (c.watermark === 'UNKNOWN_QUOTA') return `${c.shortLabel}: Quota telemetry unavailable`
        return `${c.shortLabel}: Paused`
      })
      .join(' | ') || 'Click to inspect AI provider quotas'
  )

  return {
    ...base,
    updatedAtMs: nowMs,
    probeError: null,
    policy,
    channels,
    activeCount: active.length,
    statusBar: { text, tone, tooltip }
  }
}

async function atomicWriteJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  await rename(tmp, filePath)
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

async function resolveProbeScript(): Promise<string | null> {
  const candidates: string[] = []
  try {
    const workerDir = dirname(fileURLToPath(import.meta.url))
    candidates.push(join(workerDir, '..', 'skill', 'scripts', 'probe-fleet.py'))
  } catch {
    // Ignore if import.meta.url is virtual in a test harness
  }
  candidates.push(join(homedir(), '.agents', 'skills', 'quota-aware-orchestrator', 'scripts', 'probe-fleet.py'))
  for (const p of candidates) {
    try {
      await access(p)
      return p
    } catch {
      // try next
    }
  }
  return null
}

function runExecFile(bin: string, args: string[], timeout = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = stderr.trim() || stdout.trim()
        if (detail) err.message = `${err.message}: ${detail}`
        reject(err)
        return
      }
      resolve(stdout)
    })
  })
}

async function pushStatusBar(orca: OrcaWorkerApi, state: FleetState): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    await orca.host.call('statusBar.update', {
      id: 'fleet-pill',
      text: state.statusBar.text,
      tone: state.statusBar.tone,
      tooltip: state.statusBar.tooltip,
      visible: true
    })
  } catch (err) {
    orca.log(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function loadCurrentState(orca: OrcaWorkerApi): Promise<FleetState> {
  const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
  if (mocked && typeof mocked === 'object') {
    return mocked as unknown as FleetState
  }
  const stored = await orca.storage.get(STORAGE_STATE_KEY)
  if (stored && typeof stored === 'object') {
    return stored as unknown as FleetState
  }
  return defaultEmptyState()
}

async function saveAndBroadcast(orca: OrcaWorkerApi, state: FleetState, isMock: boolean): Promise<FleetState> {
  const key = isMock ? STORAGE_MOCK_KEY : STORAGE_STATE_KEY
  await orca.storage.set(key, state as unknown as import('orca/host').JsonValue)
  await pushStatusBar(orca, state)
  orca.panels.post('fleet.changed', state)
  return state
}

async function refreshLiveFleet(orca: OrcaWorkerApi, forceModels = false, refreshUsage = false): Promise<FleetState> {
  const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
  if (mocked && typeof mocked === 'object') {
    const next = recomputeDerivedState(mocked as unknown as FleetState)
    return saveAndBroadcast(orca, next, true)
  }

  while (inFlightProbe) {
    if (!forceModels && !refreshUsage) return inFlightProbe
    try {
      await inFlightProbe
    } catch {
      // ignore prior failure before starting explicit forced refresh
    }
  }

  let run: Promise<FleetState> | null = null
  run = (async (): Promise<FleetState> => {
    const script = await resolveProbeScript()
    if (!script) {
      const fallback = markProbeFailure(await loadCurrentState(orca), new Error('probe-fleet.py was not found'))
      return saveAndBroadcast(orca, fallback, false)
    }
    try {
      const args = [script, '--json']
      if (forceModels) {
        args.push('--force-models', '--refresh-usage')
      } else if (refreshUsage) {
        args.push('--quick', '--refresh-usage')
      } else {
        args.push('--quick')
      }
      const stdout = await runExecFile('python3', args, 90_000)
      const parsed = recomputeDerivedState(JSON.parse(stdout) as FleetState)
      try {
        const previous = await orca.storage.get('quotaSamples') as unknown as AlertHistory | null
        const { notices, history } = sampleAlerts(parsed, previous || {})
        await orca.storage.set('quotaSamples', history as unknown as import('orca/host').JsonValue)
        if (notices.length) await notify(orca, notices.join('\n'))
      } catch {
        orca.log('Quota warning samples unavailable')
      }
      return await saveAndBroadcast(orca, parsed, false)
    } catch (err) {
      orca.log(`probe-fleet failed: ${err instanceof Error ? err.message : String(err)}`)
      const fallback = markProbeFailure(await loadCurrentState(orca), err)
      return saveAndBroadcast(orca, fallback, false)
    } finally {
      if (inFlightProbe === run) {
        inFlightProbe = null
      }
    }
  })()

  inFlightProbe = run
  return run
}

async function openQuotaPanel(orca: OrcaWorkerApi): Promise<void> {
  const orcaBins = ['/Applications/Orca.app/Contents/Resources/bin/orca', 'orca']
  for (const bin of orcaBins) {
    for (const pluginKey of ['local.quota-fleet', 'joanna910225.quota-fleet']) {
      try {
        await runExecFile(bin, ['plugin', 'open', pluginKey, '--panel', 'quota-fleet', '--json'], 5000)
        return
      } catch {
        // try next candidate
      }
    }
  }
  if (orca.host.has('commands.run')) {
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
    } catch {
      // ignore if workspace:write not granted
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const userConfigDir = join(homedir(), '.config', 'quota-fleet')
  const userPolicyFile = join(userConfigDir, 'user-policy.json')
  const userProvidersFile = join(userConfigDir, 'user-providers.json')

  const guard = startGuard(orca, async (input) => {
    const probe = await resolveProbeScript()
    if (!probe) throw new Error('找不到守护脚本')
    try {
      return await runExecFile('python3', [join(dirname(probe), 'recovery.py'), JSON.stringify(input)], 115_000)
    } catch {
      throw new Error('守护执行超时或不可用，请核对原工作区，勿重复启动')
    }
  }, async () => (await readJsonFile<FleetPolicy | null>(userPolicyFile, null))?.globalAutoGuard === true)
  stopGuard = guard

  orca.panels.handle('fleet.get', async (input) => {
    const forceModels = Boolean(input?.forceModels)
    const wantRefresh = Boolean(input?.refresh || forceModels)
    if (wantRefresh) {
      return refreshLiveFleet(orca, forceModels, true)
    }
    const existing = recomputeDerivedState(await loadCurrentState(orca))
    if (existing.channels.length > 0) {
      const isMock = Boolean(await orca.storage.get(STORAGE_MOCK_KEY))
      return saveAndBroadcast(orca, existing, isMock)
    }
    return refreshLiveFleet(orca, false, false)
  })

  orca.panels.handle('fleet.toggleChannel', ({ providerId, enabled }) =>
    enqueueMutation(async () => {
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      const current = await loadCurrentState(orca)
      const disabled = new Set(current.policy.disabledProviders)
      if (enabled) disabled.delete(providerId)
      else disabled.add(providerId)

      const updatedPolicy: FleetPolicy = {
        ...current.policy,
        disabledProviders: Array.from(disabled)
      }

      if (mocked && typeof mocked === 'object') {
        const next = recomputeDerivedState({ ...current, policy: updatedPolicy })
        return saveAndBroadcast(orca, next, true)
      }

      const diskPolicy = await readJsonFile<Record<string, unknown>>(userPolicyFile, { version: 1 })
      diskPolicy.version = 1
      diskPolicy.disabledProviders = updatedPolicy.disabledProviders
      await atomicWriteJsonFile(userPolicyFile, diskPolicy)
      const mergedPolicy: FleetPolicy = {
        ...updatedPolicy,
        trippedProviders: sanitizeTripped(
          (diskPolicy.trippedProviders as Record<string, TripEntry> | undefined) ?? current.policy.trippedProviders,
          Date.now()
        )
      }
      const optimistic = recomputeDerivedState({ ...current, policy: mergedPolicy })
      return saveAndBroadcast(orca, optimistic, false)
    })
  )

  orca.panels.handle('fleet.setChannelTier', ({ providerId, tier }) =>
    enqueueMutation(async () => {
      const validTier: CapacityTier =
        tier === 'abundant' || tier === 'scarce' || tier === 'standard' ? tier : 'standard'
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      const current = await loadCurrentState(orca)
      const nextTiers: Record<string, CapacityTier> = {
        ...sanitizeTiers(current.policy.channelTiers),
        [providerId]: validTier
      }
      const updatedPolicy: FleetPolicy = {
        ...current.policy,
        channelTiers: nextTiers
      }

      if (mocked && typeof mocked === 'object') {
        const next = recomputeDerivedState({ ...current, policy: updatedPolicy })
        return saveAndBroadcast(orca, next, true)
      }

      const diskPolicy = await readJsonFile<Record<string, unknown>>(userPolicyFile, { version: 1 })
      const diskTiers = {
        ...sanitizeTiers(diskPolicy.channelTiers as Record<string, CapacityTier> | undefined),
        [providerId]: validTier
      }
      diskPolicy.version = 1
      diskPolicy.channelTiers = diskTiers
      await atomicWriteJsonFile(userPolicyFile, diskPolicy)
      const mergedPolicy: FleetPolicy = {
        ...updatedPolicy,
        channelTiers: nextTiers,
        trippedProviders: sanitizeTripped(
          (diskPolicy.trippedProviders as Record<string, TripEntry> | undefined) ?? current.policy.trippedProviders,
          Date.now()
        )
      }
      const optimistic = recomputeDerivedState({ ...current, policy: mergedPolicy })
      return saveAndBroadcast(orca, optimistic, false)
    })
  )

  orca.panels.handle('fleet.clearTrip', ({ providerId }) =>
    enqueueMutation(async () => {
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      const current = await loadCurrentState(orca)
      const tripped = { ...(current.policy.trippedProviders || {}) }
      delete tripped[providerId]

      const updatedPolicy: FleetPolicy = {
        ...current.policy,
        trippedProviders: tripped
      }

      if (mocked && typeof mocked === 'object') {
        const next = recomputeDerivedState({ ...current, policy: updatedPolicy })
        return saveAndBroadcast(orca, next, true)
      }

      const diskPolicy = await readJsonFile<Record<string, unknown>>(userPolicyFile, { version: 1 })
      const diskTripped = {
        ...(((diskPolicy.trippedProviders as Record<string, TripEntry> | undefined) || {}))
      }
      delete diskTripped[providerId]
      diskPolicy.version = 1
      diskPolicy.trippedProviders = diskTripped
      await atomicWriteJsonFile(userPolicyFile, diskPolicy)
      const optimistic = recomputeDerivedState({
        ...current,
        policy: { ...updatedPolicy, trippedProviders: diskTripped }
      })
      return saveAndBroadcast(orca, optimistic, false)
    })
  )

  orca.panels.handle('fleet.updatePolicy', (patch) =>
    enqueueMutation(async () => {
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      const current = await loadCurrentState(orca)
      const capacity = Object.fromEntries(Object.entries(patch.recoveryCapacity || {}).filter(
        ([key, value]) => Object.prototype.hasOwnProperty.call(recoveryPools, key) &&
          typeof value === 'number' && value >= 0.25 && value <= 4
      ))
      const recoveryChanged = Object.keys(capacity).length > 0
      const updatedPolicy: FleetPolicy = {
        ...current.policy,
        globalAutoGuard: typeof patch.globalAutoGuard === 'boolean'
          ? patch.globalAutoGuard : current.policy.globalAutoGuard === true,
        recoveryCapacity: { ...current.policy.recoveryCapacity, ...capacity },
        reserveFloorPercent:
          typeof patch.reserveFloorPercent === 'number'
            ? Math.max(5, Math.min(60, Math.round(patch.reserveFloorPercent)))
            : current.policy.reserveFloorPercent,
        throttleWarnUsedPercent:
          typeof patch.throttleWarnUsedPercent === 'number'
            ? Math.max(20, Math.min(90, Math.round(patch.throttleWarnUsedPercent)))
            : current.policy.throttleWarnUsedPercent,
        nearResetMinutes:
          typeof patch.nearResetMinutes === 'number'
            ? Math.max(5, Math.min(120, Math.round(patch.nearResetMinutes)))
            : current.policy.nearResetMinutes
      }

      if (mocked && typeof mocked === 'object') {
        const next = recomputeDerivedState({ ...current, policy: updatedPolicy })
        return saveAndBroadcast(orca, next, true)
      }

      const diskPolicy = await readJsonFile<Record<string, unknown>>(userPolicyFile, { version: 1 })
      diskPolicy.version = 1
      if (typeof patch.globalAutoGuard === 'boolean') {
        if (patch.globalAutoGuard && diskPolicy.globalAutoGuard !== true) diskPolicy.globalGuardSince = Date.now()
        diskPolicy.globalAutoGuard = patch.globalAutoGuard
        if (!patch.globalAutoGuard) delete diskPolicy.globalGuardSince
      }
      if (Object.keys(capacity).length) {
        diskPolicy.recoveryCapacity = { ...(diskPolicy.recoveryCapacity as Record<string, number>), ...capacity }
      }
      diskPolicy.reserveFloorPercent = updatedPolicy.reserveFloorPercent
      diskPolicy.throttleWarnUsedPercent = updatedPolicy.throttleWarnUsedPercent
      diskPolicy.nearResetMinutes = updatedPolicy.nearResetMinutes
      await atomicWriteJsonFile(userPolicyFile, diskPolicy)
      if (typeof patch.globalAutoGuard === 'boolean') guard.scheduleGlobal()
      if (recoveryChanged || typeof patch.globalAutoGuard === 'boolean') {
        if (policyRefresh) clearTimeout(policyRefresh)
        policyRefresh = setTimeout(() => {
          policyRefresh = null
          void refreshLiveFleet(orca, false, true)
        }, 800)
      }
      const mergedPolicy: FleetPolicy = {
        ...updatedPolicy,
        trippedProviders: sanitizeTripped(
          (diskPolicy.trippedProviders as Record<string, TripEntry> | undefined) ?? current.policy.trippedProviders,
          Date.now()
        )
      }
      const optimistic = recomputeDerivedState({ ...current, policy: mergedPolicy })
      return saveAndBroadcast(orca, optimistic, false)
    })
  )

  orca.panels.handle('fleet.addCustomCli', (input: CustomCliInput) =>
    enqueueMutation(async () => {
      const id = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
      if (!id) throw new Error('Channel id is required')
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      const efforts = input.effortsCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      if (mocked && typeof mocked === 'object') {
        const current = await loadCurrentState(orca)
        const filtered = current.channels.filter((c) => c.id !== id)
        const added: ChannelState = {
          id,
          name: input.name.trim() || id,
          shortLabel: (input.shortLabel.trim() || id.slice(0, 4)).toUpperCase(),
          source: 'custom-cli',
          installed: true,
          authenticated: true,
          quotaExpected: false,
          enabledForOrchestration: true,
          planType: 'CLI',
          statusError: null,
          windows: [],
          resetCredits: 0,
          watermark: 'UNMETERED',
          recommendation:
            'Authenticated CLI without % telemetry — eligible per channel toggle (auto-trips on rate limit).',
          policyNote: input.budgetNote.trim() || null,
          defaultModel: null,
          efforts: efforts.length > 0 ? efforts : ['default'],
          modelCount: 0,
          models: []
        }
        const next = recomputeDerivedState({ ...current, channels: [...filtered, added] })
        return saveAndBroadcast(orca, next, true)
      }

      const existing = await readJsonFile<{ customCliProviders: Record<string, unknown>[] }>(userProvidersFile, {
        customCliProviders: []
      })
      const entry = {
        id,
        name: input.name.trim() || id,
        shortLabel: (input.shortLabel.trim() || id.slice(0, 4)).toUpperCase(),
        binary: input.binary.trim() || id,
        authCheckCmd: input.authCheckCmd.trim() ? input.authCheckCmd.trim().split(/\s+/) : [],
        authSuccessPattern: input.authSuccessPattern.trim(),
        listModelsCmd: input.listModelsCmd.trim() ? input.listModelsCmd.trim().split(/\s+/) : [],
        efforts: efforts.length > 0 ? efforts : ['default'],
        budgetNote: input.budgetNote.trim()
      }
      const list = existing.customCliProviders.filter((x) => x.id !== id)
      list.push(entry)
      await atomicWriteJsonFile(userProvidersFile, { customCliProviders: list })
      return refreshLiveFleet(orca, true, true)
    })
  )

  orca.panels.handle('fleet.removeCustomCli', ({ id }) =>
    enqueueMutation(async () => {
      const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
      if (mocked && typeof mocked === 'object') {
        const current = await loadCurrentState(orca)
        const next = recomputeDerivedState({
          ...current,
          channels: current.channels.filter((c) => c.id !== id)
        })
        return saveAndBroadcast(orca, next, true)
      }
      const existing = await readJsonFile<{ customCliProviders: Record<string, unknown>[] }>(userProvidersFile, {
        customCliProviders: []
      })
      const list = existing.customCliProviders.filter((x) => x.id !== id)
      await atomicWriteJsonFile(userProvidersFile, { customCliProviders: list })
      return refreshLiveFleet(orca, false, false)
    })
  )

  orca.commands.register('quota-fleet.open', async () => {
    await openQuotaPanel(orca)
    void refreshLiveFleet(orca, false, false)
    return 'Opened Quota Fleet'
  })

  orca.commands.register('quota-fleet.refresh', async () => {
    const state = await refreshLiveFleet(orca, false, true)
    return `Quota Fleet refreshed: ${state.statusBar.text}`
  })

  orca.events.on('agent.status.changed', (payload) => {
    guard.scheduleGlobal()
    if (payload.state === 'done' || payload.state === 'waiting' || payload.state === 'blocked') {
      if (eventDebounceTimer) clearTimeout(eventDebounceTimer)
      eventDebounceTimer = setTimeout(() => {
        void refreshLiveFleet(orca, false, false)
      }, 2500)
    }
  })

  // Initial load without blocking activate()
  void (async () => {
    const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
    if (mocked && typeof mocked === 'object') {
      await pushStatusBar(orca, recomputeDerivedState(mocked as unknown as FleetState))
      return
    }
    await refreshLiveFleet(orca, false, false)
  })()

  pollTimer = setInterval(() => {
    void refreshLiveFleet(orca, false, false)
  }, POLL_INTERVAL_MS)
  const maybeUnref = pollTimer as unknown as { unref?: () => void }
  if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
}

export function deactivate(): void {
  if (policyRefresh) clearTimeout(policyRefresh)
  policyRefresh = null
  stopGuard?.()
  stopGuard = null
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (eventDebounceTimer) {
    clearTimeout(eventDebounceTimer)
    eventDebounceTimer = null
  }
}
