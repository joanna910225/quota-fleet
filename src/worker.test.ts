import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FleetState } from './protocol'
import * as main from './worker'

function seededFleet(): FleetState {
  return {
    schemaVersion: 1,
    updatedAtMs: 1,
    policy: {
      version: 1,
      reserveFloorPercent: 20,
      throttleWarnUsedPercent: 50,
      nearResetMinutes: 30,
      disabledProviders: [],
      trippedProviders: {},
      notes: {}
    },
    statusBar: { text: 'old', tone: 'neutral', tooltip: 'old' },
    activeCount: 2,
    channels: [
      {
        id: 'codex',
        name: 'Codex',
        shortLabel: 'GPT',
        source: 'orca',
        installed: true,
        authenticated: true,
        quotaExpected: true,
        enabledForOrchestration: true,
        planType: 'Pro',
        statusError: null,
        windows: [
          {
            key: 'session',
            label: 'Session',
            pool: 'default',
            usedPercent: 55,
            remainingPercent: 45,
            resetsAtMs: null,
            resetDescription: '',
            minutesUntilReset: null
          }
        ],
        resetCredits: 0,
        watermark: 'GREEN',
        recommendation: 'old',
        policyNote: null,
        defaultModel: 'gpt',
        efforts: ['high'],
        modelCount: 0,
        models: []
      },
      {
        id: 'agy',
        name: 'Antigravity',
        shortLabel: 'AGY',
        source: 'orca',
        installed: true,
        authenticated: true,
        quotaExpected: true,
        enabledForOrchestration: true,
        planType: 'CLI',
        statusError: null,
        windows: [],
        resetCredits: 0,
        watermark: 'GREEN',
        recommendation: 'old',
        policyNote: null,
        defaultModel: null,
        efforts: [],
        modelCount: 0,
        models: []
      }
    ]
  }
}

test('applies quota policy and excludes metered channels when quota telemetry is missing', async () => {
  const host = mockHost({ storage: { mockFleetState: seededFleet() as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('fleet.get')
  const codex = state.channels.find((channel) => channel.id === 'codex')!
  const agy = state.channels.find((channel) => channel.id === 'agy')!
  assert.equal(codex.watermark, 'AMBER_THROTTLE')
  assert.equal(agy.watermark, 'UNKNOWN_QUOTA')
  assert.equal(agy.enabledForOrchestration, false)
  assert.match(agy.recommendation, /telemetry is unavailable/)
  assert.equal(state.statusBar.text, 'GPT 45% · AGY ?')
  assert.match(state.statusBar.tooltip, /Quota telemetry unavailable/)
  assert.equal(state.statusBar.tone, 'warning')
  await worker.deactivate()
})

test('supports unmetered custom CLIs per user toggle, clamps policy values, and clears trips', async () => {
  const initial = seededFleet()
  initial.policy.trippedProviders = {
    codex: { untilMs: Date.now() + 600_000, reason: '429 rate limit' }
  }
  const host = mockHost({ storage: { mockFleetState: initial as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })

  const trippedState = await worker.request('fleet.get')
  assert.equal(trippedState.channels.find((c) => c.id === 'codex')!.watermark, 'RED_RESERVED')
  assert.equal(trippedState.statusBar.tone, 'danger')

  const cleared = await worker.request('fleet.clearTrip', { providerId: 'codex' })
  assert.equal(cleared.channels.find((c) => c.id === 'codex')!.watermark, 'AMBER_THROTTLE')

  const tiered = await worker.request('fleet.setChannelTier', { providerId: 'codex', tier: 'scarce' })
  assert.equal(tiered.channels.find((c) => c.id === 'codex')!.tier, 'scarce')
  assert.equal(tiered.policy.channelTiers?.codex, 'scarce')

  const paused = await worker.request('fleet.toggleChannel', { providerId: 'codex', enabled: false })
  assert.equal(paused.channels.find((channel) => channel.id === 'codex')!.watermark, 'DISABLED')

  const policy = await worker.request('fleet.updatePolicy', {
    reserveFloorPercent: 99,
    throttleWarnUsedPercent: 1,
    nearResetMinutes: 999
  })
  assert.equal(policy.policy.reserveFloorPercent, 60)
  assert.equal(policy.policy.throttleWarnUsedPercent, 20)
  assert.equal(policy.policy.nearResetMinutes, 120)

  const added = await worker.request('fleet.addCustomCli', {
    id: ' My CLI ',
    name: 'My CLI',
    shortLabel: 'mine',
    binary: 'mine',
    authCheckCmd: '',
    authSuccessPattern: '',
    listModelsCmd: '',
    effortsCsv: 'low, high',
    budgetNote: 'local zero-cost pool'
  })
  const custom = added.channels.find((channel) => channel.id === 'my-cli')!
  assert.equal(custom.watermark, 'UNMETERED')
  assert.equal(custom.enabledForOrchestration, true)
  assert.match(added.statusBar.text, /MINE ✓/)

  const removed = await worker.request('fleet.removeCustomCli', { id: 'my-cli' })
  assert.equal(removed.channels.some((channel) => channel.id === 'my-cli'), false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('evaluates multi-pool channels independently so healthy sub-pools remain routable', async () => {
  const multi = seededFleet()
  multi.channels = [
    {
      id: 'antigravity',
      name: 'Gemini · Antigravity',
      shortLabel: 'AGY',
      source: 'orca',
      installed: true,
      authenticated: true,
      quotaExpected: true,
      enabledForOrchestration: true,
      planType: 'AGY 1.5.22',
      statusError: null,
      windows: [
        {
          key: 'gemini-5h',
          label: 'Gemini 5h',
          pool: 'gemini',
          usedPercent: 85,
          remainingPercent: 15,
          resetsAtMs: null,
          resetDescription: '15:05',
          minutesUntilReset: 120
        },
        {
          key: '3p-5h',
          label: 'Claude/3P 5h',
          pool: '3p',
          usedPercent: 0,
          remainingPercent: 100,
          resetsAtMs: null,
          resetDescription: '15:30',
          minutesUntilReset: 145
        }
      ],
      resetCredits: 0,
      watermark: 'GREEN',
      recommendation: 'old',
      policyNote: null,
      defaultModel: 'gemini-4-carbon',
      efforts: ['low', 'medium', 'high'],
      modelCount: 0,
      models: []
    }
  ]
  const host = mockHost({ storage: { mockFleetState: multi as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('fleet.get')
  const agy = state.channels[0]
  assert.equal(agy.watermark, 'AMBER_THROTTLE')
  assert.equal(agy.enabledForOrchestration, true)
  assert.match(agy.recommendation, /3p \(100% left\)/)
  assert.equal(state.statusBar.text, 'AGY 15%')
  await worker.deactivate()
})

test('serializes concurrent policy patches without dropping fields', async () => {
  const host = mockHost({ storage: { mockFleetState: seededFleet() as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  await Promise.all([
    worker.request('fleet.updatePolicy', { reserveFloorPercent: 31 }),
    worker.request('fleet.updatePolicy', { throttleWarnUsedPercent: 62 }),
    worker.request('fleet.updatePolicy', { nearResetMinutes: 45 })
  ])
  const state = await worker.request('fleet.get')
  assert.equal(state.policy.reserveFloorPercent, 31)
  assert.equal(state.policy.throttleWarnUsedPercent, 62)
  assert.equal(state.policy.nearResetMinutes, 45)
  await worker.deactivate()
})

test('keeps cached data ineligible after a probe failure until a successful refresh', async () => {
  const stale = seededFleet()
  stale.probeError = 'Latest quota probe failed: timed out'
  const host = mockHost({ storage: { mockFleetState: stale as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('fleet.updatePolicy', { reserveFloorPercent: 25 })
  assert.equal(state.probeError, 'Latest quota probe failed: timed out')
  assert.equal(state.channels.every((channel) => !channel.enabledForOrchestration), true)
  assert.equal(state.channels.find((channel) => channel.id === 'codex')!.watermark, 'UNKNOWN_QUOTA')
  await worker.deactivate()
})

test('computes burn pace modes, short-window brakes, and late-cycle throttle waivers', async () => {
  const fleet = seededFleet()
  fleet.channels = [
    {
      ...fleet.channels[0],
      id: 'opencode2',
      name: 'OpenCode 2 · CMD',
      shortLabel: 'OC2',
      windows: [
        {
          key: 'session',
          label: '5h Window',
          pool: 'default',
          usedPercent: 35,
          remainingPercent: 65,
          resetsAtMs: null,
          resetDescription: 'in 4h 40m',
          minutesUntilReset: 280
        },
        {
          key: 'weekly',
          label: 'Weekly',
          pool: 'default',
          usedPercent: 10,
          remainingPercent: 90,
          resetsAtMs: null,
          resetDescription: 'in 4d',
          minutesUntilReset: 5760
        }
      ]
    },
    {
      ...fleet.channels[0],
      id: 'codex',
      name: 'GPT · Codex',
      shortLabel: 'GPT',
      windows: [
        {
          key: 'weekly',
          label: 'Weekly',
          pool: 'default',
          usedPercent: 55,
          remainingPercent: 45,
          resetsAtMs: null,
          resetDescription: 'in 1d',
          minutesUntilReset: 1440
        }
      ]
    }
  ]
  const host = mockHost({ storage: { mockFleetState: fleet as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('fleet.get')
  const oc2 = state.channels.find((c) => c.id === 'opencode2')!
  const codex = state.channels.find((c) => c.id === 'codex')!
  assert.equal(oc2.paceMode, 'CONSERVE')
  assert.equal(oc2.pace, 0.7)
  assert.match(oc2.recommendation, /CONSERVE/)
  assert.equal(codex.paceMode, 'HAMMER')
  assert.equal(codex.pace, 3.15)
  assert.equal(codex.watermark, 'GREEN')
  assert.match(codex.recommendation, /HAMMER/)
  await worker.deactivate()
})

test('recovery policy merges pool capacities without changing regular tiers', async () => {
  const initial = seededFleet()
  initial.policy.channelTiers = { codex: 'scarce' }
  const host = mockHost({ storage: { mockFleetState: initial as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  await worker.request('fleet.updatePolicy', { recoveryCapacity: { 'codex/default': 2 } })
  const { policy } = await worker.request('fleet.updatePolicy', {
    recoveryCapacity: { 'antigravity/gemini': 1.25, 'codex/default': -2, bogus: 3 }
  })
  assert.deepEqual(policy.recoveryCapacity, { 'codex/default': 2, 'antigravity/gemini': 1.25 })
  assert.equal(policy.channelTiers?.codex, 'scarce')
  await worker.deactivate()
})

test('global auto guard survives unrelated changes and can be disabled without losing capacity settings', async () => {
  const host = mockHost({ storage: { mockFleetState: seededFleet() as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const enabled = await worker.request('fleet.updatePolicy', { globalAutoGuard: true })
  assert.equal(enabled.policy.globalAutoGuard, true)
  const updated = await worker.request('fleet.updatePolicy', { recoveryCapacity: { 'codex/default': 2 } })
  assert.equal(updated.policy.globalAutoGuard, true)
  const disabled = await worker.request('fleet.updatePolicy', { globalAutoGuard: false })
  assert.equal(disabled.policy.globalAutoGuard, false)
  assert.equal(disabled.policy.recoveryCapacity?.['codex/default'], 2)
  await worker.deactivate()
})
