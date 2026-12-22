/** Review display is independent of whether edits are recorded. SuperDoc 2.41
 * only applies setViewingOptions to viewers; the public v2 compatibility API
 * is still needed for the mounted editing/suggesting render projection. */
export type DocxMode = 'viewing' | 'editing' | 'suggesting';
export interface DocxReviewState { mode: DocxMode; markup: boolean }
// Each fresh document records new edits without requiring a separate opt-in.
// Keep this per-session: hiding markup or choosing direct editing in one file
// must not disable recording in the next file.
export function createDocxReviewState(): DocxReviewState {
  return { mode: 'suggesting', markup: true };
}
export interface DocxReviewEditor {
  setDocumentMode(mode: DocxMode): void;
  setViewingOptions(options: { trackedChanges: 'markup' | 'final'; comments: boolean }): void;
  setTrackedChangesPreferences(options: { mode: 'review' | 'final'; enabled: boolean }): void;
}
export function selectDocxMode(state: DocxReviewState, mode: DocxMode) {
  if (mode === 'suggesting' && mode !== state.mode) state.markup = true;
  state.mode = mode;
}
export function applyDocxReviewDisplay(editor: DocxReviewEditor, state: DocxReviewState, busy = false) {
  editor.setViewingOptions({ trackedChanges: state.markup ? 'markup' : 'final', comments: true });
  // Mode changes reset the runtime projection, so apply the projection last.
  editor.setDocumentMode(busy ? 'viewing' : state.mode);
  editor.setTrackedChangesPreferences({ mode: state.markup ? 'review' : 'final', enabled: true });
}
// A display toggle must never turn Save/Download into a clean, accepted export.
export const docxReviewExport = { exportType: ['docx'], triggerDownload: false, isFinalDoc: false, commentsType: 'external' } as const;
