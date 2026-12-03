import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  EmptyState,
  IconButton,
  Input,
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
  type PanelContext
} from 'orca'
import type { ChannelState, FleetState, ModelSpec, QuotaWindow } from './protocol'

const fleet = atom<FleetState | null>(null)
const busy = atom(false)
const showSettings = atom('showSettings', false)
const selectedModelByChannel = atom<Record<string, string>>('selectedModelByChannel', {}, { persist: 'plugin' })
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

function shortWindowLabel(raw: string): string {
  return raw
    .replace(/^5h (Session|Window)$/i, '5h')
    .replace(/^Weekly$/i, 'Wk')
    .replace(/^Monthly( Plan)?$/i, 'Mo')
    .replace(/^Gemini 5h$/i, 'Gem 5h')
    .replace(/^Gemini Weekly$/i, 'Gem Wk')
    .replace(/^Claude\/3P 5h$/i, '3P 5h')
    .replace(/^Claude\/3P Weekly$/i, '3P Wk')
}

function formatOneWindow(w: QuotaWindow): string {
  const lbl = shortWindowLabel(w.label)
  const rst = w.resetDescription ? ` (${w.resetDescription})` : ''
  return `${lbl} ${w.remainingPercent}%${rst}`
}

function formatCompactQuotas(ch: ChannelState): string {
  if (ch.windows.length > 0) {
    const parts = ch.windows.map(formatOneWindow)
    if (ch.resetCredits > 0) {
      parts.push(`Reset ×${ch.resetCredits}`)
    }
    return parts.join(' · ')
  }
  if (ch.watermark === 'UNMETERED') return 'Ready (no % telemetry)'
  if (ch.watermark === 'DISABLED') return 'Paused'
  return 'Quota telemetry unavailable — excluded'
}

function shortModelName(fullId: string): string {
  const stripped = fullId.replace(/^commandcode\//, '')
  const slashIdx = stripped.indexOf('/')
  return slashIdx >= 0 ? stripped.slice(slashIdx + 1) : stripped
}

function selectModelForChannel(channelId: string, modelId: string): void {
  update(selectedModelByChannel, (prev) => ({ ...prev, [channelId]: modelId }))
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

async function handleClearTrip(providerId: string): Promise<void> {
  try {
    const next = await plugin.request('fleet.clearTrip', { providerId })
    set(fleet, next)
  } catch (err) {
    set(errorBanner, err instanceof Error ? err.message : String(err))
  }
}

async function handlePolicyPatch(patch: {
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
  ctx.subscriptions.push(plugin.on('fleet.changed', (next) => set(fleet, next)))
  void plugin.request('fleet.get', undefined, { timeoutMs: 120_000 }).then(
    (initial) => set(fleet, initial),
    (err) => set(errorBanner, err instanceof Error ? err.message : String(err))
  )
}

function renderHarnessRow(
  ch: ChannelState,
  policyEnabled: boolean,
  isTripped: boolean,
  selectedMap: Record<string, string>
) {
  const activeModel = resolveSelectedModel(ch, selectedMap)
  const topSlice = ch.models.slice(0, 16)
  const displayModels =
    activeModel && !topSlice.some((m) => m.id === activeModel.id)
      ? [activeModel, ...topSlice.slice(0, 15)]
      : topSlice
  const quotaTone =
    ch.watermark === 'RED_RESERVED'
      ? 'danger'
      : ch.watermark === 'AMBER_THROTTLE' || ch.watermark === 'UNKNOWN_QUOTA'
        ? 'warning'
        : undefined

  return (
    <Box key={ch.id} padding="xs" border radius="sm" gap="xs">
      <Row justify="between" align="center">
        <Row gap="xs" align="center" wrap>
          <Text size="xs" weight="semibold">
            {ch.name}
          </Text>
          {ch.planType ? (
            <Text size="xs" muted>
              {ch.planType}
            </Text>
          ) : null}
          {isTripped ? (
            <Badge tone="danger">Cooldown</Badge>
          ) : ch.watermark === 'UNKNOWN_QUOTA' ? (
            <Badge tone="warning">No Telemetry</Badge>
          ) : ch.watermark === 'RED_RESERVED' ? (
            <Badge tone="danger">Reserve</Badge>
          ) : ch.watermark === 'AMBER_THROTTLE' ? (
            <Badge tone="warning">Throttle</Badge>
          ) : ch.watermark === 'HARVEST_SOON' ? (
            <Badge tone="accent">Harvest</Badge>
          ) : !policyEnabled ? (
            <Badge tone="neutral">Off</Badge>
          ) : null}
          {isTripped ? (
            <Button size="xs" variant="outline" onPress={() => void handleClearTrip(ch.id)}>
              Clear Cooldown
            </Button>
          ) : null}
        </Row>
        <Switch label="On" checked={policyEnabled} onChange={(checked) => void handleToggle(ch.id, checked)} />
      </Row>

      <Text size="xs" tone={quotaTone} muted={!policyEnabled}>
        {formatCompactQuotas(ch)}
      </Text>

      {displayModels.length > 0 && activeModel ? (
        <Stack gap="none">
          <Box direction="row" scroll="x" gap="xs" align="center">
            <Text size="xs" muted>
              models:
            </Text>
            {displayModels.map((m) => {
              const selected = m.id === activeModel.id
              return (
                <Button
                  key={m.id}
                  size="xs"
                  variant={selected ? 'outline' : 'ghost'}
                  tone={selected ? 'accent' : 'neutral'}
                  tooltip={m.description ? `${m.id} — ${m.description}` : m.id}
                  onPress={() => selectModelForChannel(ch.id, m.id)}
                >
                  {shortModelName(m.id)}
                </Button>
              )
            })}
          </Box>
          <Text size="xs" muted>
            {`efforts (${shortModelName(activeModel.id)}): ${(activeModel.efforts.length > 0 ? activeModel.efforts : ['default'])
              .map((e) => (e === activeModel.defaultEffort ? `${e}*` : e))
              .join(' · ')}`}
          </Text>
        </Stack>
      ) : ch.efforts.length > 0 ? (
        <Text size="xs" muted>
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
              !state.policy.disabledProviders.includes(ch.id),
              Boolean(trippedProviders[ch.id]),
              selectedMap
            )
          )}
        </Stack>
      )}

      {settingsOpen ? (
        <Box padding="xs" border radius="sm" gap="sm">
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
            onChange={(v) => void handlePolicyPatch({ throttleWarnUsedPercent: v })}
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
