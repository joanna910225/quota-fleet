import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ChannelState, CustomCliInput, FleetPolicy, FleetState, StatusBarTone } from './protocol'

const STORAGE_STATE_KEY = 'fleetState'
const STORAGE_MOCK_KEY = 'mockFleetState'
const POLL_INTERVAL_MS = 180_000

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
    statusBar: { text: 'Quota: telemetry unavailable', tone: 'warning', tooltip: 'Latest quota probe failed; open Quota Fleet for details.' }
  }
}

function recomputeDerivedState(base: FleetState): FleetState {
  if (base.probeError) {
    return {
      ...base,
      channels: base.channels.map((channel) =>
        channel.authenticated
          ? { ...channel, enabledForOrchestration: false, watermark: 'UNKNOWN_QUOTA' as const, recommendation: 'Latest quota probe failed; excluded from orchestration until telemetry is refreshed.' }
          : { ...channel, enabledForOrchestration: false }
      ),
      activeCount: base.channels.filter((channel) => channel.authenticated).length,
      statusBar: { text: 'Quota: telemetry unavailable', tone: 'warning', tooltip: 'Latest quota probe failed; open Quota Fleet for details.' }
    }
  }
  const policy = base.policy
  const disabledSet = new Set(policy.disabledProviders)
  const reserveFloor = policy.reserveFloorPercent
  const warnUsed = policy.throttleWarnUsedPercent
  const nearResetMin = policy.nearResetMinutes
  const maxAllowed = Math.max(5, 100 - reserveFloor)

  const channels: ChannelState[] = base.channels.map((ch) => {
    const enabled = !disabledSet.has(ch.id)
    if (!ch.authenticated) {
      return {
        ...ch,
        enabledForOrchestration: false,
        watermark: 'INACTIVE',
        recommendation: 'Not signed in or credentials unavailable.'
      }
    }
    if (!enabled) {
      return {
        ...ch,
        enabledForOrchestration: false,
        watermark: 'DISABLED',
        recommendation: 'Paused by user policy toggle; excluded from orchestration.'
      }
    }
    if (ch.windows.length === 0) {
      return {
        ...ch,
        enabledForOrchestration: false,
        watermark: 'UNKNOWN_QUOTA',
        recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.'
      }
    }
    const primary = ch.windows[0]
    const worstUsed = Math.max(...ch.windows.map((w) => w.usedPercent))
    if (worstUsed >= maxAllowed) {
      return {
        ...ch,
        enabledForOrchestration: false,
        watermark: 'RED_RESERVED',
        recommendation: `Protected reserve reached (${worstUsed}% used, floor ${reserveFloor}% left). Reroute tasks.`
      }
    }
    if (
      primary.minutesUntilReset !== null &&
      primary.minutesUntilReset <= nearResetMin &&
      primary.usedPercent < maxAllowed
    ) {
      return {
        ...ch,
        enabledForOrchestration: true,
        watermark: 'HARVEST_SOON',
        recommendation: `Window resets in ${primary.minutesUntilReset}m (${primary.remainingPercent}% left) — prioritize before reset!`
      }
    }
    if (worstUsed >= warnUsed) {
      return {
        ...ch,
        enabledForOrchestration: true,
        watermark: 'AMBER_THROTTLE',
        recommendation: `Moderate usage (${worstUsed}% used). Reserve for Approve/Reject gates or lighter models.`
      }
    }
    return {
      ...ch,
      enabledForOrchestration: true,
      watermark: 'GREEN',
      recommendation: `Plenty of headroom (${100 - worstUsed}% remaining). Full flagship & high effort available.`
    }
  })

  const active = channels.filter((c) => c.authenticated)
  const parts: string[] = []
  let tone: StatusBarTone = 'success'

  for (const c of active) {
    if (disabledSet.has(c.id)) continue
    const firstWin = c.windows[0]
    parts.push(firstWin ? `${c.shortLabel} ${firstWin.remainingPercent}%` : `${c.shortLabel} ?`)
    if (c.watermark === 'RED_RESERVED') tone = 'danger'
    else if ((c.watermark === 'AMBER_THROTTLE' || c.watermark === 'UNKNOWN_QUOTA') && tone !== 'danger') tone = 'warning'
  }

  const text = parts.length > 0 ? parts.slice(0, 4).join(' · ') : 'Quota: Paused / None'
  if (parts.length === 0) tone = 'neutral'

  const tooltip =
    active
      .map((c) =>
        c.windows.length > 0
          ? `${c.name}: ${c.windows.map((w) => `${w.label} ${w.remainingPercent}% left (resets ${w.resetDescription})`).join(', ')}`
          : `${c.name}: ${c.watermark === 'UNKNOWN_QUOTA' ? 'Quota telemetry unavailable' : 'Paused'}`
      )
      .join(' | ') || 'Click to inspect AI provider quotas'

  return {
    ...base,
    updatedAtMs: Date.now(),
    probeError: null,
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

async function refreshLiveFleet(orca: OrcaWorkerApi, forceModels = false): Promise<FleetState> {
  const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
  if (mocked && typeof mocked === 'object') {
    const next = recomputeDerivedState(mocked as unknown as FleetState)
    return saveAndBroadcast(orca, next, true)
  }

  if (inFlightProbe && !forceModels) return inFlightProbe

  const run = (async (): Promise<FleetState> => {
    const script = await resolveProbeScript()
    if (!script) {
      const fallback = markProbeFailure(await loadCurrentState(orca), new Error('probe-fleet.py was not found'))
      return saveAndBroadcast(orca, fallback, false)
    }
    try {
      const args = forceModels ? [script, '--force-models', '--json'] : [script, '--quick', '--json']
      const stdout = await runExecFile('python3', args, 90_000)
      const parsed = recomputeDerivedState(JSON.parse(stdout) as FleetState)
      return await saveAndBroadcast(orca, parsed, false)
    } catch (err) {
      orca.log(`probe-fleet failed: ${err instanceof Error ? err.message : String(err)}`)
      const fallback = markProbeFailure(await loadCurrentState(orca), err)
      return saveAndBroadcast(orca, fallback, false)
    } finally {
      inFlightProbe = null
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

  orca.panels.handle('fleet.get', async (input) => {
    const forceModels = Boolean(input?.forceModels)
    const wantRefresh = Boolean(input?.refresh || forceModels)
    if (wantRefresh) {
      return refreshLiveFleet(orca, forceModels)
    }
    const existing = recomputeDerivedState(await loadCurrentState(orca))
    if (existing.channels.length > 0) {
      const isMock = Boolean(await orca.storage.get(STORAGE_MOCK_KEY))
      return saveAndBroadcast(orca, existing, isMock)
    }
    return refreshLiveFleet(orca, false)
  })

  orca.panels.handle('fleet.toggleChannel', ({ providerId, enabled }) => enqueueMutation(async () => {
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

    await atomicWriteJsonFile(userPolicyFile, updatedPolicy)
    const optimistic = recomputeDerivedState({ ...current, policy: updatedPolicy })
    return saveAndBroadcast(orca, optimistic, false)
  }))

  orca.panels.handle('fleet.updatePolicy', (patch) => enqueueMutation(async () => {
    const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
    const current = await loadCurrentState(orca)
    const updatedPolicy: FleetPolicy = {
      ...current.policy,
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

    await atomicWriteJsonFile(userPolicyFile, updatedPolicy)
    const optimistic = recomputeDerivedState({ ...current, policy: updatedPolicy })
    return saveAndBroadcast(orca, optimistic, false)
  }))

  orca.panels.handle('fleet.addCustomCli', (input: CustomCliInput) => enqueueMutation(async () => {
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
        enabledForOrchestration: false,
        planType: 'CLI',
        statusError: null,
        windows: [],
        resetCredits: 0,
        watermark: 'UNKNOWN_QUOTA',
        recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.',
        policyNote: input.budgetNote.trim() || null,
        defaultModel: null,
        efforts: efforts.length > 0 ? efforts : ['default'],
        modelCount: 0,
        models: []
      }
      const next = recomputeDerivedState({ ...current, channels: [...filtered, added] })
      return saveAndBroadcast(orca, next, true)
    }

    const existing = await readJsonFile<{ customCliProviders: Record<string, unknown>[] }>(
      userProvidersFile,
      { customCliProviders: [] }
    )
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
    return refreshLiveFleet(orca, true)
  }))

  orca.panels.handle('fleet.removeCustomCli', ({ id }) => enqueueMutation(async () => {
    const mocked = await orca.storage.get(STORAGE_MOCK_KEY)
    if (mocked && typeof mocked === 'object') {
      const current = await loadCurrentState(orca)
      const next = recomputeDerivedState({
        ...current,
        channels: current.channels.filter((c) => c.id !== id)
      })
      return saveAndBroadcast(orca, next, true)
    }
    const existing = await readJsonFile<{ customCliProviders: Record<string, unknown>[] }>(
      userProvidersFile,
      { customCliProviders: [] }
    )
    const list = existing.customCliProviders.filter((x) => x.id !== id)
    await atomicWriteJsonFile(userProvidersFile, { customCliProviders: list })
    return refreshLiveFleet(orca, false)
  }))

  orca.commands.register('quota-fleet.open', async () => {
    await openQuotaPanel(orca)
    void refreshLiveFleet(orca, false)
    return 'Opened Quota Fleet'
  })

  orca.commands.register('quota-fleet.refresh', async () => {
    const state = await refreshLiveFleet(orca, false)
    return `Quota Fleet refreshed: ${state.statusBar.text}`
  })

  orca.events.on('agent.status.changed', (payload) => {
    if (payload.state === 'done' || payload.state === 'waiting' || payload.state === 'blocked') {
      if (eventDebounceTimer) clearTimeout(eventDebounceTimer)
      eventDebounceTimer = setTimeout(() => {
        void refreshLiveFleet(orca, false)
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
    await refreshLiveFleet(orca, false)
  })()

  pollTimer = setInterval(() => {
    void refreshLiveFleet(orca, false)
  }, POLL_INTERVAL_MS)
  const maybeUnref = pollTimer as unknown as { unref?: () => void }
  if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
}

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (eventDebounceTimer) {
    clearTimeout(eventDebounceTimer)
    eventDebounceTimer = null
  }
}
