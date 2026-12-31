const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const DEFAULT_REPO = 'lineex/Rho-research-workbench';
const AUTO_CHECK_DELAY_MS = 15 * 1000;
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15 * 1000;

function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  const parts = match[1].split('.').map(part => Number.parseInt(part, 10));
  if (parts.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  const prerelease = match[2] ? match[2].split('.') : [];
  return { raw: trimmed, parts, prerelease };
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i++) {
    const na = pa.parts[i] ?? 0;
    const nb = pb.parts[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const preLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < preLen; i++) {
    const sa = aPre[i];
    const sb = bPre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : null;
    const nb = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return sa > sb ? 1 : -1;
  }
  return 0;
}

function parseSha256Sums(text) {
  const map = new Map();
  if (typeof text !== 'string') return map;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match) map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

function isAllowedGitHubUrl(rawUrl, repo = DEFAULT_REPO) {
  if (typeof rawUrl !== 'string') return false;
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.hostname === 'github.com') {
    const prefix = '/' + repo.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    return pathLower === prefix || pathLower.startsWith(prefix + '/');
  }
  return false;
}

function normalizeRelease(raw, repo = DEFAULT_REPO) {
  if (!raw || typeof raw !== 'object' || raw.draft || raw.prerelease) return null;
  const tag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const htmlUrl = isAllowedGitHubUrl(raw.html_url, repo)
    ? raw.html_url
    : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const cleanAsset = asset => {
    if (!asset || typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') return null;
    if (!isAllowedGitHubUrl(asset.browser_download_url, repo)) return null;
    if (!/^[A-Za-z0-9._-]+$/.test(asset.name)) return null;
    return {
      name: asset.name,
      size: Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : 0,
      downloadUrl: asset.browser_download_url,
    };
  };
  const validAssets = assets.map(cleanAsset).filter(Boolean);
  const installerAsset = validAssets.find(a => /-win32-x64-Setup\.exe$/i.test(a.name))
    || validAssets.find(a => /-win32-x64\.exe$/i.test(a.name))
    || null;
  const portableAsset = validAssets.find(a => /-win32-x64-Portable\.zip$/i.test(a.name))
    || validAssets.find(a => /-win32-x64\.zip$/i.test(a.name))
    || null;
  const checksumsAsset = validAssets.find(a => a.name === 'SHA256SUMS.txt') || null;
  return {
    tag,
    version: parsed.raw,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Rho Research Workbench ${tag}`,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    htmlUrl,
    body: typeof raw.body === 'string' ? raw.body : '',
    installerAsset,
    portableAsset,
    checksumsAsset,
  };
}

function readUpdatePrefs(file, env = process.env) {
  let prefs = { autoCheck: true, autoDownload: false, lastCheckedAt: null };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof data?.autoCheck === 'boolean') prefs.autoCheck = data.autoCheck;
    if (typeof data?.autoDownload === 'boolean') prefs.autoDownload = data.autoDownload;
    if (typeof data?.lastCheckedAt === 'string') prefs.lastCheckedAt = data.lastCheckedAt;
  } catch { /* First launch or unreadable preferences file. */ }
  if (env.RHO_NO_UPDATE_CHECK === '1') {
    prefs = { ...prefs, autoCheck: false, autoDownload: false };
  }
  return prefs;
}

function writeUpdatePrefs(file, prefs) {
  try {
    writeFileSync(file, JSON.stringify({
      autoCheck: Boolean(prefs.autoCheck),
      autoDownload: Boolean(prefs.autoDownload),
      lastCheckedAt: prefs.lastCheckedAt || null,
    }, null, 2) + '\n', { mode: 0o600 });
  } catch { /* Read-only profile must not break app lifecycle. */ }
}

function sha256File(file) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

function githubUpdateController({
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  profile,
  repo = DEFAULT_REPO,
  currentVersion,
  desktopVersion,
  rhoVersion,
  installMode = 'standalone',
  iconPath,
  preloadPath = join(__dirname, 'update-preload.cjs'),
  windowHtmlPath = join(__dirname, 'update-window.html'),
  getTheme,
  getParentWindow,
  text,
  getLanguage,
  onStateChange,
  onBeforeInstall,
  fallbackRelease,
  env = process.env,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
}) {
  const prefsFile = join(profile, 'updates.json');
  const downloadsDir = join(profile, 'updates');
  let prefs = readUpdatePrefs(prefsFile, env);

  const normalizedCurrent = parseVersion(currentVersion)?.raw || String(currentVersion || rhoVersion || '0.0.0');
  const releasesPageUrl = `https://github.com/${repo}/releases`;

  const fallback = fallbackRelease ? {
    tag: 'v' + normalizedCurrent,
    version: normalizedCurrent,
    name: fallbackRelease.name || `Rho Research Workbench v${normalizedCurrent}`,
    publishedAt: fallbackRelease.publishedAt || null,
    htmlUrl: `${releasesPageUrl}/tag/v${normalizedCurrent}`,
    body: fallbackRelease.body || '',
    installerAsset: null,
    portableAsset: null,
    checksumsAsset: null,
  } : null;

  let phase = 'idle'; // idle | checking | up-to-date | available | downloading | verifying | ready | error
  let releases = fallback ? [fallback] : [];
  let latest = null;
  let errorMessage = '';
  let progress = { downloadedBytes: 0, totalBytes: 0, percent: 0 };
  let downloadedFile = null;
  let verifiedSha256 = null;
  let downloadAbort = null;
  let activeCheck = null;
  let activeDownload = null;
  let delayTimer = null;
  let intervalTimer = null;
  let updateWin = null;
  let ipcRegistered = false;

  const isBusy = () => phase === 'checking' || phase === 'downloading' || phase === 'verifying';

  function statusSummary() {
    switch (phase) {
      case 'checking': return text('Checking for updates…');
      case 'up-to-date': return text('Up to date (v{0})', normalizedCurrent);
      case 'available': return text('Update available: v{0}', latest?.version || '');
      case 'downloading': return text('Downloading v{0} · {1}%', latest?.version || '', progress.percent);
      case 'verifying': return text('Verifying SHA-256 for v{0}…', latest?.version || '');
      case 'ready': return text('Update v{0} ready to install', latest?.version || '');
      case 'error': return errorMessage || text('Could not check for updates');
      default: return prefs.lastCheckedAt
        ? text('Current version v{0}', normalizedCurrent)
        : text('Not checked yet');
    }
  }

  function snapshot() {
    const theme = getTheme?.() || null;
    const dark = theme ? theme.scheme === 'dark' : Boolean(nativeTheme?.shouldUseDarkColors);
    const lang = getLanguage?.() || (text('Updates') === '更新' ? 'zh-CN' : 'en');
    return {
      repo,
      releasesPageUrl,
      installMode,
      language: lang,
      dark,
      currentVersion: normalizedCurrent,
      desktopVersion: desktopVersion || '',
      rhoVersion: rhoVersion || '',
      phase,
      statusText: statusSummary(),
      error: errorMessage,
      prefs: { ...prefs },
      latest,
      releases,
      progress: { ...progress },
      downloadedFile,
      verifiedSha256,
      canDownload: Boolean(latest?.installerAsset && latest?.checksumsAsset && (phase === 'available' || phase === 'error')),
      canInstall: Boolean(phase === 'ready' && downloadedFile && existsSync(downloadedFile)),
    };
  }

  function emit() {
    const snap = snapshot();
    if (updateWin && !updateWin.isDestroyed()) {
      try { updateWin.webContents.send('rho-updates:state', snap); } catch { /* closing */ }
    }
    onStateChange?.(snap);
  }

  function setAutoCheck(next) {
    const value = Boolean(next);
    if (prefs.autoCheck === value) return snapshot();
    prefs = { ...prefs, autoCheck: value };
    writeUpdatePrefs(prefsFile, prefs);
    scheduleTimers();
    emit();
    return snapshot();
  }

  function setAutoDownload(next) {
    const value = Boolean(next);
    if (prefs.autoDownload === value) return snapshot();
    prefs = { ...prefs, autoDownload: value };
    writeUpdatePrefs(prefsFile, prefs);
    emit();
    if (value && phase === 'available' && latest?.installerAsset && latest?.checksumsAsset) {
      void downloadUpdate();
    }
    return snapshot();
  }

  function clearTimers() {
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  function scheduleTimers() {
    clearTimers();
    if (!prefs.autoCheck || env.RHO_NO_UPDATE_CHECK === '1') return;
    delayTimer = setTimeout(() => {
      void checkForUpdates({ manual: false });
      intervalTimer = setInterval(() => {
        void checkForUpdates({ manual: false });
      }, AUTO_CHECK_INTERVAL_MS);
    }, AUTO_CHECK_DELAY_MS);
  }

  async function fetchExpectedSha256(release, signal) {
    if (!release?.installerAsset || !release?.checksumsAsset) {
      throw new Error(text('This release does not include a verifiable Windows installer (SHA256SUMS.txt missing).'));
    }
    const res = await fetchImpl(release.checksumsAsset.downloadUrl, {
      headers: { 'User-Agent': 'Rho-Desktop-Updater' },
      signal,
    });
    if (!res.ok) {
      throw new Error(text('Could not fetch SHA256SUMS.txt (HTTP {0}).', res.status));
    }
    const sums = parseSha256Sums(await res.text());
    const expected = sums.get(release.installerAsset.name);
    if (!expected) {
      throw new Error(text('Checksum entry missing for {0}.', release.installerAsset.name));
    }
    return expected;
  }

  async function checkForUpdates({ manual = false } = {}) {
    if (activeCheck) return activeCheck;
    if (phase === 'downloading' || phase === 'verifying') return snapshot();
    if (typeof fetchImpl !== 'function') {
      phase = 'error';
      errorMessage = text('Network fetch is unavailable in this environment.');
      emit();
      return snapshot();
    }

    activeCheck = (async () => {
      const prevPhase = phase;
      phase = 'checking';
      errorMessage = '';
      emit();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=8`, {
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Rho-Desktop-Updater',
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(text('GitHub Releases returned HTTP {0}.', res.status));
        }
        const rawList = await res.json();
        const parsedList = (Array.isArray(rawList) ? rawList : [])
          .map(item => normalizeRelease(item, repo))
          .filter(Boolean)
          .sort((a, b) => compareVersions(b.version, a.version));
        if (!parsedList.length) {
          throw new Error(text('No published releases found on GitHub.'));
        }
        releases = parsedList;
        latest = parsedList[0];
        prefs = { ...prefs, lastCheckedAt: new Date().toISOString() };
        writeUpdatePrefs(prefsFile, prefs);

        if (compareVersions(latest.version, normalizedCurrent) > 0) {
          // Check whether this exact release installer was already downloaded & verified earlier.
          const candidatePath = latest.installerAsset ? join(downloadsDir, latest.installerAsset.name) : null;
          let alreadyVerified = false;
          if (candidatePath && existsSync(candidatePath) && latest.checksumsAsset) {
            try {
              const expected = await fetchExpectedSha256(latest, controller.signal);
              const actual = await sha256File(candidatePath);
              if (actual === expected) {
                downloadedFile = candidatePath;
                verifiedSha256 = actual;
                progress = {
                  downloadedBytes: latest.installerAsset.size,
                  totalBytes: latest.installerAsset.size,
                  percent: 100,
                };
                phase = 'ready';
                alreadyVerified = true;
              }
            } catch { /* Re-download if cached check fails. */ }
          }
          if (!alreadyVerified) {
            downloadedFile = null;
            verifiedSha256 = null;
            phase = 'available';
          }
          emit();
          if (phase === 'available' && prefs.autoDownload && latest.installerAsset && latest.checksumsAsset) {
            void downloadUpdate();
          }
        } else {
          downloadedFile = null;
          verifiedSha256 = null;
          phase = 'up-to-date';
          emit();
        }
      } catch (error) {
        if (!manual && prevPhase === 'ready') {
          phase = 'ready';
        } else {
          phase = 'error';
          errorMessage = error?.name === 'AbortError'
            ? text('Update check timed out. Check your network connection.')
            : (error?.message || text('Could not check for updates'));
        }
        emit();
      } finally {
        clearTimeout(timer);
        activeCheck = null;
      }
      return snapshot();
    })();
    return activeCheck;
  }

  async function downloadUpdate() {
    if (activeDownload) return activeDownload;
    if (!latest?.installerAsset || !latest?.checksumsAsset) {
      phase = 'error';
      errorMessage = text('This release does not include a verifiable Windows installer (SHA256SUMS.txt missing).');
      emit();
      return snapshot();
    }
    if (phase === 'ready' && downloadedFile && existsSync(downloadedFile)) {
      return snapshot();
    }

    activeDownload = (async () => {
      mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
      const targetFile = join(downloadsDir, latest.installerAsset.name);
      const partFile = `${targetFile}.part`;
      downloadAbort = new AbortController();
      const { signal } = downloadAbort;
      phase = 'downloading';
      errorMessage = '';
      progress = { downloadedBytes: 0, totalBytes: latest.installerAsset.size || 0, percent: 0 };
      emit();

      try {
        const expectedSha = await fetchExpectedSha256(latest, signal);
        const res = await fetchImpl(latest.installerAsset.downloadUrl, {
          headers: { 'User-Agent': 'Rho-Desktop-Updater' },
          redirect: 'follow',
          signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(text('Download failed (HTTP {0}).', res.status));
        }
        const totalBytes = Number(res.headers.get('content-length')) || latest.installerAsset.size || 0;
        let downloadedBytes = 0;
        let lastEmit = 0;
        const hash = createHash('sha256');
        const nodeStream = Readable.fromWeb(res.body);
        nodeStream.on('data', chunk => {
          hash.update(chunk);
          downloadedBytes += chunk.length;
          const now = Date.now();
          const percent = totalBytes > 0 ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100)) : 0;
          progress = { downloadedBytes, totalBytes, percent };
          if (now - lastEmit >= 160) {
            lastEmit = now;
            emit();
          }
        });
        await pipeline(nodeStream, createWriteStream(partFile, { mode: 0o600 }), { signal });

        phase = 'verifying';
        progress = { downloadedBytes, totalBytes: totalBytes || downloadedBytes, percent: 100 };
        emit();

        const actualSha = hash.digest('hex');
        if (actualSha !== expectedSha) {
          rmSync(partFile, { force: true });
          throw new Error(text('SHA-256 verification failed. The downloaded file was removed for safety.'));
        }
        rmSync(targetFile, { force: true });
        renameSync(partFile, targetFile);
        downloadedFile = targetFile;
        verifiedSha256 = actualSha;
        phase = 'ready';
        emit();
      } catch (error) {
        rmSync(partFile, { force: true });
        if (signal.aborted || error?.name === 'AbortError') {
          phase = latest && compareVersions(latest.version, normalizedCurrent) > 0 ? 'available' : 'idle';
          errorMessage = '';
        } else {
          phase = 'error';
          errorMessage = error?.message || text('Update failed. Try again.');
        }
        progress = { downloadedBytes: 0, totalBytes: 0, percent: 0 };
        emit();
      } finally {
        downloadAbort = null;
        activeDownload = null;
      }
      return snapshot();
    })();
    return activeDownload;
  }

  function cancelDownload() {
    if (downloadAbort) {
      downloadAbort.abort();
    }
    return snapshot();
  }

  async function installUpdate() {
    if (phase !== 'ready' || !downloadedFile || !existsSync(downloadedFile) || !verifiedSha256) {
      return snapshot();
    }
    // Re-verify file integrity right before executing the installer.
    const actualSha = await sha256File(downloadedFile);
    if (actualSha !== verifiedSha256) {
      rmSync(downloadedFile, { force: true });
      downloadedFile = null;
      verifiedSha256 = null;
      phase = 'error';
      errorMessage = text('SHA-256 verification failed. The downloaded file was removed for safety.');
      emit();
      return snapshot();
    }

    const detail = installMode === 'workspace-shell'
      ? text('Save pending edits first. Running R/Python sessions remain alive. The verified installer will launch so you can install the latest standalone Rho Desktop.')
      : text('Save pending edits first. Running R/Python sessions remain alive. Rho Desktop will close and launch the verified installer for v{0}.', latest?.version || '');

    const { response } = await dialog.showMessageBox(updateWin && !updateWin.isDestroyed() ? updateWin : undefined, {
      type: 'info',
      message: text('Install Rho Research Workbench v{0} now?', latest?.version || ''),
      detail,
      buttons: [text('Install & Restart'), text('Later')],
      cancelId: 1,
      defaultId: 0,
    });
    if (response !== 0) return snapshot();

    const child = spawnImpl(downloadedFile, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref?.();
    onBeforeInstall?.();
    return snapshot();
  }

  function openReleasesPage(rawUrl) {
    const targetUrl = rawUrl && isAllowedGitHubUrl(rawUrl, repo) ? rawUrl : releasesPageUrl;
    void shell?.openExternal?.(targetUrl)?.catch?.(() => {});
  }

  function registerIpc() {
    if (ipcRegistered || !ipcMain) return;
    ipcRegistered = true;
    const guard = event => Boolean(updateWin && !updateWin.isDestroyed() && event.sender === updateWin.webContents);
    ipcMain.handle('rho-updates:get-state', event => (guard(event) ? snapshot() : null));
    ipcMain.handle('rho-updates:check', event => (guard(event) ? checkForUpdates({ manual: true }) : null));
    ipcMain.handle('rho-updates:download', event => (guard(event) ? downloadUpdate() : null));
    ipcMain.handle('rho-updates:cancel', event => (guard(event) ? cancelDownload() : null));
    ipcMain.handle('rho-updates:install', event => (guard(event) ? installUpdate() : null));
    ipcMain.handle('rho-updates:set-prefs', (event, patch) => {
      if (!guard(event) || !patch || typeof patch !== 'object') return null;
      if (typeof patch.autoCheck === 'boolean') setAutoCheck(patch.autoCheck);
      if (typeof patch.autoDownload === 'boolean') setAutoDownload(patch.autoDownload);
      return snapshot();
    });
    ipcMain.handle('rho-updates:open-url', (event, url) => {
      if (!guard(event)) return false;
      openReleasesPage(url);
      return true;
    });
    ipcMain.handle('rho-updates:show-file', event => {
      if (!guard(event) || !downloadedFile || !existsSync(downloadedFile)) return false;
      shell?.showItemInFolder?.(downloadedFile);
      return true;
    });
  }

  function openWindow({ checkIfIdle = false } = {}) {
    registerIpc();
    if (updateWin && !updateWin.isDestroyed()) {
      if (updateWin.isMinimized()) updateWin.restore();
      updateWin.show();
      updateWin.focus();
      emit();
      if (checkIfIdle && phase === 'idle') void checkForUpdates({ manual: true });
      return updateWin;
    }
    const parent = getParentWindow?.();
    const theme = getTheme?.();
    const bg = theme?.surface || (nativeTheme?.shouldUseDarkColors ? '#14151c' : '#ffffff');
    updateWin = new BrowserWindow({
      width: 660,
      height: 600,
      minWidth: 520,
      minHeight: 440,
      title: text('Software Updates'),
      parent: parent && !parent.isDestroyed?.() ? parent : undefined,
      modal: false,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: bg,
      ...(iconPath && existsSync(iconPath) ? { icon: iconPath } : {}),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: preloadPath,
      },
    });
    updateWin.setMenuBarVisibility(false);
    updateWin.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedGitHubUrl(url, repo)) openReleasesPage(url);
      return { action: 'deny' };
    });
    updateWin.webContents.on('will-navigate', event => event.preventDefault());
    updateWin.on('closed', () => { updateWin = null; });
    updateWin.once('ready-to-show', () => {
      if (updateWin && !updateWin.isDestroyed()) {
        updateWin.show();
        updateWin.focus();
        emit();
      }
    });
    void updateWin.loadFile(windowHtmlPath).catch(() => {});
    if (checkIfIdle && phase === 'idle') void checkForUpdates({ manual: true });
    return updateWin;
  }

  function menuSection() {
    const topLabel = phase === 'ready'
      ? text('Update Ready')
      : phase === 'available'
        ? text('Updates (New)')
        : text('Updates');
    const currentLine = desktopVersion && rhoVersion
      ? text('Current Version v{0} (Desktop {1} / Rho {2})', normalizedCurrent, desktopVersion, rhoVersion)
      : text('Current Version v{0}', normalizedCurrent);
    const dynamicAction = [];
    if (phase === 'ready') {
      dynamicAction.push({
        id: 'update-install',
        label: text('Install Update & Restart…'),
        click: () => void installUpdate(),
      });
    } else if (phase === 'available' && latest?.installerAsset && latest?.checksumsAsset) {
      dynamicAction.push({
        id: 'update-download',
        label: text('Download Update v{0}…', latest.version),
        click: () => {
          openWindow({ checkIfIdle: false });
          void downloadUpdate();
        },
      });
    } else if (phase === 'downloading') {
      dynamicAction.push({
        id: 'update-cancel',
        label: text('Cancel Download'),
        click: () => cancelDownload(),
      });
    }
    const separator = { type: 'separator' };
    return {
      id: 'updates-menu',
      label: topLabel,
      submenu: [
        { id: 'update-current', label: currentLine, enabled: false },
        { id: 'update-status', label: statusSummary(), enabled: false },
        separator,
        {
          id: 'update-open-center',
          label: text('Check for Updates & Release Notes…'),
          click: () => openWindow({ checkIfIdle: true }),
        },
        {
          id: 'update-check-now',
          label: text('Check for Updates Now'),
          enabled: !isBusy(),
          click: () => void checkForUpdates({ manual: true }),
        },
        {
          id: 'update-view-notes',
          label: text('View Release Notes…'),
          click: () => openWindow({ checkIfIdle: false }),
        },
        ...dynamicAction,
        separator,
        {
          id: 'update-auto-check',
          type: 'checkbox',
          checked: prefs.autoCheck,
          label: text('Auto-Check for Updates on Startup'),
          click: item => setAutoCheck(item.checked),
        },
        {
          id: 'update-auto-download',
          type: 'checkbox',
          checked: prefs.autoDownload,
          label: text('Auto-Download New Updates'),
          click: item => setAutoDownload(item.checked),
        },
        separator,
        {
          id: 'update-open-github',
          label: text('Open GitHub Releases Page'),
          click: () => openReleasesPage(),
        },
      ],
    };
  }

  function trayItem() {
    const label = phase === 'ready'
      ? text('Install Update v{0}…', latest?.version || '')
      : phase === 'available'
        ? text('Update Available: v{0}…', latest?.version || '')
        : text('Check for Updates…');
    return {
      id: 'tray-updates',
      label,
      click: () => openWindow({ checkIfIdle: true }),
    };
  }

  function refresh() {
    emit();
  }

  function dispose() {
    clearTimers();
    cancelDownload();
    if (updateWin && !updateWin.isDestroyed()) {
      updateWin.destroy();
      updateWin = null;
    }
  }

  scheduleTimers();

  return {
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    installUpdate,
    openWindow,
    openReleasesPage,
    setAutoCheck,
    setAutoDownload,
    menuSection,
    trayItem,
    snapshot,
    refresh,
    dispose,
  };
}

module.exports = {
  DEFAULT_REPO,
  parseVersion,
  compareVersions,
  parseSha256Sums,
  isAllowedGitHubUrl,
  normalizeRelease,
  readUpdatePrefs,
  writeUpdatePrefs,
  githubUpdateController,
};
