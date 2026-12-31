export type WatermarkState =
  | 'GREEN'
  | 'HARVEST_SOON'
  | 'AMBER_THROTTLE'
  | 'RED_RESERVED'
  | 'UNMETERED'
  | 'UNKNOWN_QUOTA'
  | 'DISABLED'
  | 'INACTIVE'

export type CapacityTier = 'abundant' | 'standard' | 'scarce'

export type PaceMode = 'HAMMER' | 'PUSH' | 'BALANCED' | 'CONSERVE'

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type QuotaWindow = {
  key: string
  label: string
  pool?: string
  usedPercent: number
  remainingPercent: number
  resetsAtMs: number | null
  resetDescription: string
  minutesUntilReset: number | null
  runwayMinutes?: number
  windowMinutes?: number | null
  pace?: number | null
  paceMode?: PaceMode | null
}

export type PoolPaceSummary = {
  pace: number
  paceMode: PaceMode
}

export type ModelSpec = {
  id: string
  group: string
  description: string
  defaultEffort: string
  efforts: string[]
  recommended?: boolean
  intelligence?: number
  planIncluded?: boolean | null
  lowCostPool?: boolean
}

export type ChannelState = {
  id: string
  name: string
  shortLabel: string
  source: 'orca' | 'custom-cli'
  installed: boolean
  authenticated: boolean
  quotaExpected?: boolean
  tier?: CapacityTier
  enabledForOrchestration: boolean
  planType: string | null
  statusError: string | null
  windows: QuotaWindow[]
  pace?: number | null
  paceMode?: PaceMode | null
  poolPaces?: Record<string, PoolPaceSummary>
  resetCredits: number
  watermark: WatermarkState
  recommendation: string
  policyNote: string | null
  defaultModel: string | null
  efforts: string[]
  modelCount: number
  models: ModelSpec[]
}

export type TripEntry = {
  untilMs: number
  reason: string
}

export const recoveryPools = {
  'antigravity/gemini': 'Gemini',
  'codex/default': 'Codex',
  'antigravity/3p': 'Claude / 3P',
  'opencode2/default': 'OpenCode 2'
}

export type RecoveryPolicy = {
  globalAutoGuard?: boolean
  recoveryCapacity?: Record<string, number>
}

export type FleetPolicy = RecoveryPolicy & {
  version: number
  reserveFloorPercent: number
  throttleWarnUsedPercent: number
  nearResetMinutes: number
  disabledProviders: string[]
  trippedProviders?: Record<string, TripEntry>
  channelTiers?: Record<string, CapacityTier>
  notes: Record<string, string>
}

export type FleetState = {
  schemaVersion: number
  updatedAtMs: number
  probeError?: string | null
  policy: FleetPolicy
  statusBar: {
    text: string
    tone: StatusBarTone
    tooltip: string
  }
  activeCount: number
  channels: ChannelState[]
}

export type CustomCliInput = {
  id: string
  name: string
  shortLabel: string
  binary: string
  authCheckCmd: string
  authSuccessPattern: string
  listModelsCmd: string
  effortsCsv: string
  budgetNote: string
}

declare module 'orca' {
  interface PluginRequests {
    'fleet.get': { input: { forceModels?: boolean; refresh?: boolean } | undefined; output: FleetState }
    'fleet.toggleChannel': { input: { providerId: string; enabled: boolean }; output: FleetState }
    'fleet.setChannelTier': { input: { providerId: string; tier: CapacityTier }; output: FleetState }
    'fleet.clearTrip': { input: { providerId: string }; output: FleetState }
    'fleet.updatePolicy': {
      input: RecoveryPolicy & {
        reserveFloorPercent?: number
        throttleWarnUsedPercent?: number
        nearResetMinutes?: number
      }
      output: FleetState
    }
    'fleet.addCustomCli': { input: CustomCliInput; output: FleetState }
    'fleet.removeCustomCli': { input: { id: string }; output: FleetState }
  }
  interface PluginPanelEvents {
    'fleet.changed': FleetState
  }
}

export type Backup = {
  intelligence?: number | null
  plan?: string | null
  quota?: { budget: number; capacity: number; window: string; remaining: number; pace: number | null } | null
  key: string
  agent: string
  pool: string
  model: string
  tier: string
  left: number
  effort: string | null
}
export type SessionChoice = {
  sid: string
  workspace: string
  agent: string
  state: string
  title: string
}
export type GuardView = {
  title?: string
  active: boolean
  message: string
  id?: string
  sid?: string
  workspace?: string
  source?: string
  savedAt?: number
  hops?: number
  auto?: boolean
  alert?: boolean
  canArm?: boolean
  canResume?: boolean
  target?: Backup
  token?: string
  choices?: SessionChoice[]
}
export type GlobalView = { sessions: GuardView[]; error?: string }

export type GuardRequest =
  | { action: 'scan' | 'status' }
  | { action: 'watch'; sid: string; workspace: string; agent: string; pool: string }
  | { action: 'stop'; id: string }
  | { action: 'auto'; id: string; enabled: boolean }
  | { action: 'manual'; id: string; token: string; target: Backup }

declare module 'orca' {
  interface PluginRequests {
    'fleet.globalGuard': { input: { action: 'list' } | { action: 'pause-global'; id: string }; output: GlobalView }
    'fleet.guard': { input: GuardRequest; output: GuardView }
  }
  interface PluginPanelEvents {
    'guard.global': GlobalView
    'guard.changed': GuardView
  }
}
