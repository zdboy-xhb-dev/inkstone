import type { Editor } from '@tiptap/react';
import type { DocumentPreview } from './types';
import { richRenderer, specialRenderer } from './startup-surface-modules';
import { captureSourceScroll, restoreSourceScroll, sourceLayout } from './navigation';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Bold, Italic, Strikethrough, Heading1, Heading2, List, ListOrdered, ListChecks, Quote, Code2, Link2, ImagePlus, Table2, Undo2, Redo2, ChevronDown } from 'lucide-react';
import { DEFAULT_PREFERENCES, type Preferences } from './preferences';
import { useI18n } from './i18n';
import { useTextPage } from './PagedTextEditor';
import { readerNavigation } from './readerNavigation';
import type { MermaidWorkspaceHandle } from './special-documents';
import type { FormatRenderOptions } from './formats';

type Props = {
  editor: Editor | null;
  source: boolean;
  markdown: string;
  onChange(value: string): void;
  onLink(): void;
  onImage(): void;
  sourceRef: RefObject<HTMLTextAreaElement | null>;
  loading: boolean;
  plainText?: boolean;
  sourceLabel?: string;
  reading?: boolean;
  largeText?: boolean;
  documentKey?: string;
  preferences?: Preferences;
  sourcePreview?: ReactNode;
  acceptsEdits?(): boolean;
  mermaid?: { source: string; theme: FormatRenderOptions['theme']; workspaceRef: RefObject<MermaidWorkspaceHandle | null> };
  readOnlyPreview?: ReactNode;
  preview?: DocumentPreview | null;
  initialAnchor?: number;
  onViewportPending?(pending: boolean): void;
};

const sourcePairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', '（': '）', '【': '】', '「': '」', '"': '"', "'": "'", '“': '”', '‘': '’' };

function SourceEditor(props: Omit<Props, 'editor' | 'source' | 'onLink' | 'onImage'> & { preferences: Preferences }) {
  const { markdown, onChange, sourceRef, loading, preferences, plainText, largeText, reading, sourceLabel, preview } = props;
  const page = useTextPage(props);
  const { t } = useI18n();
  const gutter = useRef<HTMLDivElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const reserveNumbers = preferences.sourceLineNumbers && !reading;
  const lines = !preview && !largeText && reserveNumbers ? markdown.split('\n', 5002) : [];
  const showNumbers = reserveNumbers && lines.length > 0 && lines.length <= 5000;
  const wrap = reading || preferences.sourceWordWrap;
  const reservePages = useRef(Boolean(preview));
  useLayoutEffect(() => {
    const textarea = sourceRef.current;
    if (!preview || !textarea) return;
    const index = preview.viewAnchor ?? 0;
    // A history slice can start at the saved line. Zero inset aligns the
    // glyph with the viewport edge, while scrollTop = 0 leaves leading space.
    if (index || preview.viewPageInset != null) {
      restoreSourceScroll(textarea, { index, inset: preview.viewPageInset ?? 0, offset: preview.viewStart ?? 0 });
    } else textarea.scrollTop = 0;
    let layout = sourceLayout(textarea);
    let top = textarea.scrollTop;
    const onScroll = () => { if (textarea.clientWidth === parseFloat(layout.width)) top = textarea.scrollTop; };
    const reflow = () => {
      if (!textarea.isConnected || !textarea.clientWidth) return;
      const next = sourceLayout(textarea);
      if (Object.keys(layout).every(key => layout[key] === next[key])) return;
      if (top) restoreSourceScroll(textarea, captureSourceScroll(textarea, 'visible', layout, top));
      layout = next;
      top = textarea.scrollTop;
    };
    const resize = new ResizeObserver(reflow);
    const typography = new MutationObserver(reflow);
    resize.observe(textarea);
    typography.observe(textarea, { attributes: true, attributeFilter: ['style', 'wrap'] });
    const root = textarea.closest('.app');
    if (root) typography.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    textarea.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      resize.disconnect();
      typography.disconnect();
      textarea.removeEventListener('scroll', onScroll);
    };
  }, [preview, sourceRef]);
  const lineHeight = Math.max(22, Math.round(preferences.sourceFontSize * 1.8));
  const [heights, setHeights] = useState<number[]>([]);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const textarea = sourceRef.current;
    if (!textarea || !showNumbers) return;
    const measure = () => {
      const style = getComputedStyle(textarea);
      const nextWidth = textarea.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0');
      setWidth(current => current === nextWidth ? current : nextWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [sourceRef, showNumbers, preferences.sourceFontSize, preferences.codeFontFamily]);
  useLayoutEffect(() => {
    if (!showNumbers) return;
    const next = Array.from(mirror.current?.children || [], line => Math.max(lineHeight, (line as HTMLElement).getBoundingClientRect().height));
    setHeights(current => current.length === next.length && current.every((height, index) => height === next[index]) ? current : next);
    if (gutter.current && sourceRef.current) gutter.current.style.transform = `translateY(${-sourceRef.current.scrollTop}px)`;
  }, [markdown, width, showNumbers, preferences.sourceWordWrap, lineHeight, preferences.tabSize, sourceRef]);
  const replace = (value: string, start: number, end = start) => {
    const target = sourceRef.current;
    onChange(value);
    requestAnimationFrame(() => { if (target && target === sourceRef.current && target.value === value && document.activeElement === target) target.setSelectionRange(start, end); });
  };
  const typography = { fontFamily: 'var(--mono)', fontSize: 'var(--source-font-size, ' + preferences.sourceFontSize + 'px)', lineHeight: `${lineHeight}px`, tabSize: preferences.tabSize };
  return <>
    <div className="source-workbench" style={{ flex: 1, minHeight: 250, position: 'relative', display: 'grid', gridTemplateColumns: reserveNumbers ? '42px minmax(0, 1fr)' : 'minmax(0, 1fr)', overflow: 'hidden' }}>
      {reserveNumbers && <div aria-hidden="true" className="source-gutter" title={!showNumbers && !preview ? t('editor.sourceLargeNote') : undefined} style={{ ...typography, overflow: 'hidden', borderRight: '1px solid var(--border)', paddingRight: 10, marginRight: 10, color: 'var(--muted)', textAlign: 'right', userSelect: 'none' }}><div ref={gutter}>{showNumbers && lines.map((_line, index) => <div key={index} style={{ height: heights[index] || lineHeight }}>{index + 1}</div>)}</div></div>}
      <textarea key={page.epoch} ref={sourceRef} aria-label={sourceLabel || t(reading ? 'editor.label.reading' : plainText ? 'editor.label.plain' : 'editor.label.markdown')}
        className={`source-editor${preview ? ' document-preview-text' : page.paged ? ' paged-text-editor' : ''}`}
        data-preview-length={preview?.text.length} data-paged={page.paged || undefined}
        data-offset={preview ? preview.viewStart ?? 0 : page.paged ? page.start : undefined} data-total-length={page.paged ? markdown.length : undefined}
        value={page.text} readOnly={Boolean(preview || reading || loading)} spellCheck={!preview && !largeText && preferences.spellcheck} wrap={wrap ? 'soft' : 'off'}
        style={{ ...typography, height: '100%', minHeight: 0, whiteSpace: wrap ? 'pre-wrap' : 'pre', overflowWrap: wrap ? 'anywhere' : 'normal' }}
        onScroll={event => { if (gutter.current) gutter.current.style.transform = `translateY(${-event.currentTarget.scrollTop}px)`; }}
        {...page.events} onPointerDown={page.clearSelection} onKeyDown={event => {
        page.clearSelection();
        // A second navigation key can cancel Chromium's animated Ctrl+End
        // before it reaches the preview boundary that reveals the next block.
        if (preview && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
            (event.key === 'Home' || event.key === 'End') && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
          event.preventDefault();
          const area = event.currentTarget;
          const atEnd = event.key === 'End';
          const position = atEnd ? area.value.length : 0;
          area.setSelectionRange(position, position);
          area.scrollTo({ top: atEnd ? area.scrollHeight : 0, left: 0, behavior: 'instant' });
          return;
        }
        if (reading && readerNavigation(event.nativeEvent, event.currentTarget, preferences.arrowScrollStep)) { event.stopPropagation(); return; }
        // Chromium pages a read-only textarea on Space. That smooth scroll can
        // outlive the preview and overwrite an explicit scroll or selection.
        if (preview && !reading && event.key === ' ' && !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          return;
        }
        if (loading || plainText || largeText || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        const target = event.currentTarget;
        const from = target.selectionStart, to = target.selectionEnd;
        if (event.key === 'Tab' && !event.shiftKey) {
          event.preventDefault();
          const indentation = ' '.repeat(preferences.tabSize);
          if (from !== to) {
            const blockStart = markdown.lastIndexOf('\n', from - 1) + 1;
            const selected = markdown.slice(blockStart, to);
            const blockLines = selected.split('\n');
            const indented = blockLines.map((line, index) => index === blockLines.length - 1 && line === '' ? line : indentation + line).join('\n');
            replace(markdown.slice(0, blockStart) + indented + markdown.slice(to), from + indentation.length, to + indented.length - selected.length);
          } else replace(markdown.slice(0, from) + indentation + markdown.slice(to), from + indentation.length);
          return;
        }
        const before = markdown[from - 1] || '', after = markdown[to] || '';
        const lineStart = markdown.lastIndexOf('\n', from - 1) + 1;
        const beforeLine = markdown.slice(lineStart, from);
        // Keep quoted strings and bracket completion out of fenced code blocks.
        const fences = markdown.slice(0, lineStart).match(/^\s*(?:`{3,}|~{3,})/gm) || [];
        const inCode = fences.length % 2 === 1 || /^(?: {4}|\t)/.test(beforeLine);
        if (inCode) return;
        const key = event.key;
        const quote = key === '"' || key === "'";
        const pairing = quote ? preferences.autoPairQuotes : preferences.autoPairBrackets;
        if (key === 'Backspace' && from === to) {
          const quoteBefore = ['"', "'", '“', '‘'].includes(before);
          if (sourcePairs[before] === after && (quoteBefore ? preferences.autoPairQuotes : preferences.autoPairBrackets)) { event.preventDefault(); replace(markdown.slice(0, from - 1) + markdown.slice(to + 1), from - 1); }
          return;
        }
        if (pairing && from === to && Object.values(sourcePairs).includes(key) && key === after) { event.preventDefault(); target.setSelectionRange(to + 1, to + 1); return; }
        let opening = key, closing = sourcePairs[key];
        if (preferences.smartPunctuation && quote) {
          if (before && !/[\s([{（【「“‘]/.test(before)) {
            event.preventDefault();
            const right = key === '"' ? '”' : '’';
            if (from === to && after === right) target.setSelectionRange(to + 1, to + 1);
            else replace(markdown.slice(0, from) + right + markdown.slice(to), from + 1);
            return;
          }
          opening = key === '"' ? '“' : '‘'; closing = sourcePairs[opening];
        }
        if (pairing && closing && (!quote || !/[\p{L}\p{N}]/u.test(before))) {
          event.preventDefault();
          replace(markdown.slice(0, from) + opening + markdown.slice(from, to) + closing + markdown.slice(to), from + opening.length, to + opening.length);
        } else if (opening !== key) { event.preventDefault(); replace(markdown.slice(0, from) + opening + markdown.slice(to), from + opening.length); }
      }} />
      {showNumbers && <div ref={mirror} aria-hidden="true" style={{ ...typography, position: 'absolute', visibility: 'hidden', pointerEvents: 'none', left: 0, top: 0, width, whiteSpace: (preferences.sourceWordWrap && !largeText) ? 'pre-wrap' : 'pre', overflowWrap: (preferences.sourceWordWrap && !largeText) ? 'anywhere' : 'normal' }}>{lines.map((line, index) => <div key={index} style={{ minHeight: lineHeight }}>{line || '\u200b'}</div>)}</div>}
    </div>
    {!reading && (reservePages.current || page.paged) && <div className="source-page-footer">{page.controls}{preview && <span className="document-preview-label">{sourceLabel}</span>}</div>}
  </>;
}

export function EditorPane({ editor, source, markdown, onChange, onLink, onImage, sourceRef, loading, plainText, largeText, reading, documentKey, sourceLabel, preferences = DEFAULT_PREFERENCES, sourcePreview, readOnlyPreview, acceptsEdits, mermaid, initialAnchor, onViewportPending, preview }: Props) {
  const { t } = useI18n();
  const EditorContent = richRenderer.current?.EditorContent;
  const MermaidWorkspace = specialRenderer.current?.MermaidWorkspace;
  const tableMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (tableMenu.current && !tableMenu.current.contains(event.target as Node)) tableMenu.current.open = false;
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);
  const locked = source || !editor || loading;
  const command = (action: (value: Editor) => unknown) => { if (editor && !locked && (acceptsEdits?.() ?? true)) action(editor); };
  const sourceEditor = <SourceEditor key={documentKey} sourceLabel={sourceLabel} plainText={plainText} reading={reading} markdown={markdown} onChange={onChange} sourceRef={sourceRef} loading={loading} preferences={preferences} initialAnchor={initialAnchor} onViewportPending={onViewportPending} largeText={largeText} preview={preview} />;
  const tool = (label: string, icon: React.ReactNode, action: (value: Editor) => unknown, active = false, extra = '') =>
    <button type="button" className={`icon-button format-button ${active ? 'active' : ''} ${extra}`} title={label} aria-label={label} aria-pressed={active} disabled={locked} onMouseDown={event => event.preventDefault()} onClick={() => command(action)}>{icon}</button>;
  return <>
    {!readOnlyPreview && !(source && plainText) && <div className={`format-toolbar ${source ? 'source-toolbar' : ''}`} role="toolbar" aria-label={t('editor.toolbar')}>
      <div className="toolbar-group">
        {tool(t('editor.heading1'), <Heading1 />, e => e.chain().focus().toggleHeading({ level: 1 }).run(), editor?.isActive('heading', { level: 1 }))}
        {tool(t('editor.heading2'), <Heading2 />, e => e.chain().focus().toggleHeading({ level: 2 }).run(), editor?.isActive('heading', { level: 2 }))}
      </div>
      <div className="toolbar-group">
        {tool(t('editor.bold'), <Bold />, e => e.chain().focus().toggleBold().run(), editor?.isActive('bold'))}
        {tool(t('editor.italic'), <Italic />, e => e.chain().focus().toggleItalic().run(), editor?.isActive('italic'))}
        {tool(t('editor.strike'), <Strikethrough />, e => e.chain().focus().toggleStrike().run(), editor?.isActive('strike'), 'optional-tool')}
      </div>
      <div className="toolbar-group">
        {tool(t('editor.bulletList'), <List />, e => e.chain().focus().toggleBulletList().run(), editor?.isActive('bulletList'))}
        {tool(t('editor.orderedList'), <ListOrdered />, e => e.chain().focus().toggleOrderedList().run(), editor?.isActive('orderedList'), 'optional-tool')}
        {tool(t('editor.taskList'), <ListChecks />, e => e.chain().focus().toggleTaskList().run(), editor?.isActive('taskList'))}
      </div>
      <div className="toolbar-group">
        {tool(t('editor.quote'), <Quote />, e => e.chain().focus().toggleBlockquote().run(), editor?.isActive('blockquote'))}
        {tool(t('editor.codeBlock'), <Code2 />, e => e.chain().focus().toggleCodeBlock().run(), editor?.isActive('codeBlock'))}
        {tool(t('editor.link'), <Link2 />, () => onLink(), editor?.isActive('link'))}
        {tool(t('editor.image'), <ImagePlus />, () => onImage(), false, 'optional-tool')}
        <details className="toolbar-menu optional-tool" ref={tableMenu}>
          <summary className={`icon-button ${locked ? 'disabled' : ''}`} title={t('editor.table.menu')} aria-label={t('editor.table.menu')} aria-disabled={locked} onClick={event => { if (locked || acceptsEdits?.() === false) event.preventDefault(); }}><Table2 /><ChevronDown className="tiny-icon" /></summary>
          <div className="menu-popover table-popover">
            <button disabled={locked} onClick={() => { command(e => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()); if (tableMenu.current) tableMenu.current.open = false; }}>{t('editor.table.insert')}</button>
            <button disabled={locked || !editor?.isActive('table')} onClick={() => command(e => e.chain().focus().addRowAfter().run())}>{t('editor.table.rowAfter')}</button>
            <button disabled={locked || !editor?.isActive('table')} onClick={() => command(e => e.chain().focus().addColumnAfter().run())}>{t('editor.table.columnAfter')}</button>
            <button disabled={locked || !editor?.isActive('table')} onClick={() => command(e => e.chain().focus().deleteRow().run())}>{t('editor.table.deleteRow')}</button>
            <button disabled={locked || !editor?.isActive('table')} onClick={() => command(e => e.chain().focus().deleteColumn().run())}>{t('editor.table.deleteColumn')}</button>
            <button disabled={locked || !editor?.isActive('table')} onClick={() => { command(e => e.chain().focus().deleteTable().run()); if (tableMenu.current) tableMenu.current.open = false; }}>{t('editor.table.deleteTable')}</button>
          </div>
        </details>
      </div>
      <div className="toolbar-spacer" />
      <div className="toolbar-group history-group">
        {tool(t('editor.undo'), <Undo2 />, e => e.chain().focus().undo().run())}
        {tool(t('editor.redo'), <Redo2 />, e => e.chain().focus().redo().run())}
      </div>
      {source && <span className="source-toolbar-note">{t(plainText ? 'editor.sourceNote' : 'editor.markdownNote')}</span>}
    </div>}
    <div className={`document-scroll ${source ? 'is-source' : ''}`} id="document-scroll">
      <div className="paper-column" hidden={source}>{editor && EditorContent && <EditorContent editor={editor} />}</div>
      {readOnlyPreview ? <div className="paper-column">{readOnlyPreview}</div> : source && (mermaid && MermaidWorkspace ?
        <MermaidWorkspace documentKey={documentKey ?? ''} source={mermaid.source} theme={mermaid.theme} sourceRef={sourceRef} ref={mermaid.workspaceRef}>{sourceEditor}</MermaidWorkspace>
        : <div className={`source-column${preview ? ' document-preview' : ''}`} data-preview-path={preview?.path} data-preview-total-bytes={preview?.totalBytes} data-preview-head-bytes={preview?.headBytes} data-preview-encoding={preview?.encoding} data-preview-view-start={preview ? preview.viewStart ?? 0 : undefined} data-preview-view-anchor={preview ? preview.viewAnchor ?? 0 : undefined}>{sourceEditor}{sourcePreview}</div>)}
    </div>
  </>;
}
