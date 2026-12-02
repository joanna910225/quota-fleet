import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FleetState } from './protocol'
import * as main from './worker'

function seededFleet(): FleetState {
  return {
    schemaVersion: 1, updatedAtMs: 1,
    policy: { version: 1, reserveFloorPercent: 20, throttleWarnUsedPercent: 50, nearResetMinutes: 30, disabledProviders: [], notes: {} },
    statusBar: { text: 'old', tone: 'neutral', tooltip: 'old' }, activeCount: 2,
    channels: [
      { id: 'codex', name: 'Codex', shortLabel: 'GPT', source: 'orca', installed: true, authenticated: true, enabledForOrchestration: true, planType: 'Pro', statusError: null, windows: [{ key: 'session', label: 'Session', usedPercent: 55, remainingPercent: 45, resetsAtMs: null, resetDescription: '', minutesUntilReset: null }], resetCredits: 0, watermark: 'GREEN', recommendation: 'old', policyNote: null, defaultModel: 'gpt', efforts: ['high'], modelCount: 0, models: [] },
      { id: 'agy', name: 'Antigravity', shortLabel: 'AGY', source: 'orca', installed: true, authenticated: true, enabledForOrchestration: true, planType: 'CLI', statusError: null, windows: [], resetCredits: 0, watermark: 'GREEN', recommendation: 'old', policyNote: null, defaultModel: null, efforts: [], modelCount: 0, models: [] }
    ]
  }
}

test('applies quota policy and excludes channels without quota telemetry', async () => {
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

test('persists toggles, clamps policy values, and supports custom CLI lifecycle in mock state', async () => {
  const host = mockHost({ storage: { mockFleetState: seededFleet() as unknown as import('orca/host').JsonValue } })
  const worker = await mountWorker(main, { host })
  const paused = await worker.request('fleet.toggleChannel', { providerId: 'codex', enabled: false })
  assert.equal(paused.channels.find((channel) => channel.id === 'codex')!.watermark, 'DISABLED')
  const policy = await worker.request('fleet.updatePolicy', { reserveFloorPercent: 99, throttleWarnUsedPercent: 1, nearResetMinutes: 999 })
  assert.equal(policy.policy.reserveFloorPercent, 60)
  assert.equal(policy.policy.throttleWarnUsedPercent, 20)
  assert.equal(policy.policy.nearResetMinutes, 120)
  const added = await worker.request('fleet.addCustomCli', { id: ' My CLI ', name: 'My CLI', shortLabel: 'mine', binary: 'mine', authCheckCmd: '', authSuccessPattern: '', listModelsCmd: '', effortsCsv: 'low, high', budgetNote: 'manual check' })
  const custom = added.channels.find((channel) => channel.id === 'my-cli')!
  assert.equal(custom.watermark, 'UNKNOWN_QUOTA')
  assert.equal(custom.enabledForOrchestration, false)
  const removed = await worker.request('fleet.removeCustomCli', { id: 'my-cli' })
  assert.equal(removed.channels.some((channel) => channel.id === 'my-cli'), false)
  assert.deepEqual(worker.refusals, [])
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
