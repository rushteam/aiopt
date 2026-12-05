// Shared layout for top-level tab screens (Providers / Skills / Usage / Workbench).
//
// Two modes:
//   · scroll — centered column, page scrolls (admin / browse surfaces)
//   · workspace — fills the viewport edge to edge, internal panes scroll (Workbench). Like an
//     IDE, it has no outer inset: the panes meet the window edges so chat and content get the room.
//
// Scroll screens share the horizontal inset and top rhythm so switching between them does not jump.

import type { CSSProperties, ReactNode } from 'react';
import { fontSize, space, token } from '../themes/tokens';

/** Horizontal inset and top offset under the title tab bar (px). */
export const TAB_SCREEN_INSET = space['2xl'];

/** Bottom inset on scroll screens — extra room when content extends past the viewport. */
export const TAB_SCREEN_SCROLL_BOTTOM = space['2xl'] * 2;

/** Max content width for all scroll tab screens (Providers / Skills / Usage). */
export const TAB_SCREEN_MAX_WIDTH = 980;

/** @deprecated Use {@link TAB_SCREEN_MAX_WIDTH} — kept as alias during migration. */
export const TAB_SCREEN_MAX_WIDTH_WIDE = TAB_SCREEN_MAX_WIDTH;

/** Space between major sections on scroll screens. */
export const tabScreenSectionStyle: CSSProperties = {
  marginBottom: TAB_SCREEN_INSET + space.md,
};

const scrollInnerStyle = (maxWidth: number): CSSProperties => ({
  maxWidth,
  margin: '0 auto',
  padding: `${TAB_SCREEN_INSET}px ${TAB_SCREEN_INSET}px ${TAB_SCREEN_SCROLL_BOTTOM}px`,
});

const workspaceRootStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
};

export function PageHeader({
  title,
  description,
  headingLevel = 1,
  actions,
}: {
  title: string;
  description?: string;
  headingLevel?: 1 | 2;
  actions?: ReactNode;
}) {
  const Heading = headingLevel === 2 ? 'h2' : 'h1';
  return (
    <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: space.lg, marginBottom: space['2xl'] }}>
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <Heading style={{ margin: 0, fontSize: fontSize.pageTitle, fontWeight: 650, lineHeight: 1.2, letterSpacing: '-0.025em' }}>{title}</Heading>
        {description && (
          <p style={{ margin: `${space.md}px 0 0`, maxWidth: '70ch', color: token('textMuted'), fontSize: fontSize.md, lineHeight: 1.55 }}>{description}</p>
        )}
      </div>
      {actions && <div style={{ display: 'flex', flexWrap: 'wrap', gap: space.md }}>{actions}</div>}
    </header>
  );
}

export function ScrollTabScreen({
  maxWidth = TAB_SCREEN_MAX_WIDTH,
  as: Container = 'main',
  children,
}: {
  maxWidth?: number;
  as?: 'main' | 'div';
  children: ReactNode;
}) {
  return (
    <Container style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
      <div style={scrollInnerStyle(maxWidth)}>{children}</div>
    </Container>
  );
}

export function WorkspaceTabScreen({ children }: { children: ReactNode }) {
  return <div style={workspaceRootStyle}>{children}</div>;
}
