import { assert, mockHost, mount, test } from 'orca/testing'
import type { FleetState } from './protocol'
import * as panel from './panel'

const compactFleet: FleetState = {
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
  statusBar: { text: 'OC2 90% · AGY ?', tone: 'warning', tooltip: 'Quota telemetry unavailable' },
  activeCount: 2,
  channels: [
    {
      id: 'opencode2',
      name: 'OpenCode 2 · CMD',
      shortLabel: 'OC2',
      source: 'orca',
      installed: true,
      authenticated: true,
      quotaExpected: true,
      tier: 'abundant',
      enabledForOrchestration: true,
      planType: 'GOAT Plan · +$4.65',
      statusError: null,
      windows: [
        {
          key: 'session',
          label: '5h Window',
          pool: 'default',
          usedPercent: 0,
          remainingPercent: 100,
          resetsAtMs: null,
          resetDescription: 'in 4h 47m',
          minutesUntilReset: 287
        },
        {
          key: 'monthly',
          label: 'Monthly Plan',
          pool: 'default',
          usedPercent: 10,
          remainingPercent: 90,
          resetsAtMs: null,
          resetDescription: 'in 9 days',
          minutesUntilReset: 12960
        }
      ],
      resetCredits: 0,
      watermark: 'GREEN',
      recommendation: 'Plenty of headroom.',
      policyNote: null,
      defaultModel: 'deepseek/deepseek-v4.1-flash',
      efforts: ['low', 'high', 'max'],
      modelCount: 2,
      models: [
        {
          id: 'deepseek/deepseek-v4.1-flash',
          group: 'CommandCode (via OC2)',
          description: 'DeepSeek V4.1 Flash',
          defaultEffort: 'high',
          efforts: ['low', 'high', 'max'],
          recommended: true
        },
        {
          id: 'Qwen/Qwen4-Max',
          group: 'CommandCode (via OC2)',
          description: 'Qwen 4 Max',
          defaultEffort: 'high',
          efforts: ['low', 'high', 'xhigh'],
          recommended: true
        }
      ]
    },
    {
      id: 'agy',
      name: 'Antigravity',
      shortLabel: 'AGY',
      source: 'orca',
      installed: true,
      authenticated: true,
      quotaExpected: true,
      enabledForOrchestration: false,
      planType: 'CLI',
      statusError: 'No quota endpoint',
      windows: [],
      resetCredits: 0,
      watermark: 'UNKNOWN_QUOTA',
      recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.',
      policyNote: null,
      defaultModel: null,
      efforts: ['high'],
      modelCount: 0,
      models: []
    }
  ]
}

test('renders inline small-text models and cycles channel capacity tier on click', async () => {
  const tierChanges: Array<{ providerId: string; tier: string }> = []
  const host = mockHost({
    requests: {
      'fleet.get': () => compactFleet,
      'fleet.setChannelTier': ({ providerId, tier }) => {
        tierChanges.push({ providerId, tier })
        return {
          ...compactFleet,
          channels: compactFleet.channels.map((c) => (c.id === providerId ? { ...c, tier } : c))
        }
      }
    }
  })
  const view = await mount(panel, { host })
  const initialTree = JSON.stringify(view.tree())
  assert.equal(initialTree.includes('"type":"Progress"'), false)
  assert.equal(initialTree.includes('"scroll":"x"'), false)
  assert.ok(initialTree.includes('[主力]'))
  assert.ok(initialTree.includes('猛用'))
  assert.ok(initialTree.includes('5h 100% (4h47m) · Mo 90% (9d) · 3.0x'))
  assert.ok(initialTree.includes('[ds-v4.1-flash]'))
  assert.ok(initialTree.includes('efforts: low · high* · max'))

  await view.press({ text: '[主力]' })
  assert.deepEqual(tierChanges, [{ providerId: 'opencode2', tier: 'standard' }])

  await view.press({ text: 'Qwen4-Max' })
  const updatedTree = JSON.stringify(view.tree())
  assert.ok(updatedTree.includes('[Qwen4-Max]'))
  assert.ok(updatedTree.includes('efforts: low · high* · xhigh'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders cooldown clear link for tripped channels and clears on press', async () => {
  const clearedIds: string[] = []
  const trippedFleet: FleetState = {
    ...compactFleet,
    policy: {
      ...compactFleet.policy,
      trippedProviders: { agy: { untilMs: Date.now() + 600_000, reason: '429 usage limit' } }
    },
    channels: [
      {
        ...compactFleet.channels[1],
        watermark: 'RED_RESERVED',
        recommendation: 'Circuit breaker tripped (429 usage limit) — cooling down for 10m.'
      }
    ]
  }
  const host = mockHost({
    requests: {
      'fleet.get': () => trippedFleet,
      'fleet.clearTrip': ({ providerId }) => {
        clearedIds.push(providerId)
        return compactFleet
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(JSON.stringify(view.tree()).includes('Cooldown'))
  await view.press({ text: 'Clear' })
  assert.deepEqual(clearedIds, ['agy'])
  assert.equal(JSON.stringify(view.tree()).includes('Cooldown'), false)
  await view.unmount()
})

test('validates the custom CLI form inside settings drawer before sending it', async () => {
  let addCalls = 0
  const host = mockHost({
    requests: {
      'fleet.get': () => compactFleet,
      'fleet.addCustomCli': () => {
        addCalls += 1
        return compactFleet
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Policy and custom channels' })
  await view.toggle({ label: 'Add Custom CLI' })
  await view.press({ text: 'Save & Probe Channel' })
  assert.ok(JSON.stringify(view.tree()).includes('Channel ID is required'))
  assert.equal(addCalls, 0)
  await view.unmount()
})
