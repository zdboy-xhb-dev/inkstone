import { Editor } from '@tiptap/core';
import { createExtensions } from './editor';
import { formatNodes } from './editor-formats';
import { prepareMarkdownModel } from './markdown-buffer';

self.onmessage = ({ data }: MessageEvent<string>) => {
  const editor = new Editor({
    element: null,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    extensions: [...createExtensions(), ...formatNodes(() => ({}), () => false)],
  });
  try {
    self.postMessage({ prepared: prepareMarkdownModel(editor, data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
