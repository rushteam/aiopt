import type { CSSProperties, ReactNode } from 'react';
import { useT } from '../i18n';
import { controlHeight, fontSize, radius, space } from '../themes/tokens';
import './appNavigation.css';

export type AppTab = 'providers' | 'skills' | 'mcp' | 'usage' | 'sessions' | 'workbench';
type Destination = AppTab | 'settings';

const DESTINATIONS = [
  { id: 'workbench', labelKey: 'workbench.title' },
  { id: 'sessions', labelKey: 'sessions.title' },
  { id: 'providers', labelKey: 'providers.title' },
  { id: 'skills', labelKey: 'skills.title' },
  { id: 'mcp', labelKey: 'mcp.title' },
  { id: 'usage', labelKey: 'usage.title' },
] as const;

const ICONS: Record<Destination, ReactNode> = {
  workbench: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M3 9h18m-12 0v11" /></>,
  sessions: <><path d="M20 14a3 3 0 0 1-3 3H9l-5 3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z" /><path d="M8 9h8m-8 4h5" /></>,
  providers: <><rect x="3" y="4" width="18" height="6" rx="2" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 7h.01M7 17h.01" /></>,
  skills: <><path d="m12 3 9 5-9 5-9-5 9-5zm-9 9 9 5 9-5M3 16l9 5 9-5" /></>,
  mcp: <><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0zm6 9v4" /></>,
  usage: <><path d="M4 4v16h16M9 15v-3m5 3V7m5 8v-5" /></>,
  settings: <><path d="M4 7h4m4 0h8M4 17h8m4 0h4" /><circle cx="10" cy="7" r="2" /><circle cx="14" cy="17" r="2" /></>,
};

const metrics = {
  '--nav-gutter': `${space.md}px`,
  '--nav-inset': `${space.xl}px`,
  '--nav-gap': `${space.sm}px`,
  '--nav-height': `${controlHeight.md + space.xs}px`,
  '--nav-radius': `${radius.md}px`,
  '--nav-font': `${fontSize.base}px`,
} as CSSProperties;

export function AppNavigation({
  active,
  experimentalMode,
  onSelect,
  onSettings,
}: {
  active: Destination;
  experimentalMode: boolean;
  onSelect: (tab: AppTab) => void;
  onSettings: () => void;
}) {
  const t = useT();
  const compact = active === 'workbench' || active === 'settings';

  function item(id: Destination, labelKey: string, onClick: () => void) {
    const label = t(labelKey);
    return (
      <button
        key={id}
        type="button"
        className="app-navigation-item"
        aria-label={label}
        aria-current={id === active ? 'page' : undefined}
        title={label}
        onClick={onClick}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {ICONS[id]}
        </svg>
        <span>{label}</span>
      </button>
    );
  }

  return (
    <nav aria-label={t('titleBar.navigation')} className="app-navigation" data-compact={compact || undefined} style={metrics}>
      <div className="app-navigation-pages">
        {DESTINATIONS.filter(({ id }) => id === 'workbench' ? experimentalMode : id !== 'sessions' || !experimentalMode).map(({ id, labelKey }) =>
          item(id, labelKey, () => onSelect(id)),
        )}
      </div>
      <div className="app-navigation-footer">
        {item('settings', 'settings.title', onSettings)}
      </div>
    </nav>
  );
}
