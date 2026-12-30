import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isolateConfig } from './fixture-env.mjs';
import {
  configPath,
  detectLocalClab,
  loadOptionalWorkspaceConfig,
  redactSecrets,
  resolveProfileFromRaw,
  sanitizeConfigForDisplay,
  syncFromLocalClab,
  updateNonSecretSettings,
  validateConfig,
  validateEndpointUrl,
} from '../lib/config.mjs';

test('endpoint validation allows loopback HTTP, enforces HTTPS remotely, strips /a2a suffixes, and blocks credentials', () => {
  assert.equal(validateEndpointUrl('http://127.0.0.1:43110/a2a'), 'http://127.0.0.1:43110');
  assert.equal(validateEndpointUrl('http://localhost:43110/.well-known/agent-card.json'), 'http://localhost:43110');
  assert.equal(validateEndpointUrl('https://clab.example.ts.net/'), 'https://clab.example.ts.net');
  assert.throws(() => validateEndpointUrl('http://10.0.0.5:43110'), /HTTPS/);
  assert.throws(() => validateEndpointUrl('https://user:pass@example.test'), /不含凭据/);
  assert.throws(() => validateEndpointUrl('https://example.test/api/other'), /不要附加业务路径/);
});

test('validateConfig preserves v0.1.0 compatibility and supports multi-profile resolution', () => {
  const flat = validateConfig({
    baseUrl: 'http://127.0.0.1:43110',
    agentId: 'workbuddy',
    token: 't'.repeat(24),
  });
  assert.deepEqual(flat, {
    baseUrl: 'http://127.0.0.1:43110',
    agentId: 'workbuddy',
    token: 't'.repeat(24),
  });

  const multi = {
    activeProfile: 'gpu-lab',
    baseUrl: 'http://127.0.0.1:43110',
    agentId: 'codex',
    defaultAgents: ['codex', 'claude'],
    token: 'a'.repeat(24),
    profiles: {
      'gpu-lab': {
        baseUrl: 'https://clab-gpu.example.ts.net/a2a',
        agentId: 'claude',
        token: 'b'.repeat(24),
      },
    },
  };
  const resolved = resolveProfileFromRaw(multi);
  assert.equal(resolved.profile, 'gpu-lab');
  assert.equal(resolved.baseUrl, 'https://clab-gpu.example.ts.net');
  assert.equal(resolved.agentId, 'claude');
  assert.deepEqual(resolved.defaultAgents, ['codex', 'claude']);

  const sanitized = sanitizeConfigForDisplay(multi, '/tmp/lineex.clab.json');
  assert.equal(sanitized.configured, true);
  assert.equal(sanitized.hasToken, true);
  assert.equal('token' in sanitized, false);
  assert.deepEqual(sanitized.profiles, ['default', 'gpu-lab']);
});

test('configPath resolves platform-native Rho plugin directory', () => {
  assert.equal(
    configPath({ APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'win32', 'C:\\Users\\test'),
    path.join('C:\\Users\\test\\AppData\\Roaming', 'Rho', 'plugins', 'lineex.clab.json'),
  );
  assert.equal(
    configPath({}, 'darwin', '/Users/test'),
    path.join('/Users/test', 'Library', 'Application Support', 'Rho', 'plugins', 'lineex.clab.json'),
  );
});

test('detectLocalClab and syncFromLocalClab copy token on disk without ever exposing it', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-sync-'));
  const clabDir = path.join(temp, 'Clab');
  isolateConfig(t, temp);
  const rhoConfig = path.join(temp, 'Rho', 'plugins', 'lineex.clab.json');
  t.after(() => rm(temp, { recursive: true, force: true }));

  const secretA2aToken = 'clab_super_secret_pair_token_987654321';
  const secretHarnessToken = 'harness_secret_hex_abcdef1234567890';
  await mkdir(clabDir, { recursive: true });
  await writeFile(
    path.join(clabDir, 'a2a.json'),
    JSON.stringify({
      enabled: true,
      host: '127.0.0.1',
      port: 43115,
      token: secretA2aToken,
      allowAgents: ['codex', 'claude', 'gemini'],
    }),
    'utf8',
  );
  await writeFile(
    path.join(clabDir, 'harness-token.json'),
    JSON.stringify({ token: secretHarnessToken, pid: 12345, port: 56331, controlPort: 56332, startedAt: '2026-12-29T00:00:00Z' }),
    'utf8',
  );

  const detected = await detectLocalClab(clabDir);
  assert.equal(detected.found, true);
  assert.equal(detected.a2aEnabled, true);
  assert.equal(detected.a2aBaseUrl, 'http://127.0.0.1:43115');
  assert.equal(detected.hasA2aToken, true);
  assert.equal(detected.hasHarnessToken, true);
  assert.equal(detected.harnessPort, 56331);
  assert.equal(detected.workspaceUrl, 'http://127.0.0.1:56331');
  assert.equal(JSON.stringify(detected).includes(secretA2aToken), false);
  assert.equal(JSON.stringify(detected).includes(secretHarnessToken), false);

  // Auto-discover workspaceUrl + token from harness-token.json even before lineex.clab.json exists
  const autoWs = await loadOptionalWorkspaceConfig({ filename: rhoConfig });
  assert.equal(autoWs?.workspaceUrl, 'http://127.0.0.1:56331');
  assert.equal(autoWs?.workspaceAutoDetected, true);
  assert.equal(autoWs?.workspaceToken, secretHarnessToken);

  const synced = await syncFromLocalClab({ filename: rhoConfig, clabDataDir: clabDir });
  assert.equal(synced.synced, true);
  assert.equal(synced.baseUrl, 'http://127.0.0.1:43115');
  assert.equal(synced.agentId, 'codex');
  assert.deepEqual(synced.defaultAgents, ['codex', 'claude', 'gemini']);
  assert.equal(JSON.stringify(synced).includes(secretA2aToken), false);

  const onDisk = JSON.parse(await readFile(rhoConfig, 'utf8'));
  assert.equal(onDisk.token, secretA2aToken);

  const updated = await updateNonSecretSettings(
    { agentId: 'claude', defaultAgents: ['claude', 'gemini'], workspaceUrl: 'http://127.0.0.1:3000' },
    { filename: rhoConfig },
  );
  assert.equal(updated.agentId, 'claude');
  assert.deepEqual(updated.defaultAgents, ['claude', 'gemini']);
  assert.equal(updated.workspaceUrl, 'http://127.0.0.1:3000');
  assert.equal(JSON.stringify(updated).includes(secretA2aToken), false);

  const onDiskAfter = JSON.parse(await readFile(rhoConfig, 'utf8'));
  assert.equal(onDiskAfter.token, secretA2aToken);

  await assert.rejects(
    () => updateNonSecretSettings({ token: 'should-not-be-allowed-123456' }, { filename: rhoConfig }),
    /安全限制/,
  );
});

test('redactSecrets scrubs raw secrets and auth headers', () => {
  const token = 'my_very_secret_token_value_12345';
  const cleaned = redactSecrets(
    `Failed with Bearer ${token} and x-clab-token: ${token} (${token})`,
    [token],
  );
  assert.equal(cleaned.includes(token), false);
  assert.match(cleaned, /\[REDACTED\]/);
});
