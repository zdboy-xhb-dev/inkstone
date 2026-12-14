// Only Markdown documents and commands using the rich codec need these packages.
// Keep the React binding in the same import as the model so the first committed
// EditorView never suspends while waiting for its wrapper.
export { Editor, EditorContent } from '@tiptap/react';
export { TextSelection } from '@tiptap/pm/state';
export { DOMSerializer } from '@tiptap/pm/model';
export { createExtensions, escapeHTML, findMatches, findTextMatches, getHeadings, markdownDestination, setEditorSearch } from './editor';
export { applyTextareaEdit, bufferedMarkdown, lineEndingProjection, markdownBuffer, markdownProjection, prepareDocumentState, putMarkdown } from './markdown-buffer';
export { codeHighlightStylesheet, createCodeClipboardSerializer, highlightCodeDOM, highlightReadyCodeDOM } from './code-highlight-export';
export { formatNodes, refreshFormatViews } from './editor-formats';
export { collectEquationTags, scanMarkdownFormats, createFormatPlaceholder, getFormatStylesheet, renderFormatPlaceholders } from './formats';
export { createSelectionMap } from './selection-map';
export { executeEditorCommand } from './menu-commands';
import './code-highlight.css';
