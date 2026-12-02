import { defineCheck } from 'orca/testing'
import type { FleetState } from './protocol'

const seededState: FleetState = {
  schemaVersion: 1,
  updatedAtMs: 1796199600000,
  policy: {
    version: 1,
    reserveFloorPercent: 20,
    throttleWarnUsedPercent: 50,
    nearResetMinutes: 30,
    disabledProviders: [],
    notes: {}
  },
  statusBar: {
    text: 'GPT 87%',
    tone: 'success',
    tooltip: 'GPT · Codex: 5h Session 87% left'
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
      enabledForOrchestration: true,
      planType: 'team',
      statusError: null,
      windows: [
        {
          key: 'session',
          label: '5h Session',
          usedPercent: 13,
          remainingPercent: 87,
          resetsAtMs: 1796214558000,
          resetDescription: '8:29 PM',
          minutesUntilReset: 240
        }
      ],
      resetCredits: 3,
      watermark: 'GREEN',
      recommendation: 'Plenty of headroom (87% remaining).',
      policyNote: null,
      defaultModel: 'gpt-6.2-sol',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      modelCount: 2,
      models: [
        {
          id: 'gpt-6.2-astra',
          group: 'OpenAI Codex',
          description: 'Most capable model for complex architecture & review.',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          recommended: true
        },
        {
          id: 'gpt-6.2-sol',
          group: 'OpenAI Codex',
          description: 'Fast, go-to model for coding and everyday work.',
          defaultEffort: 'medium',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          recommended: true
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
      enabledForOrchestration: false,
      planType: 'AGY 1.5.21',
      statusError: null,
      windows: [],
      resetCredits: 0,
      watermark: 'UNKNOWN_QUOTA',
      recommendation: 'Quota telemetry is unavailable; excluded from orchestration until verified.',
      policyNote: null,
      defaultModel: null,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      modelCount: 1,
      models: [
        {
          id: 'gemini-4-carbon',
          group: 'Antigravity',
          description: 'Gemini 4 Carbon',
          defaultEffort: 'high',
          efforts: ['low', 'medium', 'high'],
          recommended: true
        }
      ]
    },
    {
      id: 'command-code',
      name: 'Command Code (cmd)',
      shortLabel: 'CMD',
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
      policyNote: 'Prefer open-source Flash models with --effort high.',
      defaultModel: 'deepseek/deepseek-v4.1-flash',
      efforts: ['off', 'low', 'high', 'max'],
      modelCount: 1,
      models: [
        {
          id: 'deepseek/deepseek-v4.1-flash',
          group: 'Open Source',
          description: 'V4.1 hybrid-attention reasoning with vision',
          defaultEffort: 'high',
          efforts: ['off', 'low', 'high', 'max'],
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
