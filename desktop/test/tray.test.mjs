import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { format } from '../language.cjs';
import { buildTooltip, readTrayPrefs, resolveTrayIconPath, trayController } from '../tray.cjs';

class FakeTray extends EventEmitter {
  constructor(icon) {
    super();
    this.icon = icon;
    this.tooltip = '';
    this.menu = null;
    this.destroyed = false;
  }
  setToolTip(tip) { this.tooltip = tip; }
  setContextMenu(menu) { this.menu = menu; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}

const fakeMenu = { buildFromTemplate: items => ({ items }) };
const fakeImage = {
  createFromPath: p => ({ kind: 'path', path: p, isEmpty: () => false }),
  createFromDataURL: u => ({ kind: 'data', url: u, isEmpty: () => false }),
};

test('tray preferences persist closeToTray and honor environment overrides', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rho-tray-prefs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tray.json');

  assert.deepEqual(readTrayPrefs(file, {}, true), { closeToTray: true });
  assert.deepEqual(readTrayPrefs(file, { RHO_DESKTOP_CLOSE_TO_TRAY: '0' }, true), { closeToTray: false });
  writeFileSync(file, JSON.stringify({ closeToTray: false }));
  assert.deepEqual(readTrayPrefs(file, {}, true), { closeToTray: false });
  assert.deepEqual(readTrayPrefs(file, { RHO_DESKTOP_CLOSE_TO_TRAY: '1' }, false), { closeToTray: true });
});

test('tray controller updates localized tooltip/menu, hides last window to tray, restores on click, and cleans up on quit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rho-tray-ctrl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const iconFile = join(dir, 'tray.ico');
  writeFileSync(iconFile, 'fake-ico');

  let lang = 'zh-CN';
  const text = (...args) => format(lang, ...args);
  let status = { version: '0.5.52', pid: 4321 };
  let visible = true;
  let shownCount = 0;
  let hiddenCount = 0;
  let quitWindowCount = 0;
  let stopQuitCount = 0;

  const ctrl = trayController({
    Tray: FakeTray,
    Menu: fakeMenu,
    nativeImage: fakeImage,
    profile: dir,
    iconCandidates: [join(dir, 'missing.ico'), iconFile],
    windows: true,
    env: {},
    text,
    getStatus: () => status,
    hasVisibleWindow: () => visible,
    onShow: () => { visible = true; shownCount++; },
    onHide: () => { visible = false; hiddenCount++; },
    onOpenFolder: () => {},
    onNewWindow: () => {},
    onReconnect: () => {},
    onRestartService: () => {},
    onOpenLog: () => {},
    onQuitWindow: () => { quitWindowCount++; },
    onStopServiceAndQuit: () => { stopQuitCount++; },
  });

  assert.equal(resolveTrayIconPath([join(dir, 'missing.ico'), iconFile]), iconFile);
  const instance = ctrl.ensure();
  assert.ok(instance);
  assert.equal(ctrl.hasTray(), true);
  assert.equal(instance.icon.path, iconFile);
  assert.equal(instance.tooltip, 'Rho 0.5.52 · 运行中（PID 4321）');

  const item = id => instance.menu.items.find(i => i.id === id);
  assert.equal(item('tray-status').label, '已连接 Rho 0.5.52（PID 4321）');
  assert.equal(item('tray-show').label, '显示工作区');
  assert.equal(item('tray-hide').label, '隐藏到托盘');
  assert.equal(item('tray-close-to-tray').checked, true);

  // Only the last workspace window hides to tray when closeToTray is enabled.
  assert.equal(ctrl.shouldHideOnClose(2), false);
  assert.equal(ctrl.shouldHideOnClose(1), true);

  // Hide to tray and restore via tray click.
  item('tray-hide').click();
  assert.equal(hiddenCount, 1);
  assert.equal(visible, false);
  ctrl.refresh();
  assert.equal(item('tray-hide'), undefined);

  instance.emit('click');
  assert.equal(shownCount, 1);
  assert.equal(visible, true);

  // Toggle closeToTray off and verify persistence + language switch.
  item('tray-close-to-tray').click({ checked: false });
  assert.equal(ctrl.isCloseToTray(), false);
  assert.equal(ctrl.shouldHideOnClose(1), false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'tray.json'), 'utf8')).closeToTray, false);

  lang = 'en';
  status = { version: '0.5.52', pid: 9999 };
  ctrl.refresh();
  assert.equal(instance.tooltip, buildTooltip({ title: 'Rho', version: '0.5.52', pid: 9999, text }));
  assert.equal(item('tray-show').label, 'Show Workspace');
  assert.equal(item('tray-quit-window').label, 'Quit Window (Keep Service Running)');

  item('tray-quit-window').click();
  item('tray-stop-quit').click();
  assert.equal(quitWindowCount, 1);
  assert.equal(stopQuitCount, 1);

  ctrl.markQuitting();
  ctrl.setCloseToTray(true);
  assert.equal(ctrl.shouldHideOnClose(1), false);

  ctrl.destroy();
  assert.equal(ctrl.hasTray(), false);
  assert.equal(instance.destroyed, true);
});
