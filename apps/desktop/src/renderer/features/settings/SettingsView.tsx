// Settings section navigation and the active panel.

import type { ComponentType } from 'react';
import { token, fontSize, radius, space } from '../../themes/tokens';
import { hoverBackground } from '../../lib/hover';
import { useT } from '../../i18n';
import { GeneralSection } from './GeneralSection';
import { ProvidersSettingsSection } from './ProvidersSettingsSection';
import { ShortcutsSection } from './ShortcutsSection';
import { AboutSection } from './AboutSection';

// NOTE: `AppearanceSection` (now folded into General) and `AccountSection` are
// intentionally not wired up yet — appearance lives under General, and Account is
// hidden until the sign-in feature ships. Both components are kept on disk so the
// entries can be restored without rebuilding them.
// Updates live inside About (version, update check and project link on one page).
export type SettingsSectionId = 'general' | 'providers' | 'shortcuts' | 'about';

interface SectionDef {
  id: SettingsSectionId;
  /** i18n key under `settings.sections`. */
  labelKey: string;
  Component: ComponentType;
}

const SECTIONS = [
  { id: 'general', labelKey: 'general', Component: GeneralSection },
  { id: 'providers', labelKey: 'providers', Component: ProvidersSettingsSection },
  { id: 'shortcuts', labelKey: 'shortcuts', Component: ShortcutsSection },
  { id: 'about', labelKey: 'about', Component: AboutSection },
] as const satisfies readonly SectionDef[];

const DEFAULT_SECTION = SECTIONS[0];

export function SettingsView({
  active,
  onSelect,
  onClose,
}: {
  active: SettingsSectionId;
  onSelect: (section: SettingsSectionId) => void;
  onClose: () => void;
}) {
  const t = useT();
  const ActivePanel = (SECTIONS.find((s) => s.id === active) ?? DEFAULT_SECTION).Component;

  return (
    <div
      style={{
        position: 'relative',
        display: 'grid',
        gridTemplateColumns: 'clamp(120px, 22vw, 200px) minmax(0, 1fr)',
        minHeight: 0,
        height: '100%',
        background: token('bg'),
        color: token('text'),
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={t('settings.close')}
        {...hoverBackground('transparent', token('surfaceHover'))}
        style={{
          position: 'absolute',
          top: space.md,
          right: space.md,
          zIndex: 1,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 28,
          height: 28,
          padding: 0,
          borderRadius: radius.sm,
          border: 'none',
          background: 'transparent',
          color: token('textMuted'),
          cursor: 'pointer',
          fontSize: fontSize.xl,
          lineHeight: 1,
        }}
      >
        ×
      </button>
      <nav
        style={{
          borderRight: `1px solid ${token('border')}`,
          background: token('surface'),
          padding: space.lg,
          display: 'flex',
          flexDirection: 'column',
          gap: space.xs,
        }}
      >
        <div style={{ marginBottom: 8 }}>
          <strong style={{ fontSize: fontSize.base, color: token('textMuted') }}>{t('settings.title')}</strong>
        </div>
        {SECTIONS.map((section) => {
          const selected = section.id === active;
          return (
            <button
              key={section.id}
              type="button"
              aria-current={selected ? 'page' : undefined}
              onClick={() => onSelect(section.id)}
              {...hoverBackground(
                selected ? token('surfaceHover') : 'transparent',
                token('surfaceHover'),
              )}
              style={{
                textAlign: 'left',
                padding: '8px 10px',
                borderRadius: radius.sm,
                border: 'none',
                cursor: 'pointer',
                fontSize: fontSize.md,
                fontWeight: selected ? 600 : 400,
                color: selected ? token('accent') : token('text'),
                background: selected ? token('surfaceHover') : 'transparent',
              }}
            >
              {t(`settings.sections.${section.labelKey}`)}
            </button>
          );
        })}
      </nav>
      <main style={{ padding: space['2xl'], overflowY: 'auto', minHeight: 0 }}>
        <ActivePanel />
      </main>
    </div>
  );
}
