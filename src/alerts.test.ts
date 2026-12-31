import { assert, test } from 'orca/testing'
import { sampleAlerts } from './alerts'
import type { FleetState } from './protocol'

function sample(minute: number, left: number, reset = 3_600_000) {
  return {
    updatedAtMs: minute * 60_000,
    policy: { reserveFloorPercent: 20, throttleWarnUsedPercent: 50, disabledProviders: [] },
    channels: [{ authenticated: true, id: 'a', shortLabel: 'A', windows: [
      { key: '5h', label: 'Gemini', pool: 'gemini', remainingPercent: left, resetsAtMs: reset },
      { key: '5h', label: 'Claude', pool: '3p', remainingPercent: 100, resetsAtMs: reset }
    ] }]
  } as unknown as FleetState
}

test('forecasts rapid burn independently, suppresses repeats and discards reset samples', () => {
  const a = sampleAlerts(sample(0, 60))
  const state = sample(10, 35)
  const b = sampleAlerts(state, a.history)
  assert.equal(state.channels[0].windows[0].runwayMinutes, 14)
  assert.equal(state.channels[0].windows[1].runwayMinutes, undefined)
  assert.equal(b.notices.length, 1)
  const c = sampleAlerts(sample(11, 34), b.history)
  assert.equal(c.notices.length, 0)
  const d = sampleAlerts(sample(12, 19), c.history)
  assert.equal(d.notices.length, 1)
  const fresh = sample(13, 18, 7_200_000)
  sampleAlerts(fresh, d.history)
  assert.equal(fresh.channels[0].windows[0].runwayMinutes, undefined)
})

test('ignores a projected exhaustion after reset and re-arms when quota recovers', () => {
  const a = sampleAlerts(sample(1, 49))
  const state = sample(5, 47)
  state.channels[0].windows[0].minutesUntilReset = 10
  assert.equal(sampleAlerts(state, a.history).notices.length, 0)
  assert.equal(state.channels[0].windows[0].runwayMinutes, undefined)
  const b = sampleAlerts(sample(6, 100), a.history)
  assert.equal(sampleAlerts(sample(7, 0), b.history).notices.length, 1)
})
