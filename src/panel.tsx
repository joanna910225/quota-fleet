import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  EmptyState,
  IconButton,
  Input,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Slider,
  Spinner,
  Stack,
  Switch,
  Text,
  update,
  type OrcaNode,
  type PanelContext
} from 'orca'
import { recoveryPools, type RecoveryPolicy } from './protocol'
import { recoveryPanel, setupRecovery } from './recovery-panel'
import { computeChannelPace, formatPaceShort } from './pace'
import type { CapacityTier, ChannelState, FleetPolicy, FleetState, ModelSpec, PaceMode, PoolPaceSummary, QuotaWindow } from './protocol'

const MODELS_PER_PAGE = 3

const fleet = atom<FleetState | null>(null)
const busy = atom(false)
const showSettings = atom('showSettings', false)
const selectedModelByChannel = atom<Record<string, string>>('selectedModelByChannel', {}, { persist: 'plugin' })
const modelPageByChannel = atom<Record<string, number>>('modelPageByChannel', {})
const errorBanner = atom<string | null>(null)

// Optional Custom CLI form atoms (inside Settings drawer)
const cliId = atom('cliId', '')
const cliName = atom('cliName', '')
const cliShort = atom('cliShort', '')
const cliBinary = atom('cliBinary', '')
const cliAuthCmd = atom('cliAuthCmd', '')
const cliAuthMatch = atom('cliAuthMatch', '')
const cliModelsCmd = atom('cliModelsCmd', '')
const cliEfforts = atom('cliEfforts', 'low, high, max')
const cliNote = atom('cliNote', '')

function compactReset(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  // "Wed 3:29 PM" -> "Wed"
  const dow = s.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/i)
  if (dow) return dow[1]
  // "Dec 10 10:05" -> "Dec 10"
  const monthDay = s.match(/^([A-Z][a-z]{2}\s+\d{1,2})\b/)
  if (monthDay) return monthDay[1]
  // "in 6d 3h" -> "6d", "in 8 days" -> "8d", "in 2h 55m" -> "2h55m"
  if (/^in\s+/i.test(s)) {
    const body = s.replace(/^in\s+/i, '').trim()
    const daysMatch = body.match(/^(\d+)\s*(?:days?|d)\b/i)
    if (daysMatch && Number(daysMatch[1]) >= 2) return `${daysMatch[1]}d`
    return body
      .replace(/\s*days?\b/gi, 'd')
      .replace(/\s*hours?\b/gi, 'h')
      .replace(/\s*minutes?\b/gi, 'm')
      .replace(/\s+/g, '')
  }
  return s
}

function shortWindowLabel(raw: string): string {
  return raw
    .replace(/^5h (Session|Window)$/i, '5h')
    .replace(/^Weekly$/i, 'Wk')
    .replace(/^Monthly( Plan)?$/i, 'Mo')
    .replace(/^Gemini 5h$/i, '5h')
    .replace(/^Gemini Weekly$/i, 'Wk')
    .replace(/^Claude\/3P 5h$/i, '5h')
    .replace(/^Claude\/3P Weekly$/i, 'Wk')
}

function formatWin(w: QuotaWindow): string {
  const lbl = shortWindowLabel(w.label)
  const rst = compactReset(w.resetDescription)
  return `${lbl} ${w.remainingPercent}%${rst ? ` (${rst})` : ''}`
}

type QuotaDisplayLine = {
  text: string
  tone?: 'danger' | 'warning'
}

function poolLineTone(
  wins: QuotaWindow[],
  poolSummary: PoolPaceSummary | undefined,
  policy: FleetPolicy
): 'danger' | 'warning' | undefined {
  if (wins.length === 0) return undefined
  const maxAllowed = Math.max(5, 100 - policy.reserveFloorPercent)
  const worstUsed = Math.max(...wins.map((w) => w.usedPercent))
  if (worstUsed >= maxAllowed) return 'danger'
  if (poolSummary?.paceMode === 'CONSERVE') return 'warning'
  const waived = poolSummary?.paceMode === 'HAMMER' || poolSummary?.paceMode === 'PUSH'
  if (worstUsed >= policy.throttleWarnUsedPercent && !waived) return 'warning'
  return undefined
}

function formatQuotaLines(
  ch: ChannelState,
  poolPaces: Record<string, PoolPaceSummary>,
  effectivePace: number | null,
  policy: FleetPolicy
): QuotaDisplayLine[] {
  if (ch.windows.length === 0) {
    if (ch.watermark === 'UNMETERED') return [{ text: 'Ready (no % API)' }]
    if (ch.watermark === 'DISABLED') return [{ text: 'Paused' }]
    return [{ text: 'Quota telemetry unavailable — excluded', tone: 'warning' }]
  }

  const gemWins = ch.windows.filter((w) => w.pool === 'gemini')
  const threePWins = ch.windows.filter((w) => w.pool === '3p')
  if (gemWins.length > 0 && threePWins.length > 0) {
    const gemTag = poolPaces.gemini ? ` · ${formatPaceShort(poolPaces.gemini.pace)}` : ''
    const threePTag = poolPaces['3p'] ? ` · ${formatPaceShort(poolPaces['3p'].pace)}` : ''
    return [
      {
        text: `Gem: ${gemWins.map(formatWin).join(' · ')}${gemTag}`,
        tone: ch.watermark === 'RED_RESERVED' ? 'danger' : poolLineTone(gemWins, poolPaces.gemini, policy)
      },
      {
        text: `3P: ${threePWins.map(formatWin).join(' · ')}${threePTag}`,
        tone: ch.watermark === 'RED_RESERVED' ? 'danger' : poolLineTone(threePWins, poolPaces['3p'], policy)
      }
    ]
  }

  const defSummary = poolPaces.default
  const pVal = defSummary?.pace ?? effectivePace
  const paceTag = typeof pVal === 'number' ? ` · ${formatPaceShort(pVal)}` : ''
  const defaultTone =
    ch.watermark === 'RED_RESERVED'
      ? 'danger'
      : ch.watermark === 'AMBER_THROTTLE' || ch.watermark === 'UNKNOWN_QUOTA'
        ? 'warning'
        : poolLineTone(ch.windows, defSummary, policy)
  return [{ text: `${ch.windows.map(formatWin).join(' · ')}${paceTag}`, tone: defaultTone }]
}

function compactPlanMeta(ch: ChannelState): string {
  const parts: string[] = []
  if (ch.planType) {
    const cleaned = ch.planType
      .replace(/\bPlan\s*·\s*/i, '')
      .replace(/\bPlan\b/i, '')
      .replace(/^AGY\s+CLI$/i, '')
      .trim()
    if (cleaned) parts.push(cleaned)
  }
  if (ch.resetCredits > 0) {
    parts.push(`×${ch.resetCredits}`)
  }
  return parts.join(' · ')
}

function tinyModelName(channelId: string, fullId: string): string {
  let name = fullId.replace(/^commandcode\//, '')
  const slashIdx = name.indexOf('/')
  if (slashIdx >= 0) name = name.slice(slashIdx + 1)

  if (channelId === 'antigravity') {
    return name
      .replace(/^gemini-(\d+)-/, 'g$1-')
      .replace(/^gemini-pro-orchestrator-?/, 'orch-')
      .replace(/-$/, '')
      .replace(/^claude-/, '')
      .replace(/-5-5$/, '-5.5')
  }
  if (channelId === 'opencode2') {
    return name
      .replace(/^deepseek-/, 'ds-')
      .replace(/-preview$/, '')
  }
  return name
}

function tierLabel(tier: CapacityTier): string {
  if (tier === 'abundant') return '主力'
  if (tier === 'scarce') return '惜用'
  return '标准'
}

function nextTier(tier: CapacityTier): CapacityTier {
  if (tier === 'abundant') return 'standard'
  if (tier === 'standard') return 'scarce'
  return 'abundant'
}

function selectModelForChannel(channelId: string, modelId: string): void {
  update(selectedModelByChannel, (prev) => ({ ...prev, [channelId]: modelId }))
}

function stepModelPage(channelId: string, totalPages: number, delta: number): void {
  update(modelPageByChannel, (prev) => {
    const cur = prev[channelId] ?? 0
    const next = (((cur + delta) % totalPages) + totalPages) % totalPages
    return { ...prev, [channelId]: next }
  })
}

function resolveSelectedModel(ch: ChannelState, selectedMap: Record<string, string>): ModelSpec | null {
  if (ch.models.length === 0) return null
  const chosenId = selectedMap[ch.id] || ch.defaultModel
  if (chosenId) {
    const found = ch.models.find((m) => m.id === chosenId)
    if (found) return found
  }
  return ch.models[0]
}

async function refreshFleet(forceModels = false): Promise<void> {
  set(busy, true)
  set(errorBanner, null)
  try {
    const next = await plugin.request('fleet.get', { refresh: true, forceModels }, { timeoutMs: 120_000 })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  } finally {
    set(busy, false)
  }
}

async function handleToggle(providerId: string, enabled: boolean): Promise<void> {
  try {
    const next = await plugin.request('fleet.toggleChannel', { providerId, enabled })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  }
}

async function handleCycleTier(providerId: string, tier: CapacityTier): Promise<void> {
  try {
    const next = await plugin.request('fleet.setChannelTier', { providerId, tier })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  }
}

async function handleClearTrip(providerId: string): Promise<void> {
  try {
    const next = await plugin.request('fleet.clearTrip', { providerId })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  }
}

async function handlePolicyPatch(patch: RecoveryPolicy & {
  reserveFloorPercent?: number
  throttleWarnUsedPercent?: number
  nearResetMinutes?: number
}): Promise<void> {
  try {
    const next = await plugin.request('fleet.updatePolicy', patch)
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  }
}

async function submitCustomCli(): Promise<void> {
  const id = read(cliId).trim()
  if (!id) {
    set(errorBanner, 'Channel ID is required (e.g. my-cli).')
    return
  }
  set(busy, true)
  set(errorBanner, null)
  try {
    const next = await plugin.request(
      'fleet.addCustomCli',
      {
        id,
        name: read(cliName).trim() || id,
        shortLabel: read(cliShort).trim() || id.slice(0, 4).toUpperCase(),
        binary: read(cliBinary).trim() || id,
        authCheckCmd: read(cliAuthCmd).trim(),
        authSuccessPattern: read(cliAuthMatch).trim(),
        listModelsCmd: read(cliModelsCmd).trim(),
        effortsCsv: read(cliEfforts).trim() || 'low, high',
        budgetNote: read(cliNote).trim()
      },
      { timeoutMs: 120_000 }
    )
    set(fleet, next)
    set(cliId, '')
    set(cliName, '')
    set(cliShort, '')
    set(cliBinary, '')
    set(cliAuthCmd, '')
    set(cliAuthMatch, '')
    set(cliModelsCmd, '')
    set(cliNote, '')
    set(showSettings, false)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  } finally {
    set(busy, false)
  }
}

async function removeCustom(id: string): Promise<void> {
  set(busy, true)
  try {
    const next = await plugin.request('fleet.removeCustomCli', { id }, { timeoutMs: 120_000 })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  setupRecovery(ctx)
  ctx.subscriptions.push(plugin.on('fleet.changed', (next) => set(fleet, next)))
  void plugin.request('fleet.get', undefined, { timeoutMs: 120_000 }).then(
    (initial) => set(fleet, initial),
    (err) => set(errorBanner, err instanceof Error ? err.message : String(err))
  )
}

function renderPaceBadge(paceMode: PaceMode | null | undefined) {
  if (paceMode === 'HAMMER') return <Badge tone="accent">猛用</Badge>
  if (paceMode === 'PUSH') return <Badge tone="success">充裕</Badge>
  if (paceMode === 'CONSERVE') return <Badge tone="warning">省用</Badge>
  return null
}

function renderHarnessRow(
  ch: ChannelState,
  policy: FleetPolicy,
  policyEnabled: boolean,
  isTripped: boolean,
  selectedMap: Record<string, string>,
  pageMap: Record<string, number>
) {
  const activeModel = resolveSelectedModel(ch, selectedMap)
  const computedPace =
    ch.poolPaces && ch.pace !== undefined
      ? { pace: ch.pace ?? null, paceMode: ch.paceMode ?? null, poolPaces: ch.poolPaces }
      : computeChannelPace(ch.windows, policy.reserveFloorPercent)
  const quotaLines = formatQuotaLines(ch, computedPace.poolPaces, computedPace.pace, policy)
  const planMeta = compactPlanMeta(ch)
  const tier: CapacityTier = ch.tier || 'standard'

  const totalModels = ch.models.length
  const totalPages = Math.max(1, Math.ceil(totalModels / MODELS_PER_PAGE))
  const defaultPage = activeModel
    ? Math.max(0, Math.floor(ch.models.findIndex((m) => m.id === activeModel.id) / MODELS_PER_PAGE))
    : 0
  const pageIdx = Math.min(totalPages - 1, pageMap[ch.id] ?? defaultPage)
  const pageModels = ch.models.slice(pageIdx * MODELS_PER_PAGE, (pageIdx + 1) * MODELS_PER_PAGE)

  return (
    <Box key={ch.id} padding="xs" border radius="sm" gap="none">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Text size="xs" weight="semibold" truncate>
            {ch.name}
          </Text>
          <Text size="xs" muted truncate>
            <Link onPress={() => void handleCycleTier(ch.id, nextTier(tier))}>{`[${tierLabel(tier)}]`}</Link>
            {planMeta ? ` ${planMeta}` : ''}
          </Text>
          {isTripped ? (
            <Badge tone="danger">Cooldown</Badge>
          ) : ch.watermark === 'UNKNOWN_QUOTA' ? (
            <Badge tone="warning">No API</Badge>
          ) : ch.watermark === 'RED_RESERVED' ? (
            <Badge tone="danger">Reserve</Badge>
          ) : ch.watermark === 'AMBER_THROTTLE' ? (
            <Badge tone="warning">Throttle</Badge>
          ) : ch.watermark === 'HARVEST_SOON' ? (
            <Badge tone="accent">Harvest</Badge>
          ) : policyEnabled && ch.watermark === 'GREEN' ? (
            renderPaceBadge(computedPace.paceMode)
          ) : null}
          {isTripped ? (
            <Link onPress={() => void handleClearTrip(ch.id)}>Clear</Link>
          ) : null}
        </Row>
        <Switch
          label={policyEnabled ? 'On' : 'Off'}
          checked={policyEnabled}
          onChange={(checked) => void handleToggle(ch.id, checked)}
        />
      </Row>

      {quotaLines.map((line, i) => (
        <Text key={i} size="xs" tone={line.tone} muted={!policyEnabled} truncate>
          {line.text}
        </Text>
      ))}

      {ch.windows.filter(w => w.runwayMinutes != null).map(w => (
        <Text key={w.key} size="xs" tone={w.runwayMinutes! <= 15 ? 'warning' : undefined}>
          {w.label} · 按近期用量预计约 {w.runwayMinutes} 分钟耗尽
        </Text>
      ))}

      {pageModels.length > 0 && activeModel ? (
        <>
          <Text size="xs" muted truncate>
            {'models: '}
            {pageModels.flatMap((m, idx): OrcaNode[] => {
              const isSelected = m.id === activeModel.id
              const label = tinyModelName(ch.id, m.id)
              const node = isSelected ? (
                <Text key={m.id} size="xs" weight="semibold" tone="accent">
                  {`[${label}]`}
                </Text>
              ) : (
                <Link key={m.id} onPress={() => selectModelForChannel(ch.id, m.id)}>
                  {label}
                </Link>
              )
              return idx > 0 ? [' · ', node] : [node]
            })}
            {totalPages > 1
              ? [
                  '  ',
                  <Link key="next-page" onPress={() => stepModelPage(ch.id, totalPages, 1)}>
                    {`▸${pageIdx + 1}/${totalPages}`}
                  </Link>
                ]
              : null}
          </Text>
          {activeModel.intelligence != null || activeModel.planIncluded !== undefined ? (
            <Text size="xs" muted>
              {`Intelligence ${activeModel.intelligence ?? '暂无评分'}${activeModel.planIncluded === undefined
                ? '' : activeModel.planIncluded ? ' · 套餐内' : ' · 未确认套餐覆盖'}`}
            </Text>
          ) : null}
          <Text size="xs" muted truncate>
            {`efforts: ${(activeModel.efforts.length > 0 ? activeModel.efforts : ['default'])
              .map((e) => (e === activeModel.defaultEffort ? `${e}*` : e))
              .join(' · ')}`}
          </Text>
        </>
      ) : ch.efforts.length > 0 ? (
        <Text size="xs" muted truncate>
          {`efforts: ${ch.efforts.join(' · ')}`}
        </Text>
      ) : null}
    </Box>
  )
}

export default function QuotaFleetPanel() {
  const state = read(fleet)
  const loading = read(busy)
  const settingsOpen = read(showSettings)
  const selectedMap = read(selectedModelByChannel)
  const pageMap = read(modelPageByChannel)
  const errText = read(errorBanner)

  if (!state) {
    return (
      <Stack gap="sm" align="center">
        {errText ? <Text size="xs">{errText}</Text> : <Spinner label="Probing quotas..." />}
        {errText ? (
          <Button size="xs" disabled={loading} onPress={() => void refreshFleet()}>
            Retry
          </Button>
        ) : null}
      </Stack>
    )
  }

  const activeChannels = state.channels.filter((c) => c.authenticated)
  const inactiveChannels = state.channels.filter((c) => !c.authenticated)
  const customChannels = state.channels.filter((c) => c.source === 'custom-cli')
  const trippedProviders = state.policy.trippedProviders || {}

  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Text size="sm" weight="semibold">
            Quota Fleet
          </Text>
          <Text size="xs" muted>
            <RelativeTime at={state.updatedAtMs} />
          </Text>
        </Row>
        <Row gap="none">
          <IconButton
            size="xs"
            variant="ghost"
            icon="refresh"
            label="Refresh quotas"
            disabled={loading}
            onPress={() => void refreshFleet(false)}
          />
          <IconButton
            size="xs"
            variant="ghost"
            icon="search"
            label="Rescan models"
            disabled={loading}
            onPress={() => void refreshFleet(true)}
          />
          <IconButton
            size="xs"
            variant={settingsOpen ? 'outline' : 'ghost'}
            icon="settings"
            label="Policy and custom channels"
            onPress={() => update(showSettings, (v) => !v)}
          />
        </Row>
      </Row>

      {errText || state.probeError ? (
        <Box padding="xs" border="danger" radius="sm">
          <Text size="xs" tone="danger">
            {errText || state.probeError}
          </Text>
        </Box>
      ) : null}

      {recoveryPanel(state.policy.globalAutoGuard === true)}

      {activeChannels.length === 0 ? (
        <EmptyState
          icon="plug"
          title="No signed-in AI channels"
          description="Sign in via Orca Settings or CLI, then refresh."
        />
      ) : (
        <Stack gap="xs">
          {activeChannels.map((ch) =>
            renderHarnessRow(
              ch,
              state.policy,
              !state.policy.disabledProviders.includes(ch.id),
              Boolean(trippedProviders[ch.id]),
              selectedMap,
              pageMap
            )
          )}
        </Stack>
      )}

      {settingsOpen ? (
        <Box padding="xs" border radius="sm" gap="sm">
          <Switch label="全局默认自动守护" checked={state.policy.globalAutoGuard === true}
            onChange={value => void handlePolicyPatch({ globalAutoGuard: value })} />
          <Text size="xs" muted>自动保护本机各 Git 工作区正在执行和新开始的主聊天。保存本机摘要，额度中断时允许跨服务接管。关闭后保留手动守护。</Text>
          <Separator />
          <Text size="xs" weight="semibold">智能接管</Text>
          <Text size="xs" muted>按套餐和实时余量筛选，再按 Intelligence × √可用量排序。取最紧张的额度窗口，接管前重新核对。缺分模型作为后备。</Text>
          <Collapsible title="订阅相对容量">
            <Stack gap="xs">
              <Text size="xs" muted>以同类任务的可用量为基准。各池默认 1×，能完成两倍任务可设为 2×。仍受实时余量和保留线限制。</Text>
              {Object.entries(recoveryPools).map(([key, name]) => (
                <Slider key={key} label={name + ' · ' + (state.policy.recoveryCapacity?.[key] ?? 1) + '×'}
                  min={0.25} max={4} step={0.25} value={state.policy.recoveryCapacity?.[key] ?? 1}
                  onChange={n => void handlePolicyPatch({ recoveryCapacity: { [key]: n } })} />
              ))}
            </Stack>
          </Collapsible>
          <Separator />
          <Text size="xs" weight="semibold">
            Watermark Policy
          </Text>
          <Slider
            label={`Reserve Floor (${state.policy.reserveFloorPercent}%)`}
            min={5}
            max={50}
            step={5}
            showValue
            value={state.policy.reserveFloorPercent}
            onChange={(v) => void handlePolicyPatch({ reserveFloorPercent: v })}
          />
          <Slider
            label={`Amber Throttle (${state.policy.throttleWarnUsedPercent}% used)`}
            min={25}
            max={85}
            step={5}
            showValue
            value={state.policy.throttleWarnUsedPercent}
            onChange={(v) => void handlePolicyPatch({ reserveFloorPercent: undefined, throttleWarnUsedPercent: v })}
          />
          <Slider
            label={`Harvest Window (${state.policy.nearResetMinutes}m)`}
            min={10}
            max={90}
            step={5}
            showValue
            value={state.policy.nearResetMinutes}
            onChange={(v) => void handlePolicyPatch({ nearResetMinutes: v })}
          />

          <Separator />

          <Collapsible title="Add Custom CLI">
            <Stack gap="xs">
              <Input
                label="Channel ID"
                value={read(cliId)}
                placeholder="e.g. my-cli"
                onChange={(v) => set(cliId, v)}
              />
              <Row gap="xs">
                <Input
                  label="Display Name"
                  value={read(cliName)}
                  placeholder="My CLI"
                  onChange={(v) => set(cliName, v)}
                />
                <Input
                  label="Short Label"
                  value={read(cliShort)}
                  placeholder="MYCLI"
                  maxLength={8}
                  onChange={(v) => set(cliShort, v)}
                />
              </Row>
              <Input
                label="Binary"
                value={read(cliBinary)}
                placeholder="ollama"
                onChange={(v) => set(cliBinary, v)}
              />
              <Input
                label="Auth Check Cmd"
                value={read(cliAuthCmd)}
                placeholder="ollama -v"
                onChange={(v) => set(cliAuthCmd, v)}
              />
              <Input
                label="Auth Substring"
                value={read(cliAuthMatch)}
                placeholder="version"
                onChange={(v) => set(cliAuthMatch, v)}
              />
              <Input
                label="List Models Cmd"
                value={read(cliModelsCmd)}
                placeholder="ollama list"
                onChange={(v) => set(cliModelsCmd, v)}
              />
              <Input
                label="Efforts (CSV)"
                value={read(cliEfforts)}
                placeholder="low, high, max"
                onChange={(v) => set(cliEfforts, v)}
              />
              <Button size="xs" icon="add" disabled={loading} onPress={() => void submitCustomCli()}>
                Save & Probe Channel
              </Button>
            </Stack>
          </Collapsible>

          {customChannels.map((ch) => (
            <Row key={ch.id} justify="between" align="center">
              <Text size="xs">{ch.name}</Text>
              <Button size="xs" variant="ghost" tone="danger" onPress={() => void removeCustom(ch.id)}>
                Remove
              </Button>
            </Row>
          ))}

          {inactiveChannels.length > 0 ? (
            <Collapsible title={`Signed Out (${inactiveChannels.length})`}>
              <Stack gap="none">
                {inactiveChannels.map((ch) => (
                  <Text key={ch.id} size="xs" muted>
                    {`${ch.name}: ${ch.installed ? 'Signed out' : 'Not installed'}`}
                  </Text>
                ))}
              </Stack>
            </Collapsible>
          ) : null}
        </Box>
      ) : null}
    </Stack>
  )
}
