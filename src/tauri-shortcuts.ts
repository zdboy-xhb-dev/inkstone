import shortcuts from '../src-tauri/shortcuts.json';

const actions = new Map(Object.entries(shortcuts).map(([action, shortcut]) => [shortcut, action]));
const punctuation: Record<string, string> = {
  Comma: ',', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']',
  Equal: '=', Minus: '-', Backquote: '`',
};

export function listenForTauriShortcuts(dispatch: (action: string) => void): void {
  let altPressedAlone = false;
  window.addEventListener('keydown', event => {
    if (event.isComposing || event.key === 'Process' || event.key === 'Dead' || event.keyCode === 229 || event.getModifierState('AltGraph')) return;
    if (event.key === 'Alt' && event.code === 'AltLeft' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (!event.repeat) altPressedAlone = true;
      return;
    }
    altPressedAlone = false;
    const key = punctuation[event.code] ?? (event.code.startsWith('Digit') ? event.code.slice(5) : event.key.length === 1 ? event.key.toUpperCase() : event.key);
    const chord = `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${key}`;
    const menuAccess = chord === 'F10' || /^Alt\+[FEPOVTH]$/.test(chord);
    const action = menuAccess ? `menu-key:${key}` : actions.get(chord);
    if (!action) return;

    const target = event.target instanceof Element ? event.target : null;
    const rich = target?.closest('.ProseMirror[contenteditable="true"]');
    const editor = rich || target?.closest('.source-editor');
    const textInput = target?.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]');
    if (action === 'format:linebreak' && !rich) return;
    // Native selection and caret commands stay with the focused text control.
    if (action === 'select-all' && textInput) return;
    // During a staged read the document commands still refer to the previous
    // buffer. Let the preview scroll to its own boundary to reveal more text.
    if ((action === 'jump-top' || action === 'jump-bottom') && textInput &&
        (!editor || editor.matches('.document-preview-text'))) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) dispatch(action);
  }, true);
  window.addEventListener('keyup', event => {
    if (event.key !== 'Alt' || event.code !== 'AltLeft') return;
    if (altPressedAlone) dispatch('menu-key:Alt');
    altPressedAlone = false;
  }, true);
  window.addEventListener('blur', () => { altPressedAlone = false; });
}
