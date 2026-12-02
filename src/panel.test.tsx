import { assert, mockHost, mount, test } from 'orca/testing'
import type { FleetState } from './protocol'
import * as panel from './panel'

const unknownFleet: FleetState = {
  schemaVersion: 1, updatedAtMs: 1,
  policy: { version: 1, reserveFloorPercent: 20, throttleWarnUsedPercent: 50, nearResetMinutes: 30, disabledProviders: [], notes: {} },
  statusBar: { text: 'AGY ?', tone: 'neutral', tooltip: 'Quota telemetry unavailable' }, activeCount: 1,
  channels: [{ id: 'agy', name: 'Antigravity', shortLabel: 'AGY', source: 'orca', installed: true, authenticated: true, enabledForOrchestration: false, planType: 'CLI', statusError: 'No quota endpoint', windows: [], resetCredits: 0, watermark: 'UNKNOWN_QUOTA', recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.', policyNote: null, defaultModel: null, efforts: ['high'], modelCount: 0, models: [] }]
}

test('renders an unavailable quota channel without advertising it as ready', async () => {
  const host = mockHost({ requests: { 'fleet.get': () => unknownFleet } })
  const view = await mount(panel, { host })
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('QUOTA UNKNOWN · Excluded'))
  assert.ok(tree.includes('telemetry is unavailable'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('validates the custom CLI form before sending it', async () => {
  const host = mockHost({ requests: { 'fleet.get': () => unknownFleet } })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'channels')
  await view.press({ text: 'Save & Probe Channel' })
  assert.ok(JSON.stringify(view.tree()).includes('Channel ID is required'))
  assert.deepEqual(host.callsOf('plugin.request').filter((call) => (call as { params?: { name?: string } }).params?.name === 'fleet.addCustomCli'), [])
  await view.unmount()
})
