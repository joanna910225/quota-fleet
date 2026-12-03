import { defineCheck } from 'orca/testing'
import type { FleetState } from './protocol'

const seededState: FleetState = {
  schemaVersion: 1,
  updatedAtMs: 1796265000000,
  policy: {
    version: 1,
    reserveFloorPercent: 20,
    throttleWarnUsedPercent: 50,
    nearResetMinutes: 30,
    disabledProviders: [],
    trippedProviders: {},
    notes: {}
  },
  statusBar: {
    text: 'GPT 82% · AGY 95% · OC2 90%',
    tone: 'success',
    tooltip: 'GPT · Codex: 82% left | Gemini · Antigravity: 95% left | OpenCode 2 · CMD: 90% left'
  },
  activeCount: 3,
  channels: [
    {
      id: 'codex',
      name: 'GPT · Codex',
      shortLabel: 'GPT',
      source: 'orca',
      installed: true,
      authenticated: true,
      quotaExpected: true,
      enabledForOrchestration: true,
      planType: 'team',
      statusError: null,
      windows: [
        {
          key: 'session',
          label: '5h Session',
          pool: 'default',
          usedPercent: 3,
          remainingPercent: 97,
          resetsAtMs: 1796281677000,
          resetDescription: '3:07 PM',
          minutesUntilReset: 240
        },
        {
          key: 'weekly',
          label: 'Weekly',
          pool: 'default',
          usedPercent: 18,
          remainingPercent: 82,
          resetsAtMs: 1796801358000,
          resetDescription: 'Wed 3:29 PM',
          minutesUntilReset: 8900
        }
      ],
      resetCredits: 2,
      watermark: 'GREEN',
      recommendation: 'Plenty of headroom (82% remaining).',
      policyNote: null,
      defaultModel: 'gpt-6-astra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      modelCount: 2,
      models: [
        {
          id: 'gpt-6-astra',
          group: 'OpenAI Codex',
          description: 'Frontier model for complex architecture & review.',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          recommended: true
        },
        {
          id: 'gpt-5.6-luna',
          group: 'OpenAI Codex',
          description: 'Fast model for simpler tasks.',
          defaultEffort: 'medium',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          recommended: false
        }
      ]
    },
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
          usedPercent: 5,
          remainingPercent: 95,
          resetsAtMs: 1796281534000,
          resetDescription: '15:05',
          minutesUntilReset: 250
        },
        {
          key: '3p-5h',
          label: 'Claude/3P 5h',
          pool: '3p',
          usedPercent: 0,
          remainingPercent: 100,
          resetsAtMs: 1796283043000,
          resetDescription: '15:30',
          minutesUntilReset: 275
        }
      ],
      resetCredits: 0,
      watermark: 'GREEN',
      recommendation: 'Plenty of headroom (95% remaining).',
      policyNote: null,
      defaultModel: 'gemini-4-carbon',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      modelCount: 2,
      models: [
        {
          id: 'gemini-4-carbon',
          group: 'Gemini (Antigravity)',
          description: 'Gemini 4 Carbon',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high'],
          recommended: true
        },
        {
          id: 'claude-opus-5-5',
          group: 'Claude / 3P (via AGY)',
          description: 'Claude Opus 5.5',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high'],
          recommended: true
        }
      ]
    },
    {
      id: 'opencode2',
      name: 'OpenCode 2 · CMD',
      shortLabel: 'OC2',
      source: 'orca',
      installed: true,
      authenticated: true,
      quotaExpected: true,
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
          resetsAtMs: 1796282000000,
          resetDescription: 'in 4h 47m',
          minutesUntilReset: 287
        },
        {
          key: 'monthly',
          label: 'Monthly Plan',
          pool: 'default',
          usedPercent: 10,
          remainingPercent: 90,
          resetsAtMs: 1797040000000,
          resetDescription: 'in 9 days',
          minutesUntilReset: 12960
        }
      ],
      resetCredits: 0,
      watermark: 'GREEN',
      recommendation: 'Plenty of headroom (90% remaining).',
      policyNote: null,
      defaultModel: 'deepseek/deepseek-v4.1-flash',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      modelCount: 3,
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
          id: 'deepseek/deepseek-v4-pro',
          group: 'CommandCode (via OC2)',
          description: 'DeepSeek V4 Pro',
          defaultEffort: 'high',
          efforts: ['high', 'max'],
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
    }
  ]
}

export default defineCheck({
  seeded: {
    storage: {
      mockFleetState: seededState as unknown as import('orca/host').JsonValue
    }
  }
})
