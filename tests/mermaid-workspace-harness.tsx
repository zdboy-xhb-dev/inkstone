import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { I18nProvider, type Locale } from '../src/i18n';
import { applyTextareaEdit, lineEndingProjection } from '../src/markdown-buffer';
import { listenForTauriShortcuts } from '../src/tauri-shortcuts';
import '../src/styles.css';
import { MermaidWorkspace, type MermaidWorkspaceHandle } from '../src/special-documents';

const outsideArrows: string[] = [];
const saves: string[] = [];
const root = document.getElementById('root')!;
let readSource = () => '';
listenForTauriShortcuts(action => { if (action === 'save') saves.push(readSource()); });
window.addEventListener('keydown', event => { if (event.key.startsWith('Arrow')) outsideArrows.push(event.key); });

function TestApp() {
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const workspaceRef = useRef<MermaidWorkspaceHandle>(null);
  const [documentKey, setDocumentKey] = useState('first');
  const [source, setSource] = useState('');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [locale, setLocale] = useState<Locale>('en');
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useLayoutEffect(() => {
    readSource = () => source;
    Object.assign(window, { mermaidTest: {
      setTheme, setLocale, saves, outsideArrows,
      setSource(next: string) { flushSync(() => setSource(next)); },
      open(nextKey: string, nextSource: string) { flushSync(() => { setDocumentKey(nextKey); setSource(nextSource); }); },
      locate(from: number, to: number) {
        workspaceRef.current?.revealSource(() => {
          const target = sourceRef.current!;
          target.focus({ preventScroll: true });
          target.setSelectionRange(from, to);
          root.dataset.located = String(target.offsetWidth > 0);
        });
      },
    } });
  }, [source]);
  return <I18nProvider locale={locale}>
    <MermaidWorkspace documentKey={documentKey} source={source} theme={theme} sourceRef={sourceRef} ref={workspaceRef}>
      <div className="source-workbench" style={{ flex: 1, minHeight: 250, display: 'grid' }}>
        <textarea className="source-editor" style={{ height: '100%', minHeight: 0 }} aria-label="Plain-text editor" ref={sourceRef}
          spellCheck={false} wrap="off" value={lineEndingProjection(source).text} onChange={event => setSource(applyTextareaEdit(source, event.currentTarget.value))} />
      </div>
    </MermaidWorkspace>
  </I18nProvider>;
}

createRoot(root).render(<TestApp />);
