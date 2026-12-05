import { useCallback, useEffect, useState } from 'react';
import { token } from './themes/tokens';
import { useTheme } from './themes/ThemeProvider';
import { useAppShortcut } from './hooks/useAppShortcut';
import { SettingsView, type SettingsSectionId } from './features/settings/SettingsView';
import { UpdateNotice } from './features/settings/UpdateNotice';
import { ProvidersHome } from './features/providers/ProvidersHome';
import { UsageHome } from './features/usage/UsageHome';
import { SessionsHome } from './features/sessions/SessionsHome';
import { McpHome } from './features/mcp/McpHome';
import { SkillsHome } from './features/skills/SkillsHome';
import { WorkbenchHome } from './features/workbench/WorkbenchHome';
import { TitleBar } from './components/TitleBar';
import { AppNavigation, type AppTab } from './components/AppNavigation';
import { MENU_COMMANDS, type MenuCommand } from '../shared/menuCommands';

export function App() {
  const { resolved, setPreference } = useTheme();
  const [tab, setTab] = useState<AppTab>('providers');
  // Preserve the previous destination so closing Settings returns to it.
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId | null>(null);
  const [experimentalMode, setExperimentalMode] = useState(false);
  const showWorkbench = experimentalMode && (tab === 'workbench' || tab === 'sessions');

  useEffect(() => {
    let active = true;
    void window.aiopt.config.getAll().then((prefs) => {
      if (active) setExperimentalMode(prefs.experimentalMode);
    });
    const unsubscribe = window.aiopt.config.onChanged((prefs) => {
      setExperimentalMode(prefs.experimentalMode);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!experimentalMode && tab === 'workbench') setTab('providers');
  }, [experimentalMode, tab]);

  // One handler for the menu-command vocabulary, shared by the two entry points:
  // the native OS menu (pushed via `onMenuCommand`, already allowlist-validated in
  // preload) and the in-app title-bar MenuButton. Same commands, same behavior.
  const handleMenuCommand = useCallback((command: MenuCommand) => {
    if (command === MENU_COMMANDS.openSettings) setSettingsSection('general');
    else if (command === MENU_COMMANDS.showUsage) {
      setSettingsSection(null);
      setTab('usage');
    } else if (command === MENU_COMMANDS.showSkills) {
      setSettingsSection(null);
      setTab('skills');
    } else if (command === MENU_COMMANDS.showWorkbench) {
      if (!experimentalMode) return;
      setSettingsSection(null);
      setTab('workbench');
    } else if (command === MENU_COMMANDS.checkForUpdates) {
      setSettingsSection('about');
      void window.aiopt.update.check();
    } else if (command === MENU_COMMANDS.showAbout) setSettingsSection('about');
  }, [experimentalMode]);

  useEffect(() => window.aiopt.onMenuCommand(handleMenuCommand), [handleMenuCommand]);

  // The rebindable demo shortcut: flip between light and dark. This proves the
  // renderer `useAppShortcut` path end to end (the menu-backed shortcuts prove the
  // native-accelerator path). Setting an explicit preference resolves `system`.
  const toggleTheme = useCallback(
    () => setPreference(resolved === 'dark' ? 'light' : 'dark'),
    [resolved, setPreference],
  );
  useAppShortcut('toggle-theme', toggleTheme);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: token('bg'), color: token('text') }}>
      <TitleBar onCommand={handleMenuCommand} onQuit={() => window.aiopt.quit()} />
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <AppNavigation
          active={settingsSection !== null ? 'settings' : showWorkbench ? 'workbench' : tab}
          experimentalMode={experimentalMode}
          onSelect={(next) => {
            setSettingsSection(null);
            setTab(next);
          }}
          onSettings={() => setSettingsSection((current) => current === null ? 'general' : null)}
        />
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <UpdateNotice onOpen={() => setSettingsSection('about')} />
          {settingsSection !== null ? (
            <SettingsView
              active={settingsSection}
              onSelect={setSettingsSection}
              onClose={() => setSettingsSection(null)}
            />
          ) : showWorkbench ? (
            <WorkbenchHome initialView={tab === 'sessions' ? 'sessions' : 'chat'} />
          ) : tab === 'usage' ? (
            <UsageHome />
          ) : tab === 'sessions' ? (
            <SessionsHome />
          ) : tab === 'mcp' ? (
            <McpHome />
          ) : tab === 'skills' ? (
            <SkillsHome />
          ) : (
            <ProvidersHome />
          )}
        </div>
      </div>
    </div>
  );
}
