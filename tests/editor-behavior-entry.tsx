import { Editor } from '@tiptap/core';
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { createExtensions, unsupportedSyntax } from '../src/editor';
import { executeEditorCommand } from '../src/menu-commands';
import { EditorPane } from '../src/EditorPane';
import { DEFAULT_PREFERENCES, type Preferences } from '../src/preferences';

let preferences = { ...DEFAULT_PREFERENCES };
const editor = new Editor({ element: document.getElementById('rich')!, extensions: createExtensions(() => preferences), contentType: 'markdown', content: '' });
Object.assign(window, {
  inkstoneEditorTest: {
    editor,
    preferences,
    setPreferences: (patch: Partial<Preferences>) => { Object.assign(preferences, patch); },
    unsupported: (markdown: string) => unsupportedSyntax(markdown, preferences),
    execute: (action: string) => executeEditorCommand(editor, action),
  },
});

function SourceHarness() {
  const [value, setValue] = useState('');
  const [current, setCurrent] = useState(preferences);
  const [plainText, setPlainText] = useState(false);
  const sourceRef = { current: null as HTMLTextAreaElement | null };
  Object.assign(window, {
    setSourcePreferences: (patch: Partial<Preferences>) => setCurrent(current => ({ ...current, ...patch })),
    setSourceMode: (plain: boolean) => setPlainText(plain),
  });
  return <div style={{ display: 'flex', flexDirection: 'column', height: 600 }}><EditorPane editor={null} source markdown={value} onChange={setValue} onLink={() => {}} onImage={() => {}} sourceRef={sourceRef} loading={false} plainText={plainText} preferences={current} /></div>;
}
createRoot(document.getElementById('source')!).render(<SourceHarness />);
