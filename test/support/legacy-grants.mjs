// Fixed full-install layered-business fixtures. Never derive these from today's plugins.
// v0.5.12 and v0.5.13: src/contract.generated.ts rhoMethods, filtered by each tag's
// src/server.ts agentConnection policy (including the extension and terminal exclusions).
export const grantV12 = Object.freeze([
  'action.cancel', 'action.export', 'action.list', 'action.lookup', 'action.observe',
  'action.output', 'action.retry', 'action.submit', 'annotation.create', 'annotation.list',
  'annotation.read', 'annotation.reply', 'artifact.check', 'binding.activity', 'binding.close',
  'binding.list', 'binding.open', 'capability.configure', 'capability.index', 'capability.list',
  'capability.resolve', 'composition.apply', 'composition.delete', 'composition.put', 'composition.read',
  'composition.undo', 'console.events', 'console.list', 'console.output', 'console.terminal.close',
  'console.terminal.commands', 'console.terminal.list', 'console.terminal.open', 'console.terminal.output',
  'console.terminal.screen', 'console.terminal.write', 'context.create', 'context.read', 'data.compare',
  'data.page', 'data.plot', 'document.abandonSave', 'document.change.read', 'document.edit',
  'document.history', 'document.open', 'document.read', 'document.revert', 'document.save',
  'document.undo', 'document.undoOwn', 'extension.call', 'extension.content', 'extension.describe',
  'extension.list', 'extension.read', 'feedback.read', 'feedback.status', 'figure.read',
  'figure.select', 'interaction.selection.read', 'interaction.selection.set', 'kernel.complete',
  'kernel.events', 'kernel.inspect', 'kernel.interrupt', 'kernel.place.check', 'kernel.place.copy',
  'kernel.place.list', 'kernel.place.set', 'kernel.places', 'kernel.plot', 'kernel.read',
  'kernel.run', 'kernel.server.skill', 'kernel.servers', 'media.describe', 'object.read',
  'observation.snapshot', 'project.entries', 'protocol.validate', 'requirements.check', 'resource.capture',
  'resource.list', 'resource.read', 'resource.register', 'selection.set', 'skills.change',
  'skills.list', 'skills.read', 'skills.undo', 'task.map.declare', 'task.map.present',
  'task.map.read', 'view.close', 'view.protection.set', 'workspace.export', 'workspace.save',
]);
export const grantV13 = Object.freeze([...grantV12, 'graph.read', 'kernel.checkpoint']);

// 5b5ac983:test/project-paths.test.mjs used that revision's test/default-grants.json
// agent list minus project.paths, prior to the layout and Zotero additions.
export const grantBeforePaths = Object.freeze([
  ...grantV13, 'annotation.delete', 'annotation.update', 'graph.digest', 'notes.append',
  'notes.branches', 'notes.propose', 'skill.list', 'skill.read', 'visual.read',
  'workspace.preview.clear', 'workspace.preview.set',
]);
