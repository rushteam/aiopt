import type { CSSProperties } from 'react';
import { fontSize, space, token } from '../themes/tokens';
import { MenuButton } from './title-bar/MenuButton';
import type { MenuCommand } from '../../shared/menuCommands';

/** Tall enough to clear the traffic lights (inset at y:16). Matches Cindy's ~36px. */
const MAC_TITLEBAR_HEIGHT = 40;
/** Left inset that clears the three inset traffic-light buttons before app chrome. */
const MAC_TRAFFIC_LIGHT_INSET = 72;

// The app mark — the same four-pointed sparkle as assets/mark.svg (packaged
// icon), inlined here so the title bar carries the brand without an external
// asset (keeps it clear of the img-src CSP and Vite static handling). Purely
// decorative and non-interactive, so it stays inside the drag region.
function BrandMark() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 512 512"
      aria-hidden="true"
      focusable="false"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <defs>
        <linearGradient id="titlebar-mark" x1="0.12" y1="0.08" x2="0.88" y2="0.92">
          <stop offset="0" stopColor={token('accent')} />
          <stop offset="1" stopColor={token('accentHover')} />
        </linearGradient>
      </defs>
      <g transform="translate(256,256) scale(1.5)">
        <path
          d="M 0 -148 C 42 -14.7, 14.7 -42, 148 0 C 14.7 42, 42 14.7, 0 148 C -42 14.7, -14.7 42, -148 0 C -14.7 -42, -42 -14.7, 0 -148 Z"
          fill="url(#titlebar-mark)"
        />
      </g>
    </svg>
  );
}

export function TitleBar({ onCommand, onQuit }: { onCommand: (command: MenuCommand) => void; onQuit: () => void }) {
  const isMac = window.aiopt.platform === 'darwin';

  return (
    <header
      style={{
        height: MAC_TITLEBAR_HEIGHT,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: space.md,
        paddingInline: space.xl,
        paddingLeft: isMac ? MAC_TRAFFIC_LIGHT_INSET + space.md : space.xl,
        borderBottom: `1px solid ${token('border')}`,
        background: token('surface'),
        // Keep the native traffic lights clear and the rest of the inset bar draggable.
        ...(isMac ? { WebkitAppRegion: 'drag' } : {}),
      } as CSSProperties}
    >
      <BrandMark />
      <span style={{ fontSize: fontSize.md, fontWeight: 700, marginRight: 'auto' }}>AiOpt</span>
      {isMac && <MenuButton onCommand={onCommand} onQuit={onQuit} />}
    </header>
  );
}
