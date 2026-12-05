// Agent bindings, the shared provider pool, and routing groups.

import { useMemo, useState } from 'react';
import { isCombinedProviderId } from '../../../shared/combinedProvider';
import { token, controlHeight, fontSize, radius, space } from '../../themes/tokens';
import { hoverBackground } from '../../lib/hover';
import { useT, type TranslateFn } from '../../i18n';
import { useProviders } from '../../hooks/useProviders';
import type { AgentSummary, ProviderSummary } from '../../../shared/ipc-channels';
import { AgentCard } from './AgentCard';
import { ProxyControlBar } from './ProxyControlBar';
import { ProviderCard } from './ProviderCard';
import { BindingPicker } from './BindingPicker';
import { AgentConfigDialog } from './AgentConfigDialog';
import { ProviderFormDialog } from './ProviderFormDialog';
import { PageHeader, ScrollTabScreen, tabScreenSectionStyle } from '../../components/TabScreenShell';
import { BindingProfileSwitcher } from './BindingProfileSwitcher';
import { AgentImportDialog } from './AgentImportDialog';
import { ProvidersSetupGuide } from './ProvidersSetupGuide';
import { shouldShowProvidersSetupGuide } from './providersSetupState';
import { RoutingGroupFormDialog } from './RoutingGroupFormDialog';
import { isRoutingGroupProviderId } from '../../../shared/routingGroups';
import { removeRoutingGroup } from '../../lib/providerStore';
import type { RoutingGroupSummary } from '../../../shared/routingGroups';
import { useRoutingStatus } from '../../hooks/useRoutingStatus';
import { RecentRoutingDrawer, RoutingGroupLiveStatus } from './RoutingStatusViews';
import { RoutingFlowPanel } from './RoutingFlowPanel';
import type { RoutingGroupStatus } from '../../../shared/routingStatus';

const PROVIDER_SECTIONS = [
  { id: 'agents', label: 'providers.agents.heading' },
  { id: 'pool', label: 'providers.pool.heading' },
  { id: 'routing', label: 'providers.routingGroup.heading' },
] as const;

type ProviderSection = (typeof PROVIDER_SECTIONS)[number]['id'];

type Dialog =
  | { kind: 'none' }
  | { kind: 'add' }
  | { kind: 'import' }
  | { kind: 'edit'; provider: ProviderSummary }
  | { kind: 'bind'; agent: AgentSummary }
  | { kind: 'config'; agent: AgentSummary }
  | { kind: 'routing-add' }
  | { kind: 'routing-edit'; group: RoutingGroupSummary }
  | { kind: 'routing-recent'; groupId?: string };

export function ProvidersHome() {
  const t = useT();
  const {
    providers,
    agents,
    proxyPort,
    loopbackBlocked,
    proxyEnvNoLoopbackBypass,
    routingGroups = [],
  } = useProviders();
  const [section, setSection] = useState<ProviderSection>('agents');
  const [dialog, setDialog] = useState<Dialog>({ kind: 'none' });
  const close = () => setDialog({ kind: 'none' });

  // Proxy mode is a routing decision, so its control lives here at the top of the Agents
  // section rather than in Settings. The control ALWAYS renders (it's the on/off switch);
  // its inner status/address row appears when the switch is on OR any binding is actually
  // proxied. `anyProxied` covers cross-format bindings, which route through the proxy even
  // with the switch off — that failure/liveness is exactly what a user needs to SEE.
  // `proxyPort !== null` reflects the live server (port and server are set/cleared together
  // in translationProxy), so it drives the running indicator inside the bar.
  const anyProxied = agents.some((a) => a.proxied);

  const realProviders = useMemo(
    () =>
      providers.filter(
        (p) => !isCombinedProviderId(p.id) && !isRoutingGroupProviderId(p.id),
      ),
    [providers],
  );
  const poolEmpty = realProviders.length === 0;

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents]);
  const hiddenAgents = useMemo(() => agents.filter((a) => !a.installed), [agents]);
  const unboundInstalled = useMemo(
    () => installedAgents.filter((a) => !a.binding),
    [installedAgents],
  );
  const [showHiddenAgents, setShowHiddenAgents] = useState(false);

  const showSetupGuide = shouldShowProvidersSetupGuide({ poolEmpty });
  const hasRouting = !poolEmpty || routingGroups.length > 0;

  return (
    <>
      <ScrollTabScreen>
        <PageHeader
          title={t('providers.title')}
          description={t('providers.subtitle')}
          actions={poolEmpty || section === 'agents' ? <BindingProfileSwitcher /> : undefined}
        />

        {!poolEmpty && (
          <div role="group" aria-label={t('providers.title')} style={sectionPickerStyle}>
            {PROVIDER_SECTIONS.map(({ id, label }) => {
              const active = section === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSection(id)}
                  {...hoverBackground(active ? token('bg') : 'transparent', token('surfaceHover'))}
                  style={{
                    ...sectionButtonStyle,
                    borderColor: active ? token('border') : 'transparent',
                    background: active ? token('bg') : 'transparent',
                    color: token(active ? 'text' : 'textMuted'),
                    fontWeight: active ? 650 : 500,
                  }}
                >
                  {t(label)}
                </button>
              );
            })}
          </div>
        )}

        {showSetupGuide && (
          <ProvidersSetupGuide
            poolEmpty={poolEmpty}
            installedAgents={installedAgents}
            unboundInstalled={unboundInstalled}
            hiddenAgentCount={hiddenAgents.length}
            onAddCustom={() => setDialog({ kind: 'add' })}
            onScanImport={() => setDialog({ kind: 'import' })}
            onBindAgent={(agent) => setDialog({ kind: 'bind', agent })}
            onShowHiddenAgents={() => setShowHiddenAgents(true)}
          />
        )}

        {poolEmpty && (
          <section style={tabScreenSectionStyle}>
            <PoolSection
              t={t}
              poolEmpty={poolEmpty}
              realProviders={realProviders}
              hideHeaderActions={showSetupGuide}
              onAdd={() => setDialog({ kind: 'add' })}
              onImport={() => setDialog({ kind: 'import' })}
            />
          </section>
        )}

        {(poolEmpty || section === 'agents') && (
          <section style={tabScreenSectionStyle}>
            <h2 className={poolEmpty ? undefined : 'sr-only'} style={sectionHeadingStyle}>{t('providers.agents.heading')}</h2>
            <ProxyControlBar proxyPort={proxyPort} anyProxied={anyProxied} />
            {/* Diagnostic only: AiOpt never changes the firewall itself. */}
            {loopbackBlocked && (
              <p
                role="alert"
                style={{
                  margin: '0 0 12px',
                  padding: '8px 12px',
                  fontSize: fontSize.sm,
                  color: token('danger'),
                  border: `1px solid ${token('danger')}`,
                  borderRadius: radius.md,
                }}
              >
                {t('providers.proxy.loopbackBlocked')}
              </p>
            )}
            {/* Diagnostic only: AiOpt never edits the user's environment. */}
            {proxyEnvNoLoopbackBypass && anyProxied && (
              <p
                role="status"
                style={{
                  margin: '0 0 12px',
                  padding: '8px 12px',
                  fontSize: fontSize.sm,
                  color: token('textMuted'),
                  border: `1px solid ${token('border')}`,
                  borderRadius: radius.md,
                }}
              >
                {t('providers.proxy.proxyEnvNoLoopback')}
              </p>
            )}
            {poolEmpty && installedAgents.length === 0 && (
              <p style={{ margin: '0 0 12px', fontSize: fontSize.sm, color: token('textMuted') }}>
                {t('providers.agents.waitingForProvider')}
              </p>
            )}
            {installedAgents.length === 0 && !poolEmpty && (
              <p style={{ margin: '0 0 12px', fontSize: fontSize.sm, color: token('textMuted') }}>
                {t('providers.agents.emptyInstalled')}
              </p>
            )}
            <div style={gridStyle}>
              {installedAgents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={agent}
                  providers={providers}
                  onChange={() => setDialog({ kind: 'bind', agent })}
                  onViewConfig={() => setDialog({ kind: 'config', agent })}
                />
              ))}
            </div>
            {hiddenAgents.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  onClick={() => setShowHiddenAgents((v) => !v)}
                  {...hoverBackground('transparent', token('surfaceHover'))}
                  style={{
                    padding: '4px 10px',
                    borderRadius: radius.sm,
                    border: `1px solid ${token('borderStrong')}`,
                    background: 'transparent',
                    color: token('textMuted'),
                    cursor: 'pointer',
                    fontSize: fontSize.sm,
                  }}
                >
                  {showHiddenAgents
                    ? t('providers.agents.hideNotDetected')
                    : t('providers.agents.showNotDetected').replace(
                        '{{count}}',
                        String(hiddenAgents.length),
                      )}
                </button>
                {showHiddenAgents && (
                  <div style={{ ...gridStyle, marginTop: 12, opacity: 0.92 }}>
                    {hiddenAgents.map((agent) => (
                      <AgentCard
                        key={agent.id}
                        agent={agent}
                        providers={providers}
                        onChange={() => setDialog({ kind: 'bind', agent })}
                        onViewConfig={() => setDialog({ kind: 'config', agent })}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {!poolEmpty && section === 'pool' && (
          <section>
            <PoolSection
              t={t}
              poolEmpty={poolEmpty}
              realProviders={realProviders}
              hideHeaderActions={false}
              onAdd={() => setDialog({ kind: 'add' })}
              onImport={() => setDialog({ kind: 'import' })}
              onEdit={(provider) => setDialog({ kind: 'edit', provider })}
            />
          </section>
        )}

        {hasRouting && (section === 'routing' || poolEmpty) && (
          <section style={{ ...tabScreenSectionStyle, marginTop: space['2xl'] }}>
            <RoutingGroupsSection
              t={t}
              groups={routingGroups}
              providers={providers}
              agents={agents}
              canAdd={!poolEmpty}
              onAdd={() => setDialog({ kind: 'routing-add' })}
              onEdit={(group) => setDialog({ kind: 'routing-edit', group })}
              onRecent={(groupId) => setDialog({ kind: 'routing-recent', groupId })}
            />
          </section>
        )}
      </ScrollTabScreen>

      {dialog.kind === 'add' && <ProviderFormDialog onClose={close} />}
      {dialog.kind === 'import' && <AgentImportDialog onClose={close} />}
      {dialog.kind === 'edit' && <ProviderFormDialog provider={dialog.provider} onClose={close} />}
      {dialog.kind === 'routing-add' && (
        <RoutingGroupFormDialog providers={providers} onClose={close} />
      )}
      {dialog.kind === 'routing-edit' && (
        <RoutingGroupFormDialog providers={providers} initial={dialog.group} onClose={close} />
      )}
      {dialog.kind === 'routing-recent' && (
        <RoutingRecentDialog
          groups={routingGroups}
          providers={providers}
          initialGroupId={dialog.groupId}
          onClose={close}
        />
      )}
      {dialog.kind === 'bind' && (
        <BindingPicker agent={dialog.agent} providers={providers} onClose={close} />
      )}
      {/* Re-read from the live snapshot, not the captured agent: the dialog shows which
          files exist, and a providersChanged push (a binding write, say) must reach it. */}
      {dialog.kind === 'config' && (
        <AgentConfigDialog
          agent={agents.find((a) => a.id === dialog.agent.id) ?? dialog.agent}
          onClose={close}
        />
      )}
    </>
  );
}

function RoutingRecentDialog({
  groups,
  providers,
  initialGroupId,
  onClose,
}: {
  groups: RoutingGroupSummary[];
  providers: ProviderSummary[];
  initialGroupId?: string;
  onClose: () => void;
}) {
  const { recent } = useRoutingStatus();
  return (
    <RecentRoutingDrawer
      recent={recent}
      groups={groups}
      providers={providers}
      initialGroupId={initialGroupId}
      onClose={onClose}
    />
  );
}

function RoutingGroupsSection({
  t,
  groups,
  providers,
  agents,
  canAdd,
  onAdd,
  onEdit,
  onRecent,
}: {
  t: TranslateFn;
  groups: RoutingGroupSummary[];
  providers: ProviderSummary[];
  agents: AgentSummary[];
  canAdd: boolean;
  onAdd: () => void;
  onEdit: (group: RoutingGroupSummary) => void;
  onRecent: (groupId?: string) => void;
}) {
  const status = useRoutingStatus();
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.lg, marginBottom: space.lg }}>
        <h2 style={{ ...sectionHeadingStyle, margin: 0 }}>{t('providers.routingGroup.heading')}</h2>
        {canAdd && (
          <button
            type="button"
            onClick={onAdd}
            {...hoverBackground('transparent', token('surfaceHover'))}
            style={addGhostStyle}
          >
            {t('providers.routingGroup.add')}
          </button>
        )}
        {groups.length > 0 && (
          <button
            type="button"
            onClick={() => onRecent()}
            {...hoverBackground('transparent', token('surfaceHover'))}
            style={addGhostStyle}
          >
            {t('providers.routingStatus.recent')}
          </button>
        )}
      </div>
      {groups.length === 0 ? (
        <p style={{ fontSize: fontSize.md, color: token('textMuted'), margin: 0 }}>
          {t('providers.routingGroup.empty')}
        </p>
      ) : (
        <>
        <RoutingFlowPanel
          t={t}
          groups={groups}
          agents={agents}
          providers={providers}
          status={status}
          onOpenRecent={(groupId) => onRecent(groupId)}
        />
        <div style={gridStyle}>
          {groups.map((group) => (
            <RoutingGroupCard
              key={group.id}
              group={group}
              status={status.groups.find((g) => g.groupId === group.id)}
              providers={providers}
              t={t}
              onEdit={() => onEdit(group)}
              onRecent={() => onRecent(group.id)}
            />
          ))}
        </div>
        </>
      )}
    </>
  );
}

function RoutingGroupCard({
  group,
  status,
  providers,
  t,
  onEdit,
  onRecent,
}: {
  group: RoutingGroupSummary;
  status: RoutingGroupStatus | undefined;
  providers: ProviderSummary[];
  t: TranslateFn;
  onEdit: () => void;
  onRecent: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <article
      style={{
        border: `1px solid ${token('border')}`,
        borderRadius: radius.lg,
        padding: space.lg,
        background: token('surface'),
        display: 'grid',
        gap: space.sm,
      }}
    >
      <strong style={{ fontSize: fontSize.md }}>{group.name}</strong>
      <p style={{ margin: 0, fontSize: fontSize.sm, color: token('textMuted') }}>
        {t('providers.routingGroup.cardMeta')
          .replace('{{count}}', String(group.members.length))
          .replace('{{strategy}}', t(`providers.routingGroup.strategies.${group.strategy}`))
          .replace('{{affinity}}', t(`providers.routingGroup.affinities.${group.affinity}`))}
      </p>
      <RoutingGroupLiveStatus group={group} status={status} providers={providers} t={t} />
      <div style={{ display: 'flex', gap: space.sm, marginTop: space.sm, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={onEdit}
          disabled={busy}
          {...hoverBackground('transparent', token('surfaceHover'))}
          style={addGhostStyle}
        >
          {t('providers.card.edit')}
        </button>
        <button
          type="button"
          onClick={onRecent}
          {...hoverBackground('transparent', token('surfaceHover'))}
          style={addGhostStyle}
        >
          {t('providers.routingStatus.recentShort')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void removeRoutingGroup(group.id).finally(() => setBusy(false));
          }}
          {...hoverBackground('transparent', token('surfaceHover'))}
          style={{ ...addGhostStyle, color: token('danger'), borderColor: token('danger') }}
        >
          {t('providers.card.delete')}
        </button>
      </div>
    </article>
  );
}

function PoolSection({
  t,
  poolEmpty,
  realProviders,
  hideHeaderActions,
  onAdd,
  onImport,
  onEdit,
}: {
  t: TranslateFn;
  poolEmpty: boolean;
  realProviders: ProviderSummary[];
  hideHeaderActions: boolean;
  onAdd: () => void;
  onImport: () => void;
  onEdit?: (provider: ProviderSummary) => void;
}) {
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.lg, marginBottom: space.lg }}>
        <h2 style={{ ...sectionHeadingStyle, margin: 0 }}>{t('providers.pool.heading')}</h2>
        {!hideHeaderActions && (
          <>
            <button
              type="button"
              onClick={onAdd}
              {...hoverBackground(token('accent'), token('accentHover'))}
              style={addPrimaryStyle}
            >
              {t('providers.addProvider')}
            </button>
            <button
              type="button"
              onClick={onImport}
              {...hoverBackground('transparent', token('surfaceHover'))}
              style={addGhostStyle}
            >
              {t('providers.import.scanAction')}
            </button>
          </>
        )}
      </div>
      {realProviders.length === 0 ? (
        <p style={{ fontSize: fontSize.md, color: token('textMuted'), margin: 0 }}>{t('providers.pool.empty')}</p>
      ) : (
        <div style={gridStyle}>
          {realProviders.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              onEdit={() => onEdit?.(provider)}
            />
          ))}
        </div>
      )}
    </>
  );
}

const sectionPickerStyle = {
  display: 'inline-flex',
  flexWrap: 'wrap',
  gap: space.xs,
  padding: space.xs,
  marginBottom: space['2xl'],
  borderRadius: radius.lg,
  background: token('surface'),
} as const;

const sectionButtonStyle = {
  minHeight: controlHeight.md,
  padding: `0 ${space.lg}px`,
  border: '1px solid transparent',
  borderRadius: radius.sm,
  cursor: 'pointer',
  fontSize: fontSize.base,
} as const;

const sectionHeadingStyle = {
  margin: '0 0 12px',
  fontSize: fontSize['2xl'],
  fontWeight: 600,
} as const;

const gridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 240px), 1fr))',
  gap: space.lg,
} as const;

// Shared metrics so the button doesn't resize when the pool goes from empty to filled.
// Deliberately the same metrics as AgentCard's action buttons (5px/12px, 13px, radius.sm)
// rather than the larger 8px/16px/14px it used to have: one ghost-button size across the
// screen, and a secondary action shouldn't be the biggest control on the page.
const addBase = {
  padding: '5px 12px',
  borderRadius: radius.sm,
  cursor: 'pointer',
  fontSize: fontSize.base,
} as const;

const addPrimaryStyle = {
  ...addBase,
  border: `1px solid ${token('accent')}`,
  background: token('accent'),
  color: token('accentText'),
} as const;

const addGhostStyle = {
  ...addBase,
  border: `1px solid ${token('borderStrong')}`,
  background: 'transparent',
  color: token('text'),
} as const;
