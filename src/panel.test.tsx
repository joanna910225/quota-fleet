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
          intelligence: 40.6,
          planIncluded: true,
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
  assert.ok(initialTree.includes('Intelligence 40.6 · 套餐内'))
  assert.ok(initialTree.includes('efforts: low · high* · max'))

  await view.press({ text: '[主力]' })
  assert.deepEqual(tierChanges, [{ providerId: 'opencode2', tier: 'standard' }])

  await view.press({ text: 'Qwen4-Max' })
  const updatedTree = JSON.stringify(view.tree())
  assert.ok(updatedTree.includes('[Qwen4-Max]'))
  assert.equal(updatedTree.includes('Intelligence 40.6'), false)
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

test('main-session controls require selection and separate opt-in before automatic handoff', async () => {
  const calls: string[] = []
  const host = mockHost({
    requests: {
      'fleet.get': () => compactFleet,
      'fleet.guard': (req) => {
        calls.push(req.action)
        if (req.action === 'scan') return {
          active: false, message: '选择主会话', choices: [
            { sid: 'a', title: 'Review', agent: 'antigravity', workspace: 'wt', state: 'working' }
          ]
        }
        if (req.action === 'watch') assert.equal(req.pool, '3p')
        const active = ['auto', 'watch'].includes(req.action)
        return {
          active, id: 'key', auto: req.action === 'auto', message: 'local', canArm: active,
          workspace: 'repo::/path', source: 'antigravity/3p', sid: 'a', savedAt: 123000
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: '主会话守护' })
  await view.press({ text: '守护 Claude' })
  assert.ok(JSON.stringify(view.tree()).includes('仅检查点'))
  await view.toggle({ label: '额度中断时自动接管' })
  await view.press({ text: '停止守护' })
  assert.deepEqual(calls, ['status', 'scan', 'watch', 'auto', 'stop'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('settings expose dynamic backup and relative subscription capacities', async () => {
  const host = mockHost({ requests: {
    'fleet.get': () => compactFleet,
    'fleet.updatePolicy': patch => ({ ...compactFleet, policy: { ...compactFleet.policy, ...patch } })
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'Policy and custom channels' })
  assert.ok(JSON.stringify(view.tree()).includes('智能接管'))
  await view.toggle({ label: '订阅相对容量' })
  await view.slide({ label: 'Codex · 1×' }, 1.75)
  assert.ok(JSON.stringify(view.tree()).includes('Codex · 1.75×'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('global default is independently switchable, with per-chat stop', async () => {
  const toggled: boolean[] = []
  const paused: string[] = []
  const host = mockHost({ requests: {
    'fleet.get': () => compactFleet,
    'fleet.updatePolicy': patch => {
      toggled.push(patch.globalAutoGuard!)
      return { ...compactFleet, policy: { ...compactFleet.policy, ...patch } }
    },
    'fleet.guard': () => ({ active: false, message: 'manual' }),
    'fleet.globalGuard': req => {
      if (req.action === 'pause-global') {
        paused.push(req.id)
        return { sessions: [] }
      }
      return { sessions: [{ id: 'key-1', active: true, source: 'codex/default', auto: true, message: 'guarded',
        target: { key: 'opencode2/default', agent: 'opencode2', pool: 'default', model: 'test-default',
          tier: 'abundant', left: 80, effort: null, intelligence: 44, plan: 'GOAT Plan',
          quota: { budget: 90, capacity: 1.5, window: 'Weekly', remaining: 80, pace: 1 } } }] }
    }
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'Policy and custom channels' })
  await view.toggle({ label: '全局默认自动守护' })
  await view.press({ text: '主会话守护' })
  assert.ok(JSON.stringify(view.tree()).includes('Intelligence'))
  assert.ok(JSON.stringify(view.tree()).includes('Weekly'))
  await view.press({ text: '本次停止守护' })
  await view.toggle({ label: '全局默认自动守护' })
  assert.deepEqual(toggled, [true, false])
  assert.deepEqual(paused, ['key-1'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
