const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, Tray } = require('electron');
const { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { serviceCommand, connect, localPage, place } = require('./service.cjs');
const { IncompatibleService, requires } = require('./compatibility.cjs');
const { retainedRuntime } = require('./runtime.cjs');
const { languageController } = require('./language.cjs');
const { chromeController, startupPage, TITLEBAR_HEIGHT } = require('./chrome.cjs');
const { trayController } = require('./tray.cjs');
const { DEFAULT_REPO, githubUpdateController } = require('./github-updates.cjs');
const { host, layout } = require('./platform.cjs');
const { hasFeed, desktopUpdates, canReplace } = require('./updates.cjs');

function parseCliOverrides(argv, packaged) {
  const args = packaged ? argv.slice(1) : argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--state-dir' && args[i + 1]) out.stateDir = resolve(args[++i]);
    else if (arg.startsWith('--state-dir=')) out.stateDir = resolve(arg.slice('--state-dir='.length));
    else if (arg === '--root' && args[i + 1]) out.projectsRoot = resolve(args[++i]);
    else if (arg.startsWith('--root=')) out.projectsRoot = resolve(arg.slice('--root='.length));
    else if (arg === '--user-data-dir' && args[i + 1]) out.userDataDir = resolve(args[++i]);
    else if (arg.startsWith('--user-data-dir=')) out.userDataDir = resolve(arg.slice('--user-data-dir='.length));
    else if (arg === '--profile' && args[i + 1]) out.profileName = args[++i];
    else if (arg.startsWith('--profile=')) out.profileName = arg.slice('--profile='.length);
  }
  return out;
}

const overrides = parseCliOverrides(process.argv, app.isPackaged);
if (overrides.stateDir) process.env.RHO_STATE_DIR = overrides.stateDir;
if (overrides.projectsRoot) process.env.RHO_PROJECTS_DIR = overrides.projectsRoot;
if (overrides.profileName) process.env.RHO_PROFILE = overrides.profileName;

// Chromium's profile must not share the service's configuration and state folder.
const home = process.env.RHO_HOME || app.getPath('home');
const baseLayout = layout(home);
const profile = overrides.userDataDir || baseLayout.profile;
const { logs, windows } = baseLayout;
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setPath('userData', profile);
if (windows) app.setAppUserModelId('org.yulab.rho.desktop');
let cli;
const bookmark = join(profile, 'last-place');
const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, 'preload.cjs') };
const workspaces = new Map();
const companions = new Map();
const verifiedOrigins = new Set();
let startup;
let opening;
let language;
let chrome;
let tray;
let githubUpdates;
let currentServiceStatus = { version: undefined, pid: undefined };
const pendingFolders = [];
const text = (...args) => language.text(...args);
let serviceLabel = () => text('Connecting to service…');

function syncVerifiedOrigins() {
  verifiedOrigins.clear();
  for (const target of workspaces.values()) if (target?.origin) verifiedOrigins.add(target.origin);
  for (const target of companions.values()) if (target?.origin) verifiedOrigins.add(target.origin);
}

function isTrustedOrigin(rawUrl) {
  if (!rawUrl) return false;
  const parsed = URL.parse(rawUrl);
  return Boolean(parsed && verifiedOrigins.has(parsed.origin));
}

function isSafeExternalLink(rawUrl) {
  const link = URL.parse(rawUrl);
  return Boolean(link && link.protocol === 'https:' && !link.username && !link.password);
}

function attachContextMenu(contents) {
  contents.on('context-menu', (_event, params) => {
    const items = [];
    if (params.isEditable) {
      items.push(
        { role: 'undo', label: text('Undo'), enabled: params.editFlags.canUndo },
        { role: 'redo', label: text('Redo'), enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', label: text('Cut'), enabled: params.editFlags.canCut },
        { role: 'copy', label: text('Copy'), enabled: params.editFlags.canCopy },
        { role: 'paste', label: text('Paste'), enabled: params.editFlags.canPaste },
        { role: 'delete', label: text('Delete'), enabled: params.editFlags.canDelete },
        { type: 'separator' },
        { role: 'selectAll', label: text('Select All'), enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      items.push({ role: 'copy', label: text('Copy') });
    }
    if (params.linkURL && isSafeExternalLink(params.linkURL)) {
      if (items.length) items.push({ type: 'separator' });
      items.push(
        { label: text('Open Link Externally'), click: () => void shell.openExternal(params.linkURL).catch(() => {}) },
        { label: text('Copy Link Address'), click: () => clipboard.writeText(params.linkURL) },
      );
    }
    if (!items.length) return;
    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
  });
}

function protect(contents, target) {
  language.observe(contents, target);
  attachContextMenu(contents);
  const guard = event => {
    if (event.isMainFrame && !localPage(event.url, target.origin)) event.preventDefault();
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.setWindowOpenHandler(({ url }) => {
    if (localPage(url, target.origin)) {
      return { action: 'allow', overrideBrowserWindowOptions: { ...chrome.companionOptions(), webPreferences } };
    }
    if (isSafeExternalLink(url)) {
      void shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  contents.on('did-create-window', child => {
    const { origin, version, state } = target;
    const childTarget = { origin, version, state };
    companions.set(child, childTarget);
    syncVerifiedOrigins();
    child.on('focus', () => showVersion(version));
    child.on('closed', () => {
      companions.delete(child);
      syncVerifiedOrigins();
    });
    chrome.observe(child, childTarget);
    protect(child.webContents, childTarget);
  });
}

function lastPlace(projects) {
  try {
    const hash = place(readFileSync(bookmark, 'utf8'));
    if (projects.has(new URLSearchParams(hash.slice(1)).get('project'))) return hash;
  } catch { /* First launch or unavailable profile. */ }
  return '';
}

function showVersion(version, pid) {
  currentServiceStatus = { version, pid: pid ?? currentServiceStatus.pid };
  serviceLabel = () => version ? text('Connected Rho {0}', version) : text('Service version unknown');
  const item = Menu.getApplicationMenu()?.getMenuItemById('service-version');
  if (item) item.label = serviceLabel();
  tray?.refresh();
}

function workspaceFrame() {
  const anchor = [...workspaces.keys()].at(-1);
  const { options, maximized } = chrome.workspaceOptions(anchor);
  const win = new BrowserWindow({ ...options, webPreferences });
  if (windows) {
    // The constructor and setBounds round the overlay frame differently.
    // Restore the saved client dimensions before making the window visible.
    const { width, height } = options;
    const { x, y } = win.getBounds();
    win.setBounds({ x: options.x ?? x, y: options.y ?? y, width, height });
  }
  return { win, maximized };
}

const blockNavigation = event => event.preventDefault();

async function firstCopy() {
  Menu.setApplicationMenu(null);
  startup = workspaceFrame();
  const { win, maximized } = startup;
  const contents = win.webContents;
  contents.on('will-navigate', blockNavigation);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL(startupPage(chrome.currentTheme()));
  contents.send('rho-desktop:startup', text('Copying local service files…'));
  if (maximized) win.maximize();
  win.show();
  const verifying = text('Verifying local service files…');
  return (done, total) => {
    if (win.isDestroyed()) throw new Error('Startup window closed.');
    if (total) contents.send('rho-desktop:startup', verifying, done, total);
  };
}

function createWorkspace(origin, state, version, pid) {
  const frame = startup ?? workspaceFrame();
  const { win } = frame;
  if (startup) {
    win.webContents.off('will-navigate', blockNavigation);
    startup = undefined;
  }
  const target = { origin, state, version, pid };
  workspaces.set(win, target);
  syncVerifiedOrigins();
  chrome.observe(win, target, { persistBounds: true });
  protect(win.webContents, target);
  win.on('focus', () => {
    showVersion(target.version, target.pid);
    workspaces.delete(win);
    workspaces.set(win, target);
  });
  win.on('show', () => tray?.refresh());
  win.on('hide', () => tray?.refresh());
  let lastLocation;
  win.on('close', event => {
    try { lastLocation = place(new URL(win.webContents.getURL()).hash); }
    catch { lastLocation = undefined; }
    if (lastLocation !== undefined) {
      try { writeFileSync(bookmark, lastLocation, { mode: 0o600 }); }
      catch { /* Closing never depends on saving a bookmark. */ }
    }
    if (tray?.shouldHideOnClose(workspaces.size)) {
      event.preventDefault();
      win.hide();
      tray.refresh();
    }
  });
  win.on('closed', () => {
    workspaces.delete(win);
    syncVerifiedOrigins();
    tray?.refresh();
    if (workspaces.size || lastLocation === undefined) return;
    try { writeFileSync(bookmark, lastLocation, { mode: 0o600 }); }
    catch { /* Closing never depends on saving a bookmark. */ }
  });
  return frame;
}

async function show(folder, reload, { forceNewWindow = false } = {}) {
  const target = workspaces.get(reload);
  const { origin, projects, project, state, version, pid } = await connect(cli, folder, target?.state);
  if (reload?.isDestroyed() || startup?.win.isDestroyed()) return;
  if (target) {
    Object.assign(target, { origin, version, pid });
    syncVerifiedOrigins();
  }
  showVersion(version, pid);
  // A freshly registered folder is absent from an existing tab's project list.
  // Opening a separate document also preserves any draft in the current window.
  const alreadyShown = !!startup;
  const created = reload ? null : createWorkspace(origin, state, version, pid);
  const win = reload ?? created.win;
  const hash = project ? '#project=' + encodeURIComponent(project)
    : reload ? place(new URL(win.webContents.getURL()).hash)
      : forceNewWindow ? '' : lastPlace(projects);
  // Loading the same URL with a fragment can be a same-document navigation.
  // Reload it explicitly so the WebUI subscribes to the answering service again.
  if (reload && localPage(win.webContents.getURL(), origin)) {
    win.webContents.reload();
    return;
  }
  try {
    await win.loadURL(origin + '/' + hash);
    if (!win.isDestroyed() && !alreadyShown) {
      if (created?.maximized) win.maximize();
      win.show();
    }
  } catch (error) {
    if (win.isDestroyed()) return;
    if (!reload) win.destroy();
    throw error;
  }
}

async function openWorkspace(folder, reload, opts = {}) {
  if (opening) return;
  const recent = [...workspaces.keys()].at(-1);
  if (recent && !folder && !reload && !opts.forceNewWindow) {
    if (recent.isMinimized()) recent.restore();
    recent.show();
    recent.focus();
    tray?.refresh();
    return;
  }
  opening = true;
  try {
    for (;;) {
      try { await show(folder, reload, opts); return; }
      catch (error) {
        const incompatible = error instanceof IncompatibleService;
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message: incompatible ? text('This Rho service does not support the desktop interface.')
            : folder ? text('Rho could not open this folder.') : text('Rho could not connect to its local service.'),
          detail: incompatible
            ? text('Rho Desktop needs API {0} with project listing and opening. Keep using the current service in your browser or CLI. Switch to a compatible version when your work is finished. No service was stopped.', requires.apiVersion)
            : folder ? text('Check that the folder is available and that you have access to it.')
            : text('Check the service log in {0} and try again. Existing sessions have been left running.', logs),
          buttons: [text('Try Again'), text('Cancel')], cancelId: 1,
        });
        if (response !== 0) {
          if (startup || !BrowserWindow.getAllWindows().length) app.quit();
          return;
        }
      }
    }
  } finally { opening = false; }
}

async function chooseProject() {
  const { filePaths, canceled } = await dialog.showOpenDialog({
    title: text('Open a project folder in Rho'), properties: ['openDirectory'],
  });
  if (!canceled) await openWorkspace(filePaths[0]);
}

async function restartLocalService() {
  if (!cli) return;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: text('Restart local Rho service?'),
    detail: text('Save any pending document edits first. Active R and Python sessions are kept running while the Rho service restarts and reconnects.'),
    buttons: [text('Restart Service'), text('Cancel')],
    cancelId: 1,
    defaultId: 1,
  });
  if (response !== 0) return;
  const active = [...workspaces.keys()].filter(win => !win.isDestroyed());
  const targetState = active.length ? workspaces.get(active.at(-1))?.state : undefined;
  const stateArgs = targetState ? ['--state-dir', targetState] : [];
  try {
    const current = (await cli('--status', ...stateArgs)).status;
    if (current.running) await cli('--stop', ...stateArgs);
    if (!active.length) await openWorkspace();
    else for (const win of active) await openWorkspace(undefined, win);
  } catch (error) {
    dialog.showErrorBox(text('Could not restart the local Rho service.'), error?.message || logs);
  }
}

async function stopLocalServiceAndQuit() {
  if (!cli) return;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: text('Stop local Rho service and quit?'),
    detail: text('Save pending edits before stopping. Stopping the service closes the local backend for this profile.'),
    buttons: [text('Stop & Quit'), text('Cancel')],
    cancelId: 1,
    defaultId: 1,
  });
  if (response !== 0) return;
  const recent = [...workspaces.keys()].at(-1);
  const targetState = recent ? workspaces.get(recent)?.state : undefined;
  const stateArgs = targetState ? ['--state-dir', targetState] : [];
  try {
    const current = (await cli('--status', ...stateArgs)).status;
    if (current.running) await cli('--stop', ...stateArgs);
    app.quit();
  } catch (error) {
    dialog.showErrorBox(text('Could not stop the local Rho service.'), error?.message || logs);
  }
}

function openServiceLog() {
  const recent = [...workspaces.keys()].at(-1);
  const targetState = recent ? workspaces.get(recent)?.state : undefined;
  const candidate = targetState && existsSync(join(targetState, 'rho.log'))
    ? join(targetState, 'rho.log')
    : existsSync(join(logs, 'rho.log')) ? join(logs, 'rho.log') : logs;
  void shell.openPath(candidate);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (cli) void openWorkspace(); });
  app.on('open-file', (event, targetPath) => {
    event.preventDefault();
    try {
      if (!statSync(targetPath).isDirectory()) return;
    } catch { return; }
    if (app.isReady() && cli) void openWorkspace(targetPath);
    else pendingFolders.push(targetPath);
  });
  app.on('before-quit', () => {
    githubUpdates?.dispose();
    tray?.destroy();
  });
  // On Windows closing the last window should release the shell executable
  // unless it was hidden to the system tray. On macOS Dock activation reopens observation.
  app.on('window-all-closed', () => {
    // During the first copy, let the current batch drain and remove the
    // staging directory before quitting. No service has been started yet.
    if (windows && (!startup || cli) && (!tray?.hasTray() || tray.isQuitting())) app.quit();
  });
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
      if (permission === 'clipboard-sanitized-write' || permission === 'clipboard-read') {
        return isTrustedOrigin(requestingOrigin);
      }
      return false;
    });
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      const originUrl = details?.requestingUrl || contents?.getURL?.();
      if ((permission === 'clipboard-sanitized-write' || permission === 'clipboard-read') && isTrustedOrigin(originUrl)) {
        callback(true);
        return;
      }
      callback(false);
    });
    session.defaultSession.on('will-download', (event, _item, contents) => {
      if (!isTrustedOrigin(contents?.getURL?.())) event.preventDefault();
    });
    let bundled, updateMenu, downloadProgress;
    const role = (role, label) => ({ role, label: text(label) });
    const separator = { type: 'separator' };
    function renderMenu() {
      const updateItems = updateMenu?.submenu.map(item => ({
        ...item, label: item.id === 'update-status' && downloadProgress ? downloadProgress() : item.label,
      }));
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        ...(windows ? [] : [{ role: 'appMenu', label: 'Rho', submenu: [
          role('about', 'About Rho'), separator, { ...role('services', 'Services'), submenu: [] }, separator,
          role('hide', 'Hide Rho'), role('hideOthers', 'Hide Others'), role('unhide', 'Show All'),
          separator, role('quit', 'Quit Rho'),
        ] }]),
        { label: text('File'), submenu: [
          { id: 'open-folder', label: text('Open Folder…'), accelerator: 'CmdOrCtrl+O', click: chooseProject },
          { id: 'new-window', label: text('New Workspace Window'), accelerator: 'CmdOrCtrl+Shift+N', click: () => openWorkspace(undefined, undefined, { forceNewWindow: true }) },
          { label: text('Show Workspace'), accelerator: 'CmdOrCtrl+1', click: () => openWorkspace() },
          separator, role('close', 'Close'), ...(windows ? [role('quit', 'Quit Rho')] : []),
        ] },
        { role: 'editMenu', label: text('Edit'), submenu: [
          role('undo', 'Undo'), role('redo', 'Redo'), separator, role('cut', 'Cut'), role('copy', 'Copy'),
          role('paste', 'Paste'), role('pasteAndMatchStyle', 'Paste and Match Style'), role('delete', 'Delete'),
          role('selectAll', 'Select All'),
          ...(windows ? [] : [separator, { label: text('Speech'), submenu: [
            role('startSpeaking', 'Start Speaking'), role('stopSpeaking', 'Stop Speaking'),
          ] }]),
        ] },
        { label: text('View'), submenu: [
          { id: 'reconnect', label: text('Reconnect to Rho'), accelerator: 'CmdOrCtrl+R', click: (_item, win) => {
            if (win && !workspaces.has(win)) win.webContents.reload();
            else void openWorkspace(undefined, win);
          } },
          { id: 'language', label: text('Language'), submenu: language.options() },
          separator, role('resetZoom', 'Actual Size'), role('zoomIn', 'Zoom In'), role('zoomOut', 'Zoom Out'),
          separator, role('togglefullscreen', 'Toggle Full Screen'),
          { id: 'toggle-devtools', label: text('Toggle Developer Tools'), accelerator: 'CmdOrCtrl+Shift+I', click: (_item, win) => {
            if (win && !win.isDestroyed()) win.webContents.toggleDevTools();
          } },
        ] },
        { label: updateMenu?.label ?? text('Versions'), submenu: [
          { label: text('Rho Desktop {0}', app.getVersion()), enabled: false },
          { id: 'bundled-version', label: text('Bundled Rho {0}', bundled), enabled: false },
          { id: 'service-version', label: serviceLabel(), enabled: false },
          separator,
          { id: 'restart-service', label: text('Restart Local Service…'), click: () => void restartLocalService() },
          { id: 'stop-service', label: text('Stop Local Service & Quit…'), click: () => void stopLocalServiceAndQuit() },
          { id: 'open-log', label: text('Open Service Log'), click: openServiceLog },
          ...(updateItems ? [separator, ...updateItems] : []),
        ] },
        ...(githubUpdates ? [githubUpdates.menuSection()] : []),
        { role: 'windowMenu', label: text('Window'), submenu: [
          role('minimize', 'Minimize'),
          ...(windows && tray?.hasTray() ? [
            { id: 'hide-to-tray', label: text('Hide to Tray'), click: () => {
              for (const win of workspaces.keys()) if (!win.isDestroyed()) win.hide();
              tray.refresh();
            } },
            {
              id: 'window-close-to-tray',
              type: 'checkbox',
              checked: tray.isCloseToTray(),
              label: text('Minimize to Tray on Close'),
              click: item => tray.setCloseToTray(item.checked),
            },
            separator,
          ] : []),
          ...(windows ? [role('close', 'Close')]
            : [role('zoom', 'Zoom'), separator, role('front', 'Bring All to Front')]),
        ] },
      ]));
      tray?.refresh();
    }
    function setMenu(updates) {
      updateMenu = updates;
      downloadProgress = undefined;
      renderMenu();
    }
    language = languageController(app, profile, ipcMain, () => {
      renderMenu();
      githubUpdates?.refresh();
    });
    nativeTheme.on('updated', () => githubUpdates?.refresh());
    tray = trayController({
      Tray,
      Menu,
      nativeImage,
      profile,
      iconCandidates: [join(process.resourcesPath, 'tray.ico'), join(__dirname, 'tray.ico')],
      title: 'Rho',
      windows,
      text,
      getStatus: () => currentServiceStatus,
      hasVisibleWindow: () => [...workspaces.keys()].some(win => !win.isDestroyed() && win.isVisible()),
      onShow: () => {
        const recent = [...workspaces.keys()].at(-1);
        if (recent && !recent.isDestroyed()) {
          if (recent.isMinimized()) recent.restore();
          recent.show();
          recent.focus();
          tray.refresh();
        } else if (cli) {
          void openWorkspace();
        }
      },
      onHide: () => {
        for (const win of workspaces.keys()) if (!win.isDestroyed()) win.hide();
        tray.refresh();
      },
      onOpenFolder: () => { if (cli) void chooseProject(); },
      onNewWindow: () => { if (cli) void openWorkspace(undefined, undefined, { forceNewWindow: true }); },
      onReconnect: () => {
        const recent = [...workspaces.keys()].at(-1);
        if (cli) void openWorkspace(undefined, recent && !recent.isDestroyed() ? recent : undefined);
      },
      onRestartService: () => void restartLocalService(),
      onOpenLog: openServiceLog,
      getUpdateItem: () => githubUpdates?.trayItem() ?? null,
      onQuitWindow: () => {
        tray.markQuitting();
        app.quit();
      },
      onStopServiceAndQuit: () => void stopLocalServiceAndQuit(),
      onPrefsChanged: () => renderMenu(),
    });
    tray.ensure();
    chrome = chromeController({
      nativeTheme, screen, profile, ipcMain, windows,
      showMenu: win => Menu.getApplicationMenu()?.popup({
        window: win, x: Math.max(0, win.getContentBounds().width - 190), y: TITLEBAR_HEIGHT,
      }),
    });
    let compositionRecord;
    const configured = app.isPackaged && hasFeed(process.resourcesPath);
    try {
      const record = JSON.parse(readFileSync(join(process.resourcesPath, 'desktop-composition.json'), 'utf8'));
      if (record.platform !== host || record.desktop.version !== app.getVersion() || !record.serviceSha256)
        throw new Error('Desktop composition mismatch.');
      compositionRecord = record;
      bundled = record.rho.version;
      const resources = configured || windows
        ? await retainedRuntime(process.resourcesPath, profile, record.serviceSha256, firstCopy, require('./verify.cjs'))
        : process.resourcesPath;
      if (startup?.win.isDestroyed()) return app.quit();
      startup?.win.webContents.send('rho-desktop:startup', text('Connecting to service…'));
      cli = serviceCommand(resources, home);
    } catch (error) {
      if (startup?.win.isDestroyed()) return app.quit();
      const code = /^E[A-Z0-9_]+$/.test(error.code) ? ' (' + error.code + ')' : '';
      dialog.showErrorBox(text('Rho could not prepare its local service.') + code,
        text('Check free space and the service files in {0}. Existing services were left running.', join(profile, 'runtimes')));
      return app.quit();
    }
    if (configured && process.env.RHO_NO_UPDATE_CHECK !== '1') {
      const stop = desktopUpdates({
        updater: require('electron-updater').autoUpdater,
        native: require('electron').autoUpdater,
        canStage: () => canReplace(cli, process.resourcesPath),
        render: setMenu, text,
        progress: label => {
          downloadProgress = label;
          Menu.getApplicationMenu().getMenuItemById('update-status').label = label();
        },
        confirmRestart: async version => (await dialog.showMessageBox({
          message: text('Restart Rho Desktop to install {0}?', version),
          detail: text('Save your work before restarting. Your current service and computations will keep running. Rho Desktop uses the new service the next time it starts one.'),
          buttons: [text('Restart to Update'), text('Later')], cancelId: 1, defaultId: 1,
        })).response === 0,
      });
      app.once('will-quit', stop);
    } else {
      const currentRelVersion = compositionRecord?.releaseVersion || bundled || app.getVersion();
      githubUpdates = githubUpdateController({
        BrowserWindow,
        dialog,
        ipcMain,
        nativeTheme,
        shell,
        profile,
        repo: compositionRecord?.releaseRepository || DEFAULT_REPO,
        currentVersion: currentRelVersion,
        desktopVersion: app.getVersion(),
        rhoVersion: bundled,
        installMode: 'standalone',
        iconPath: existsSync(join(process.resourcesPath, 'tray.ico'))
          ? join(process.resourcesPath, 'tray.ico')
          : join(__dirname, 'tray.ico'),
        getTheme: () => chrome.currentTheme(),
        getParentWindow: () => [...workspaces.keys()].at(-1),
        text,
        onStateChange: () => renderMenu(),
        onBeforeInstall: () => {
          tray?.markQuitting();
          app.quit();
        },
        fallbackRelease: {
          name: `Rho Research Workbench v${currentRelVersion}`,
          body: [
            `## Rho Research Workbench v${currentRelVersion}`,
            `- Desktop ${app.getVersion()} / Rho ${bundled}`,
            '- 支持右上角菜单「更新」查看版本与更新说明、自动检查/下载更新并执行 SHA-256 完整性校验。',
            '- 对话回复操作栏优化：分支图标精简为纯图标并移至第 3 位。',
            '- Windows 系统托盘常驻、关闭最小化到托盘、中英文动态菜单。',
          ].join('\n'),
        },
      });
      setMenu();
    }
    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWorkspace(); });
    const initialFolder = pendingFolders.shift();
    return openWorkspace(initialFolder);
  });
}
