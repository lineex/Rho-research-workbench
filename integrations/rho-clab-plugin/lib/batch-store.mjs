/**
 * Lightweight local collaboration batch ledger stored next to the user's plugin
 * config (NEVER inside the user's Rho project directory).
 *
 * Bridges ephemeral 30-second Rho plugin worker processes so multi-agent
 * `delegate-team` batches, single `submit-plan` delegations, and UI comparisons
 * remain observable and resumable across calls.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, batchStorePath } from './config.mjs';

const MAX_BATCHES = 60;
const MAX_TEXT_PREVIEW = 24_000;
const STORE_VERSION = 1;

function clipText(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_TEXT_PREVIEW
    ? `${trimmed.slice(0, MAX_TEXT_PREVIEW)}\n…[已截断，完整正文请通过 task-status 读取]`
    : trimmed;
}

async function loadStore(filename = batchStorePath()) {
  try {
    const text = await fs.readFile(filename, 'utf8');
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (parsed && Array.isArray(parsed.batches)) {
      return { version: STORE_VERSION, batches: parsed.batches };
    }
  } catch {
    // Missing or unreadable ledger starts fresh cleanly.
  }
  return { version: STORE_VERSION, batches: [] };
}

async function saveStore(store, filename = batchStorePath()) {
  const trimmed = {
    version: STORE_VERSION,
    batches: store.batches.slice(0, MAX_BATCHES),
  };
  await atomicWriteJson(filename, trimmed);
}

export async function recordBatch(entry, filename = batchStorePath()) {
  const store = await loadStore(filename);
  const now = new Date().toISOString();
  const record = {
    batchId: entry.batchId,
    mode: entry.mode,
    title: String(entry.title ?? '').slice(0, 140),
    profile: entry.profile ?? 'default',
    projectRoot: entry.projectRoot ? path.resolve(entry.projectRoot) : null,
    createdAt: entry.createdAt ?? now,
    updatedAt: now,
    independence: entry.independence ?? null,
    tasks: (entry.tasks ?? []).map(t => ({
      agentId: t.agentId,
      displayName: t.displayName ?? t.agentId,
      vendor: t.vendor ?? 'Unknown',
      model: t.model ?? null,
      role: t.role ?? 'plan',
      roleLabel: t.roleLabel ?? t.role ?? 'plan',
      taskId: t.taskId ?? null,
      state: t.state ?? 'submitted',
      error: t.error ?? null,
      ...(clipText(t.text) ? { text: clipText(t.text) } : {}),
      updatedAt: now,
    })),
  };
  store.batches = [record, ...store.batches.filter(b => b.batchId !== record.batchId)].slice(0, MAX_BATCHES);
  await saveStore(store, filename);
  return record;
}

export async function getBatch(batchId, filename = batchStorePath()) {
  const store = await loadStore(filename);
  return store.batches.find(b => b.batchId === batchId) ?? null;
}

export async function listBatches(options = {}, filename = batchStorePath()) {
  const store = await loadStore(filename);
  const limit = Math.min(Math.max(Number(options.limit) || 20, 1), MAX_BATCHES);
  const targetRoot = options.projectRoot ? path.resolve(options.projectRoot).toLowerCase() : null;
  let items = store.batches;
  if (targetRoot) {
    items = items.filter(b => !b.projectRoot || path.resolve(b.projectRoot).toLowerCase() === targetRoot);
  }
  return items.slice(0, limit);
}

export async function updateTasksInStore(updatesByTaskId, filename = batchStorePath()) {
  if (!updatesByTaskId || updatesByTaskId.size === 0) return;
  const store = await loadStore(filename);
  let changed = false;
  const now = new Date().toISOString();

  for (const batch of store.batches) {
    let batchChanged = false;
    for (const task of batch.tasks ?? []) {
      if (!task.taskId || !updatesByTaskId.has(task.taskId)) continue;
      const patch = updatesByTaskId.get(task.taskId);
      if (patch.state && patch.state !== task.state) {
        task.state = patch.state;
        batchChanged = true;
      }
      if (patch.error !== undefined && patch.error !== task.error) {
        task.error = patch.error;
        batchChanged = true;
      }
      const clipped = clipText(patch.text);
      if (clipped && clipped !== task.text) {
        task.text = clipped;
        batchChanged = true;
      }
      if (patch.statusMessage !== undefined) {
        task.statusMessage = patch.statusMessage;
        batchChanged = true;
      }
      if (batchChanged) task.updatedAt = now;
    }
    if (batchChanged) {
      batch.updatedAt = now;
      changed = true;
    }
  }

  if (changed) {
    await saveStore(store, filename);
  }
}
