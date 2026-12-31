const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

// Crisp 32x32 fallback PNG (purple Rho mark) used only if tray.ico is absent.
const FALLBACK_ICON_DATA_URL = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">'
  + '<rect x="2" y="2" width="28" height="28" rx="7" fill="#5046c8"/>'
  + '<path d="M11 23.5 13.7 12.2a5.2 5.2 0 1 1 1.2 4.8" fill="none" stroke="#fff" stroke-linecap="round" stroke-width="2.8"/>'
  + '</svg>',
).toString('base64');

function readTrayPrefs(file, env = process.env, defaultCloseToTray = true) {
  if (env.RHO_DESKTOP_CLOSE_TO_TRAY === '0' || env.RHO_DESKTOP_CLOSE_TO_TRAY === 'false') {
    return { closeToTray: false };
  }
  if (env.RHO_DESKTOP_CLOSE_TO_TRAY === '1' || env.RHO_DESKTOP_CLOSE_TO_TRAY === 'true') {
    return { closeToTray: true };
  }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof data?.closeToTray === 'boolean') return { closeToTray: data.closeToTray };
  } catch { /* First launch or unreadable profile. */ }
  return { closeToTray: defaultCloseToTray };
}

function writeTrayPrefs(file, prefs) {
  try {
    writeFileSync(file, JSON.stringify({ closeToTray: Boolean(prefs.closeToTray) }) + '\n', { mode: 0o600 });
  } catch { /* Read-only profile must not break tray lifecycle. */ }
}

function resolveTrayIconPath(candidates = []) {
  for (const file of candidates) {
    if (file && existsSync(file)) return file;
  }
  return null;
}

function buildTooltip({ title = 'Rho', version, pid, running = true, text }) {
  if (version && pid) return text('{0} {1} · Running (PID {2})', title, version, pid);
  if (version) return text('{0} {1} · Running', title, version);
  return running ? text('{0} · Connecting to service…', title) : text('{0} · Idle', title);
}

function trayController({
  Tray,
  Menu,
  nativeImage,
  profile,
  iconCandidates = [],
  title = 'Rho',
  windows = process.platform === 'win32',
  env = process.env,
  text,
  getStatus,
  hasVisibleWindow,
  onShow,
  onHide,
  onOpenFolder,
  onNewWindow,
  onSwitchProfile,
  switchProfileLabel,
  onReconnect,
  onRestartService,
  onOpenLog,
  onOpenProjects,
  getUpdateItem,
  onQuitWindow,
  onStopServiceAndQuit,
  onPrefsChanged,
}) {
  const prefsFile = join(profile, 'tray.json');
  let prefs = readTrayPrefs(prefsFile, env, windows);
  let quitting = false;
  let tray = null;

  function loadIcon() {
    const file = resolveTrayIconPath(iconCandidates);
    if (file) {
      const img = nativeImage.createFromPath(file);
      if (img && !img.isEmpty?.()) return img;
    }
    return nativeImage.createFromDataURL(FALLBACK_ICON_DATA_URL);
  }

  function setCloseToTray(next) {
    const value = Boolean(next);
    if (value === prefs.closeToTray) return;
    prefs = { closeToTray: value };
    writeTrayPrefs(prefsFile, prefs);
    refresh();
    onPrefsChanged?.(prefs);
  }

  function menuTemplate() {
    const status = getStatus?.() || {};
    const statusLine = status.version
      ? (status.pid
          ? text('Connected Rho {0} (PID {1})', status.version, status.pid)
          : text('Connected Rho {0}', status.version))
      : text('Connecting to service…');
    const visible = Boolean(hasVisibleWindow?.());
    const updateItem = getUpdateItem?.() || null;
    const separator = { type: 'separator' };

    return [
      { id: 'tray-status', label: statusLine, enabled: false },
      ...(status.profileLabel ? [{ id: 'tray-profile', label: status.profileLabel, enabled: false }] : []),
      separator,
      { id: 'tray-show', label: text('Show Workspace'), click: () => onShow?.() },
      ...(visible && onHide ? [{ id: 'tray-hide', label: text('Hide to Tray'), click: () => onHide() }] : []),
      ...(onOpenFolder ? [{ id: 'tray-open-folder', label: text('Open Folder…'), click: () => onOpenFolder() }] : []),
      ...(onNewWindow ? [{ id: 'tray-new-window', label: text('New Workspace Window'), click: () => onNewWindow() }] : []),
      ...(onSwitchProfile && switchProfileLabel ? [{ id: 'tray-switch-profile', label: switchProfileLabel(), click: () => onSwitchProfile() }] : []),
      separator,
      {
        id: 'tray-close-to-tray',
        type: 'checkbox',
        checked: prefs.closeToTray,
        label: text('Minimize to Tray on Close'),
        click: item => setCloseToTray(item.checked),
      },
      separator,
      ...(onReconnect ? [{ id: 'tray-reconnect', label: text('Reconnect to Rho'), click: () => onReconnect() }] : []),
      ...(onRestartService ? [{ id: 'tray-restart-service', label: text('Restart Local Service…'), click: () => onRestartService() }] : []),
      ...(onOpenLog ? [{ id: 'tray-open-log', label: text('Open Service Log'), click: () => onOpenLog() }] : []),
      ...(onOpenProjects ? [{ id: 'tray-open-projects', label: text('Open Projects Folder'), click: () => onOpenProjects() }] : []),
      ...(updateItem ? [separator, updateItem] : []),
      separator,
      { id: 'tray-quit-window', label: text('Quit Window (Keep Service Running)'), click: () => onQuitWindow?.() },
      ...(onStopServiceAndQuit ? [{ id: 'tray-stop-quit', label: text('Stop Local Service & Quit…'), click: () => onStopServiceAndQuit() }] : []),
    ];
  }

  function refresh() {
    if (!tray || tray.isDestroyed?.()) return;
    const status = getStatus?.() || {};
    tray.setToolTip(buildTooltip({ title, version: status.version, pid: status.pid, text }));
    tray.setContextMenu(Menu.buildFromTemplate(menuTemplate()));
  }

  function ensure() {
    if (!windows || env.RHO_DESKTOP_NO_TRAY === '1') return null;
    if (tray && !tray.isDestroyed?.()) return tray;
    tray = new Tray(loadIcon());
    tray.on('click', () => onShow?.());
    tray.on('double-click', () => onShow?.());
    refresh();
    return tray;
  }

  function shouldHideOnClose(remainingMainWindows) {
    return Boolean(windows && tray && !tray.isDestroyed?.() && !quitting && prefs.closeToTray && remainingMainWindows <= 1);
  }

  function markQuitting() {
    quitting = true;
  }

  function destroy() {
    quitting = true;
    if (tray && !tray.isDestroyed?.()) {
      tray.destroy();
    }
    tray = null;
  }

  return {
    ensure,
    refresh,
    destroy,
    markQuitting,
    isQuitting: () => quitting,
    isCloseToTray: () => prefs.closeToTray,
    setCloseToTray,
    shouldHideOnClose,
    menuTemplate,
    hasTray: () => Boolean(tray && !tray.isDestroyed?.()),
  };
}

module.exports = {
  readTrayPrefs,
  writeTrayPrefs,
  resolveTrayIconPath,
  buildTooltip,
  trayController,
};
