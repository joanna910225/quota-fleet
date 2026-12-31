import { atom, Badge, Box, Button, plugin, read, RelativeTime, Row, set, Stack, Switch, Text, type PanelContext } from 'orca'
import type { Backup, GlobalView, GuardRequest, GuardView, SessionChoice } from './protocol'

const globalView = atom<GlobalView>({ sessions: [] })
const guard = atom<GuardView | null>(null)
const opened = atom(false)
const pending = atom(false)
const error = atom('')

export function setupRecovery(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('guard.global', next => set(globalView, next)))
  ctx.subscriptions.push(plugin.on('guard.changed', (next) => {
    set(guard, next)
    set(error, '')
  }))
}

async function act(request: GuardRequest) {
  if (read(pending)) return
  set(pending, true)
  set(error, '')
  try {
    let next = await plugin.request('fleet.guard', request, { timeoutMs: 120_000 })
    if (!next.active && request.action === 'status') {
      next = await plugin.request('fleet.guard', { action: 'scan' }, { timeoutMs: 20_000 })
    }
    set(guard, next)
  } catch (e) {
    set(error, e instanceof Error ? e.message : '操作未确认，请核对工作区')
  } finally {
    set(pending, false)
  }
}

function choice(row: SessionChoice, loading: boolean) {
  const pools = row.agent === 'antigravity' ? ['gemini', '3p'] : ['default']
  return (
    <Stack key={row.sid} gap="xs">
      <Text size="xs" truncate>{row.title}</Text>
      <Row gap="xs" align="center">
        <Text size="xs" muted>{row.agent} · {row.state}</Text>
        {pools.map(pool => (
          <Button size="xs" key={pool} disabled={loading} onPress={() => void act({
            action: 'watch', sid: row.sid, workspace: row.workspace, agent: row.agent, pool
          })}>{pool === 'default' ? '守护' : pool === '3p' ? '守护 Claude' : '守护 Gemini'}</Button>
        ))}
      </Row>
    </Stack>
  )
}

async function globalAction(id?: string) {
  try {
    const next = await plugin.request('fleet.globalGuard', id ? { action: 'pause-global', id } : { action: 'list' },
      { timeoutMs: 120_000 })
    set(globalView, next)
  } catch (e) {
    set(error, e instanceof Error ? e.message : '全局守护状态未知')
  }
}

function recommendation(target: Backup) {
  const q = target.quota
  const label = target.plan?.startsWith('AGY ') ? 'Antigravity' : target.plan
  return (
    <Stack gap="xs">
      <Text size="xs" weight="semibold">备用 {target.model}{target.effort ? ' #' + target.effort : ' (默认)'}</Text>
      <Text size="xs" muted>{label || target.agent} · Intelligence {target.intelligence ?? '暂无评分'} · 最低余量 {target.left}%</Text>
      {q ? <Text size="xs" muted>{q.window} 剩 {q.remaining}% · 容量 {q.capacity}×{q.pace == null ? '' : ' · Pace ' + q.pace + '×'}</Text> : null}
    </Stack>
  )
}

export function recoveryPanel(global: boolean) {
  const overview = read(globalView)
  const open = read(opened)
  const view = read(guard)
  const loading = read(pending)
  const err = read(error)
  const id = view?.id
  const target = view?.target
  const token = view?.token
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Button size="xs" variant="ghost" onPress={() => {
          set(opened, !open)
          if (!open) {
            if (global) void globalAction()
            void act({ action: 'status' })
          }
        }}>{open ? '收起守护' : '主会话守护'}</Button>
        {global ? <Badge tone="accent">全局守护 · {overview.sessions.length}</Badge> : view?.active ? (
          <Badge tone={view.auto ? 'accent' : 'neutral'}>{view.auto ? '自动接管' : '仅检查点'}</Badge>
        ) : null}
        {open ? <Button size="xs" disabled={loading} onPress={() => void act({ action: 'status' })}>
          {loading ? '处理中…' : '刷新会话'}
        </Button> : null}
      </Row>
      {open ? (
        <Box border radius="sm" padding="xs" gap="xs">
          <Text size="xs" muted>智能接管 · 按模型能力、套餐和实时余量选择备用池</Text>
          {err ? <Text size="xs" tone="danger">{err}</Text> : null}
          {global ? (
            <Stack gap="xs">
              <Text size="xs" weight="semibold">全局自动守护</Text>
              {overview.error ? <Text size="xs" tone="danger">{overview.error}</Text> : null}
              {overview.sessions.length === 0 ? <Text size="xs" muted>等待本机主聊天开始执行</Text> : null}
              {overview.sessions.map(item => (
                <Box key={item.id} border padding="xs" radius="sm" gap="xs">
                  {item.title ? <Text size="xs" weight="semibold" truncate>{item.title}</Text> : null}
                  <Text size="xs" truncate>{item.workspace?.split('/').pop()} · {item.source} · {item.sid?.slice(0, 8)}</Text>
                  <Text size="xs">{item.message}</Text>
                  {item.target ? recommendation(item.target) : null}
                  <Row justify="between" align="center">
                    <Badge tone={item.auto ? 'accent' : 'neutral'}>{item.auto ? '自动接管' : '仅检查点'}</Badge>
                    <Button size="xs" onPress={() => void globalAction(item.id)}>本次停止守护</Button>
                  </Row>
                </Box>
              ))}
              <Text size="xs" weight="semibold">手动守护</Text>
            </Stack>
          ) : null}
          {view ? <Text size="xs" weight="semibold">{view.message}</Text> : null}
          {view?.active && id ? (
            <Stack gap="xs">
              <Text size="xs" truncate>{view.workspace?.split('/').pop()} · {view.source} · {view.sid?.slice(0, 8)}</Text>
              <Text size="xs" muted>交接 {view.hops || 0}/2 {view.savedAt ? <RelativeTime at={view.savedAt} /> : null}</Text>
              {target ? recommendation(target) : null}
              <Text size="xs" muted>接管会在原工作区新开聊天，备用服务将读取任务摘要。自动模式仅用于本次执行，最多两次。</Text>
              {view.canArm || view.auto ? (
                <Switch label="额度中断时自动接管" checked={Boolean(view.auto)} disabled={loading}
                  onChange={enabled => void act({ action: 'auto', id, enabled })} />
              ) : null}
              <Row gap="xs">
                {view.canResume && token && target ? (
                  <Button size="xs" disabled={loading} onPress={() => void act({ action: 'manual', id, token, target })}>
                    {target.tier === 'scarce' ? '使用惜用池接管' : '交给备用 Agent'}
                  </Button>
                ) : null}
                <Button size="xs" disabled={loading} onPress={() => void act({ action: 'stop', id })}>停止守护</Button>
              </Row>
            </Stack>
          ) : (
            <Stack gap="xs">
              <Text size="xs" muted>{global ? '手动守护优先于全局设置，可单独指定来源池和接管方式。' : '选择后每 30 秒在本机保存该会话的需求、进度及 Git 文件列表。自动接管默认关闭。'}</Text>
              {view?.choices?.map(row => choice(row, loading))}
            </Stack>
          )}
        </Box>
      ) : null}
    </Stack>
  )
}
