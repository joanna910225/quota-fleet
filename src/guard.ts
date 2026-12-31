import type { OrcaWorkerApi } from 'orca/worker'
import type { GlobalView, GuardRequest, GuardView } from './protocol'

const GUARD_KEY = 'recoverySession'
const POLL = 30_000

export async function notify(orca: OrcaWorkerApi, body: string): Promise<void> {
  if (!orca.host.has('notifications.show')) return
  try {
    await orca.host.call('notifications.show', { title: 'Quota Fleet', body })
  } catch {
    orca.log('Desktop notifications unavailable')
  }
}

// Timers and requests share a single flight. Never enqueue stale launch requests.
export function startGuard(
  orca: OrcaWorkerApi,
  invoke: (input: unknown) => Promise<string>,
  globalEnabled: () => Promise<boolean> = async () => false
) {
  let running = false
  let disposed = false
  let lastError = ''
  let current: GuardView = { active: false, message: '未选择主会话' }

  async function check(request: GuardRequest | { action: 'tick' }): Promise<GuardView> {
    if (running) {
      if (request.action === 'tick' || request.action === 'status') return current
      throw new Error('正在检查会话，请稍后再试')
    }
    running = true
    try {
      if (await orca.storage.get('mockFleetState')) return current
      const stored = await orca.storage.get(GUARD_KEY) as unknown as GuardView | null
      if (stored && !current.active) current = stored
      if (request.action === 'status' && !stored?.active) return current
      if (request.action === 'tick' && !stored?.active) return current
      let input: unknown = request
      if (request.action === 'scan' || request.action === 'watch') {
        const ctx = await orca.host.call('workspace.readContext', {})
        if (!ctx?.workspaceId) throw new Error('请先打开本机 Git 工作区')
        if (request.action === 'watch' && ctx.workspaceId !== request.workspace) throw new Error('工作区已变化，请刷新')
        input = { ...request, workspace: ctx.workspaceId }
      }
      if (disposed) return current
      const view = JSON.parse(await invoke(input)) as GuardView & { error?: string }
      if (view.error) {
        if (request.action === 'status' && current.active) {
          return { ...current, canResume: false, canArm: false, message: view.error }
        }
        throw new Error(view.error)
      }
      if (request.action === 'scan' || disposed) return view
      lastError = ''
      current = view
      // Only the identifier and stop controls survive in plugin storage. No transcripts.
      if (stored?.id !== view.id || Boolean(stored?.active) !== view.active) {
        await orca.storage.set(GUARD_KEY, view.active
          ? { active: true, id: view.id!, message: '正在恢复守护状态' } : null)
      }
      orca.panels.post('guard.changed', view)
      if (view.alert) await notify(orca, view.message)
      return view
    } finally {
      running = false
    }
  }

  async function poll() {
    try {
      await check({ action: 'tick' })
    } catch (error) {
      if (disposed) return
      const message = error instanceof Error ? error.message : '守护状态未知'
      if (message !== lastError) {
        lastError = message
        current = { ...current, canArm: false, canResume: false, message }
        orca.panels.post('guard.changed', current)
        await notify(orca, message)
      }
    }
  }

  let globalView: GlobalView = { sessions: [] }
  let scheduled: ReturnType<typeof setTimeout> | null = null
  async function sweep(id?: string): Promise<GlobalView> {
    if (disposed || running) {
      if (id) throw new Error('正在检查会话，请稍后再试')
      return globalView
    }
    running = true
    try {
      if (await orca.storage.get('mockFleetState') || !await globalEnabled()) {
        if (globalView.sessions.length || globalView.error) {
          globalView = { sessions: [] }
          orca.panels.post('guard.global', globalView)
        }
        return globalView
      }
      const payload = id ? { action: 'pause-global', id } : { action: 'sweep' }
      const result = JSON.parse(await invoke(payload)) as GlobalView
      if (result.error) throw new Error(result.error)
      if (disposed || !await globalEnabled()) return { sessions: [] }
      globalView = result
      orca.panels.post('guard.global', result)
      const alerts = result.sessions.filter(v => v.alert)
      if (alerts.length) await notify(orca, alerts.map(v => v.source + ' · ' + v.message).join('\n'))
      return result
    } catch (e) {
      const error = e instanceof Error ? e.message : '全局守护检查失败'
      if (!disposed && error !== globalView.error) {
        globalView = { ...globalView, error }
        orca.panels.post('guard.global', globalView)
        await notify(orca, error)
      }
      return globalView
    } finally {
      running = false
    }
  }

  function scheduleGlobal() {
    if (disposed || scheduled) return
    scheduled = setTimeout(() => {
      scheduled = null
      if (running) scheduleGlobal()
      else void sweep()
    }, 750)
  }
  const ready = poll()
  orca.panels.handle('fleet.globalGuard', async request => {
    await ready
    if (request?.action === 'list') return globalView
    if (request?.action !== 'pause-global' || !request.id) throw new Error('无效操作')
    return sweep(request.id)
  })
  orca.panels.handle('fleet.guard', async (request) => {
    await ready
    if (!request || !['scan', 'watch', 'auto', 'manual', 'stop', 'status'].includes(request.action)) {
      throw new Error('无效操作')
    }
    return check(request)
  })
  // Stagger the timers so a global scan never starves the manual guard.
  void ready.then(scheduleGlobal)
  const timer = setInterval(() => void poll(), POLL)
  const discovery = setInterval(scheduleGlobal, 10_000)
  for (const handle of [timer, discovery]) (handle as unknown as { unref?: () => void }).unref?.()
  return Object.assign(() => {
    disposed = true
    if (scheduled) clearTimeout(scheduled)
    clearInterval(timer)
    clearInterval(discovery)
  }, { scheduleGlobal })
}
