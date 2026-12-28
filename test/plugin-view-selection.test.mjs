import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Plugins } from '../dist/plugins.js';
import { operations } from '../dist/protocol.js';
import { installedWebEntries } from '../dist/web-assets.js';

const methods = Object.keys(operations);

test('the shipped owner UIs and independent UI extensions match the loaded packages', async () => {
  const plugins = await new Plugins({}).load();
  const entries = await installedWebEntries();
  plugins.installUi(entries, methods);
  const { components, plugins: owners } = plugins.catalog;
  const ids = entries.map(e => e.component);
  assert.equal(new Set(ids).size, entries.length);
  for (const id of ['rho.editor', 'rho.agent-note', 'rho.notebook', 'rho.object', 'zotero.library']) {
    assert.ok(ids.includes(id), id);
  }
  for (const entry of entries) {
    const owner = owners.find(p => p.id === entry.plugin);
    const component = components.find(c => c.id === entry.component && c.version === entry.version);
    assert.equal(owner.uiRenderable, true, entry.plugin);
    assert.equal(component.pluginId, owner.id);
    assert.equal(component.uiPackage, entry.package);
    assert.equal(component.uiPackageVersion, entry.packageVersion);
    if (!entry.extension) assert.equal(entry.packageVersion, owner.packageVersion);
    assert.equal(plugins.viewAvailability(entry.component, entry.version).state, 'entry-installed', entry.component);
  }
  assert.equal(plugins.viewAvailability('rho.r.object.snapshot', '1').state, 'unavailable');
});

test('a different package, stale package release, component version or owner cannot claim an installed view', async () => {
  const plugins = await new Plugins({}).load();
  const editor = (await installedWebEntries()).find(e => e.component === 'rho.editor');
  const owner = plugins.availabilityFor('documents');
  const staleVersion = owner.version !== owner.packageVersion ? owner.version : '0.0.0-stale';
  for (const change of [{ package: '@other/editor' }, { packageVersion: staleVersion }, { version: 'wrong' }, { plugin: 'kernel' }]) {
    plugins.installUi([{ ...editor, ...change }], methods);
    const catalog = plugins.catalog;
    assert.equal(catalog.plugins.some(p => p.uiRenderable), false, JSON.stringify(change));
    assert.equal(catalog.components.find(c => c.id === editor.component).uiPackageVersion, undefined);
    assert.equal(plugins.viewAvailability(editor.component, editor.version).state, 'unavailable');
  }
});

test('a UI extension keeps its own package release and requires its selected owner and known operations', async () => {
  const entry = (await installedWebEntries()).find(e => e.component === 'zotero.library');
  const plugins = await new Plugins({ plugins: ['documents'] }).load();
  const withoutSearch = methods.filter(m => m !== 'zotero.search');
  assert.throws(() => plugins.installUi([entry], withoutSearch), /unknown operation/);
  assert.throws(() => plugins.installUi([entry, entry], methods), /unique component/);
  plugins.installUi([entry], methods);
  assert.equal(plugins.viewAvailability(entry.component, entry.version).state, 'entry-installed');
  assert.equal(plugins.viewAvailability('rho.editor', '0.2.0').state, 'unavailable');
  const disabled = await new Plugins({ plugins: [] }).load();
  disabled.installUi([entry], methods);
  assert.equal(disabled.viewAvailability(entry.component, entry.version).state, 'unavailable');
});
