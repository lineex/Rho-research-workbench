import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';

const source = await fs.readFile(new URL('../web/docx-review.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { applyDocxReviewDisplay, createDocxReviewState, selectDocxMode, docxReviewExport } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
function fakeEditor() {
  const calls = [];
  return { calls, setViewingOptions: value => calls.push(['viewing', value]), setDocumentMode: value => calls.push(['mode', value]), setTrackedChangesPreferences: value => calls.push(['projection', value]) };
}
test('fresh DOCX sessions automatically record edits and reveal markup', () => {
  const state = createDocxReviewState(), editor = fakeEditor();
  assert.deepEqual(state, { mode: 'suggesting', markup: true });
  applyDocxReviewDisplay(editor, state);
  assert.deepEqual(editor.calls[1], ['mode', 'suggesting']);
});
test('direct editing and hidden markup in one session do not leak into another', () => {
  const first = createDocxReviewState();
  selectDocxMode(first, 'editing'); first.markup = false;
  const next = createDocxReviewState();
  assert.notEqual(first, next);
  assert.deepEqual(next, { mode: 'suggesting', markup: true });
});
test('hiding markup after automatic start keeps recording through repeated locks', () => {
  const state = createDocxReviewState(), editor = fakeEditor();
  state.markup = false;
  for (let i = 0; i < 3; i++) {
    applyDocxReviewDisplay(editor, state, true);
    applyDocxReviewDisplay(editor, state);
    assert.deepEqual(state, { mode: 'suggesting', markup: false });
    assert.deepEqual(editor.calls.at(-2), ['mode', 'suggesting']);
    assert.deepEqual(editor.calls.at(-1), ['projection', { mode: 'final', enabled: true }]);
  }
});
for (const mode of ['viewing', 'editing', 'suggesting']) for (const markup of [true, false]) {
  test(`DOCX ${mode}: ${markup ? 'markup' : 'final'} is applied after mode changes without disabling tracking`, () => {
    const editor = fakeEditor();
    applyDocxReviewDisplay(editor, { mode, markup });
    assert.deepEqual(editor.calls, [
      ['viewing', { trackedChanges: markup ? 'markup' : 'final', comments: true }],
      ['mode', mode],
      ['projection', { mode: markup ? 'review' : 'final', enabled: true }],
    ]);
  });
}
test('entering suggesting reveals revisions, repeated apply respects explicit hide', () => {
  const state = { mode: 'editing', markup: false };
  selectDocxMode(state, 'suggesting');
  assert.deepEqual(state, { mode: 'suggesting', markup: true });
  state.markup = false;
  selectDocxMode(state, 'suggesting');
  assert.equal(state.markup, false);
});
test('preview and direct editing preserve the chosen display', () => {
  for (const markup of [true, false]) {
    const state = { mode: 'suggesting', markup };
    selectDocxMode(state, 'viewing');
    selectDocxMode(state, 'editing');
    assert.deepEqual(state, { mode: 'editing', markup });
  }
});
test('temporary save lock does not change the requested mode or display', () => {
  const state = { mode: 'suggesting', markup: false }, editor = fakeEditor();
  applyDocxReviewDisplay(editor, state, true);
  assert.equal(editor.calls[1][1], 'viewing');
  assert.deepEqual(state, { mode: 'suggesting', markup: false });
  applyDocxReviewDisplay(editor, state);
  assert.deepEqual(editor.calls.at(-2), ['mode', 'suggesting']);
  assert.deepEqual(editor.calls.at(-1), ['projection', { mode: 'final', enabled: true }]);
});
test('all exports explicitly preserve review records and comments', () => {
  assert.deepEqual(docxReviewExport, { exportType: ['docx'], triggerDownload: false, isFinalDoc: false, commentsType: 'external' });
});
