import {
  atom,
  Badge,
  Box,
  Button,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Slider,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { ChannelState, FleetState, WatermarkState } from './protocol'

const fleet = atom<FleetState | null>(null)
const busy = atom(false)
const activeTab = atom('activeTab', 'live', { persist: 'plugin' })
const modelQuery = atom('modelQuery', '')
const errorBanner = atom<string | null>(null)

// Add Custom CLI form atoms
const cliId = atom('cliId', '')
const cliName = atom('cliName', '')
const cliShort = atom('cliShort', '')
const cliBinary = atom('cliBinary', '')
const cliAuthCmd = atom('cliAuthCmd', '')
const cliAuthMatch = atom('cliAuthMatch', '')
const cliModelsCmd = atom('cliModelsCmd', '')
const cliEfforts = atom('cliEfforts', 'off, low, high, max')
const cliNote = atom('cliNote', '')

function watermarkTone(wm: WatermarkState): 'success' | 'accent' | 'warning' | 'danger' | 'neutral' {
  switch (wm) {
    case 'GREEN':
      return 'success'
    case 'HARVEST_SOON':
      return 'accent'
    case 'AMBER_THROTTLE':
      return 'warning'
    case 'RED_RESERVED':
      return 'danger'
    case 'UNKNOWN_QUOTA':
      return 'warning'
    default:
      return 'neutral'
  }
}

function watermarkLabel(wm: WatermarkState): string {
  switch (wm) {
    case 'GREEN':
      return 'GREEN · Ready'
    case 'HARVEST_SOON':
      return 'HARVEST · Resets Soon'
    case 'AMBER_THROTTLE':
      return 'AMBER · Throttle'
    case 'RED_RESERVED':
      return 'RED · Reserve Protected'
    case 'UNKNOWN_QUOTA':
      return 'QUOTA UNKNOWN · Excluded'
    case 'DISABLED':
      return 'PAUSED'
    case 'INACTIVE':
      return 'SIGNED OUT'
  }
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
    const next = await plugin.request('fleet.addCustomCli', {
      id,
      name: read(cliName).trim() || id,
      shortLabel: read(cliShort).trim() || id.slice(0, 4).toUpperCase(),
      binary: read(cliBinary).trim() || id,
      authCheckCmd: read(cliAuthCmd).trim(),
      authSuccessPattern: read(cliAuthMatch).trim(),
      listModelsCmd: read(cliModelsCmd).trim(),
      effortsCsv: read(cliEfforts).trim() || 'low, high',
      budgetNote: read(cliNote).trim()
    }, { timeoutMs: 120_000 })
    set(fleet, next)
    set(cliId, '')
    set(cliName, '')
    set(cliShort, '')
    set(cliBinary, '')
    set(cliAuthCmd, '')
    set(cliAuthMatch, '')
    set(cliModelsCmd, '')
    set(cliNote, '')
    set(activeTab, 'live')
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

function renderChannelCard(ch: ChannelState, query: string, policyEnabled: boolean) {
  const q = query.trim().toLowerCase()
  const filteredModels = q
    ? ch.models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.description.toLowerCase().includes(q) ||
          m.group.toLowerCase().includes(q)
      )
    : ch.models
  const visibleModels = filteredModels.slice(0, 18)

  return (
    <Card
      key={ch.id}
      title={`${ch.name}${ch.planType ? ` (${ch.planType})` : ''}`}
      description={ch.recommendation}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Badge tone={watermarkTone(ch.watermark)}>{watermarkLabel(ch.watermark)}</Badge>
          <Switch
            label="Use in Orchestrator"
            checked={policyEnabled}
            onChange={(checked) => void handleToggle(ch.id, checked)}
          />
        </Row>

        {ch.windows.map((w) => (
          <Box key={w.key} direction="column" gap="xs" padding="xs" background="muted" radius="sm">
            <Row justify="between" align="center">
              <Text size="xs" weight="semibold">
                {w.label}: {w.remainingPercent}% left
              </Text>
              <Text size="xs" muted>
                used {w.usedPercent}%{w.resetDescription ? ` · resets ${w.resetDescription}` : ''}
              </Text>
            </Row>
            <Progress label={w.label} labelHidden value={w.remainingPercent} />
            {w.resetsAtMs !== null ? (
              <Text size="xs" muted>
                Window resets <RelativeTime at={w.resetsAtMs} />
              </Text>
            ) : null}
          </Box>
        ))}

        {ch.resetCredits > 0 ? (
          <Text size="xs" tone="accent">
            Rate-limit reset credits available: {ch.resetCredits}
          </Text>
        ) : null}

        {ch.policyNote ? (
          <Text size="xs" muted>
            Note: {ch.policyNote}
          </Text>
        ) : null}

        <Collapsible
          title={`Models & Efforts (${ch.modelCount > 0 ? ch.modelCount : ch.efforts.length})`}
          description={ch.defaultModel ? `Default: ${ch.defaultModel}` : `Efforts: ${ch.efforts.join(', ') || 'default'}`}
        >
          <Stack gap="xs">
            {ch.efforts.length > 0 ? (
              <Row gap="xs" wrap align="center">
                <Text size="xs" muted>
                  Channel efforts:
                </Text>
                {ch.efforts.map((eff) => (
                  <Badge key={eff} tone="neutral">
                    {eff}
                  </Badge>
                ))}
              </Row>
            ) : null}

            {visibleModels.map((m) => (
              <Box key={m.id} direction="column" gap="xs" padding="xs" border radius="sm">
                <Row justify="between" align="center" wrap>
                  <Code>{m.id}</Code>
                  {m.recommended ? <Badge tone="success">Recommended</Badge> : null}
                </Row>
                {m.description ? (
                  <Text size="xs" muted>
                    {m.description}
                  </Text>
                ) : null}
                <Row gap="xs" wrap>
                  {m.efforts.map((eff) => (
                    <Badge key={eff} tone={eff === m.defaultEffort ? 'accent' : 'neutral'}>
                      {eff}
                    </Badge>
                  ))}
                </Row>
              </Box>
            ))}

            {filteredModels.length > visibleModels.length ? (
              <Text size="xs" muted>
                Showing {visibleModels.length} of {filteredModels.length} models — use the search box above to filter all {ch.modelCount} models.
              </Text>
            ) : null}
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

export default function QuotaFleetPanel() {
  const state = read(fleet)
  const loading = read(busy)
  const tab = read(activeTab)
  const query = read(modelQuery)
  const errText = read(errorBanner)

  if (!state) {
    return (
      <Stack gap="md" align="center">
        {errText ? <Text>{errText}</Text> : <Spinner label="Probing live AI subscriptions & models..." />}
        <Text size="sm" muted>
          Scanning Orca accounts and installed agent CLIs...
        </Text>
        {errText ? <Button disabled={loading} onPress={() => void refreshFleet()}>Retry</Button> : null}
      </Stack>
    )
  }

  const activeChannels = state.channels.filter((c) => c.authenticated)
  const inactiveChannels = state.channels.filter((c) => !c.authenticated)
  const customChannels = state.channels.filter((c) => c.source === 'custom-cli')

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Stack gap="none">
          <Heading level={2}>Quota Fleet</Heading>
          <Text size="xs" muted>
            Updated <RelativeTime at={state.updatedAtMs} />
          </Text>
        </Stack>
        <Row gap="xs">
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={loading}
            onPress={() => void refreshFleet(false)}
          >
            {loading ? 'Syncing...' : 'Refresh'}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="search"
            disabled={loading}
            tooltip="Force re-scan all CLI model lists"
            onPress={() => void refreshFleet(true)}
          >
            Scan Models
          </Button>
        </Row>
      </Row>

      {errText || state.probeError ? (
        <Box padding="xs" border="danger" radius="sm">
          <Text size="xs" tone="danger">
            {errText || state.probeError}
          </Text>
        </Box>
      ) : null}

      <Tabs label="Quota Fleet Views" value={tab} onChange={(v) => set(activeTab, v)}>
        <Tab value="live" label={`Live (${activeChannels.length})`} icon="gauge">
          <Stack gap="sm">
            <Input
              label="Filter models"
              labelHidden
              type="search"
              value={query}
              placeholder="Search models across channels (e.g. astra, gemini-4, deepseek, qwen)..."
              onChange={(v) => set(modelQuery, v)}
            />

            {activeChannels.length === 0 ? (
              <EmptyState
                icon="plug"
                title="No signed-in AI channels detected"
                description="Sign in via Orca Settings > AI Provider Accounts or your agent CLI, then press Refresh."
              />
            ) : (
              activeChannels.map((ch) => renderChannelCard(ch, query, !state.policy.disabledProviders.includes(ch.id)))
            )}

            {inactiveChannels.length > 0 ? (
              <Collapsible
                title={`Inactive / Signed-Out Channels (${inactiveChannels.length})`}
                description="Sign in to activate automatically — zero config needed"
              >
                <Stack gap="xs">
                  {inactiveChannels.map((ch) => (
                    <Box key={ch.id} direction="column" gap="none" padding="xs" background="muted" radius="sm">
                      <Row justify="between" align="center">
                        <Text size="xs" weight="semibold">
                          {ch.name}
                        </Text>
                        <Badge tone="neutral">{ch.installed ? 'Signed Out' : 'CLI Not Installed'}</Badge>
                      </Row>
                      {ch.statusError ? (
                        <Text size="xs" muted>
                          {ch.statusError}
                        </Text>
                      ) : null}
                    </Box>
                  ))}
                </Stack>
              </Collapsible>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="channels" label="Channels" icon="add">
          <Stack gap="md">
            <Card
              title="Add Custom CLI Channel"
              description="Orca-native providers (Codex, Claude, Gemini AGY, Cursor, Kimi, MiniMax, Grok) appear automatically on login. Add standalone CLIs (like cmd) here."
            >
              <Stack gap="sm">
                <Input
                  label="Channel ID"
                  value={read(cliId)}
                  placeholder="e.g. my-agent-cli"
                  onChange={(v) => set(cliId, v)}
                />
                <Row gap="xs">
                  <Input
                    label="Display Name"
                    value={read(cliName)}
                    placeholder="e.g. My Agent CLI"
                    onChange={(v) => set(cliName, v)}
                  />
                  <Input
                    label="Status Bar Short Label"
                    value={read(cliShort)}
                    placeholder="e.g. MYCLI"
                    maxLength={8}
                    onChange={(v) => set(cliShort, v)}
                  />
                </Row>
                <Input
                  label="Executable Binary"
                  value={read(cliBinary)}
                  placeholder="e.g. cmd"
                  onChange={(v) => set(cliBinary, v)}
                />
                <Input
                  label="Auth Check Command (optional)"
                  value={read(cliAuthCmd)}
                  placeholder="e.g. cmd status"
                  onChange={(v) => set(cliAuthCmd, v)}
                />
                <Input
                  label="Auth Success Substring (optional)"
                  value={read(cliAuthMatch)}
                  placeholder="e.g. Authentication verified"
                  onChange={(v) => set(cliAuthMatch, v)}
                />
                <Input
                  label="List Models Command (optional)"
                  value={read(cliModelsCmd)}
                  placeholder="e.g. cmd --list-models"
                  onChange={(v) => set(cliModelsCmd, v)}
                />
                <Input
                  label="Supported Efforts (comma-separated)"
                  value={read(cliEfforts)}
                  placeholder="off, low, high, max"
                  onChange={(v) => set(cliEfforts, v)}
                />
                <Input
                  label="Orchestrator Routing Note (optional)"
                  value={read(cliNote)}
                  placeholder="e.g. Prefer open-source Flash models"
                  onChange={(v) => set(cliNote, v)}
                />
                <Button icon="add" disabled={loading} onPress={() => void submitCustomCli()}>
                  Save & Probe Channel
                </Button>
              </Stack>
            </Card>

            <Separator />

            <Stack gap="xs">
              <Heading level={3}>Registered Custom CLIs ({customChannels.length})</Heading>
              {customChannels.map((ch) => (
                <Box key={ch.id} direction="row" justify="between" align="center" padding="xs" border radius="sm">
                  <Stack gap="none">
                    <Text size="xs" weight="semibold">
                      {ch.name} ({ch.id})
                    </Text>
                    <Text size="xs" muted>
                      {ch.modelCount} models · efforts: {ch.efforts.join(', ')}
                    </Text>
                  </Stack>
                  {ch.id !== 'command-code' ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      icon="delete"
                      onPress={() => void removeCustom(ch.id)}
                    >
                      Remove
                    </Button>
                  ) : (
                    <Badge tone="neutral">Built-in</Badge>
                  )}
                </Box>
              ))}
            </Stack>
          </Stack>
        </Tab>

        <Tab value="policy" label="Policy" icon="settings">
          <Stack gap="md">
            <Card
              title="Orchestrator Watermark Policy"
              description="Shared live with the global `quota-aware-orchestrator` skill (~/.config/quota-fleet/user-policy.json)."
            >
              <Stack gap="md">
                <Slider
                  label={`Interactive Reserve Floor (${state.policy.reserveFloorPercent}% kept untouched)`}
                  min={5}
                  max={50}
                  step={5}
                  showValue
                  value={state.policy.reserveFloorPercent}
                  onChange={(v) => void handlePolicyPatch({ reserveFloorPercent: v })}
                />
                <Slider
                  label={`Amber Throttle Warning (${state.policy.throttleWarnUsedPercent}% used -> Judge-only / lighter models)`}
                  min={25}
                  max={85}
                  step={5}
                  showValue
                  value={state.policy.throttleWarnUsedPercent}
                  onChange={(v) => void handlePolicyPatch({ throttleWarnUsedPercent: v })}
                />
                <Slider
                  label={`Near-Reset Harvest Window (${state.policy.nearResetMinutes} min before reset)`}
                  min={10}
                  max={90}
                  step={5}
                  showValue
                  value={state.policy.nearResetMinutes}
                  onChange={(v) => void handlePolicyPatch({ nearResetMinutes: v })}
                />
              </Stack>
            </Card>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
