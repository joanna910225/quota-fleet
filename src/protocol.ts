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

export type FleetPolicy = {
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
      input: {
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
