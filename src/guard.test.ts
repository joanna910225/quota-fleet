import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { startGuard } from './guard'
import type { GuardRequest } from './protocol'

test('worker scopes scans to the focused workspace and sends quota notifications without chat text', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'identity:wt2:local:test', displayName: 'main', branch: 'main', terminals: [] },
    'notifications.show': { delivered: true }
  } })
  let dispose: (() => void) | undefined
  const actions: string[] = []
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      dispose = startGuard(orca, async value => {
        const input = value as GuardRequest & { workspace?: string }
        actions.push(input.action)
        if (input.action === 'scan') {
          assert.equal(input.workspace, 'identity:wt2:local:test')
          return JSON.stringify({ active: false, message: 'scan' })
        }
        return JSON.stringify({ active: true, id: 'key', message: 'quota', alert: true })
      })
    },
    deactivate() { dispose?.() }
  }, { host })
  await worker.request('fleet.guard', { action: 'scan' })
  await worker.request('fleet.guard', {
    action: 'watch', workspace: 'identity:wt2:local:test', sid: 'a', agent: 'codex', pool: 'default'
  })
  assert.deepEqual(actions, ['scan', 'watch'])
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'Quota Fleet', body: 'quota' }])
  assert.equal(worker.posts[0].event, 'guard.changed')
  await worker.deactivate()
})

test('global discovery runs without a selected manual guard and stops when disabled', async () => {
  let enabled = true
  const actions: string[] = []
  let guard: ReturnType<typeof startGuard> | undefined
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      guard = startGuard(orca, async value => {
        actions.push((value as { action: string }).action)
        return JSON.stringify({ sessions: [{ active: true, id: 'session', message: 'watching' }] })
      }, async () => enabled)
    },
    deactivate() { guard?.() }
  })
  await new Promise(resolve => setTimeout(resolve, 900))
  const view = await worker.request('fleet.globalGuard', { action: 'list' })
  assert.equal(view.sessions[0].id, 'session')
  enabled = false
  guard!.scheduleGlobal()
  await new Promise(resolve => setTimeout(resolve, 900))
  const cleared = await worker.request('fleet.globalGuard', { action: 'list' })
  assert.equal(cleared.sessions.length, 0)
  assert.deepEqual(actions, ['sweep'])
  await worker.deactivate()
})
