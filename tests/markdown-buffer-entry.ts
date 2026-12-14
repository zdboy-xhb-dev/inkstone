import { Editor } from '@tiptap/core';
import { createExtensions, findMatches } from '../src/editor';
import { bufferedMarkdown, markdownBuffer, putMarkdown } from '../src/markdown-buffer';
import { createSelectionMap } from '../src/selection-map';
import { mixedMarkdown } from './markdown-buffer.fixture.mjs';

const node = document.getElementById('editor')!;
const errors: string[] = [];
const editor = new Editor({ element: node, extensions: [...createExtensions(), markdownBuffer(() => errors.push('源范围无法定位'))] });
putMarkdown(editor, mixedMarkdown, false);
Object.assign(window, { editor, mixedMarkdown, errors, findMatches, raw: () => bufferedMarkdown(editor), putMarkdown, createSelectionMap });
