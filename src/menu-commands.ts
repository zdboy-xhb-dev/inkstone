import type { Editor } from '@tiptap/core';

/** Native menu commands share exactly the same transactions as the toolbar. */
export function executeEditorCommand(editor: Editor, action: string): boolean {
  if (action.startsWith('heading:')) {
    const level = Number(action.slice(8));
    if (!Number.isInteger(level) || level < 0 || level > 6) return false;
    return level === 0 ? editor.chain().focus().setParagraph().run() : editor.chain().focus().setHeading({ level: level as 1 | 2 | 3 | 4 | 5 | 6 }).run();
  }
  if (action.startsWith('format:')) {
    const name = action.slice(7);
    if (['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'superscript', 'subscript'].includes(name)) {
      if (!editor.schema.marks[name]) return false;
      return editor.chain().focus().toggleMark(name).run();
    }
    if (name === 'clear') return editor.chain().focus().unsetAllMarks().clearNodes().run();
    if (name === 'linebreak') return editor.chain().focus().setHardBreak().run();
    return false;
  }
  const item = editor.isActive('taskItem') ? 'taskItem' : 'listItem';
  switch (action) {
    case 'paragraph:increase-heading': {
      const level = Number(editor.getAttributes('heading').level || 0);
      return editor.chain().focus().setHeading({ level: Math.max(1, level - 1) as 1 | 2 | 3 | 4 | 5 | 6 }).run();
    }
    case 'paragraph:decrease-heading': {
      const level = Number(editor.getAttributes('heading').level || 0);
      return editor.chain().focus().setHeading({ level: Math.min(6, Math.max(1, level + 1)) as 1 | 2 | 3 | 4 | 5 | 6 }).run();
    }
    case 'paragraph:table': return editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    case 'paragraph:code-block': return editor.chain().focus().toggleCodeBlock().run();
    case 'paragraph:quote': return editor.chain().focus().toggleBlockquote().run();
    case 'paragraph:horizontal-rule': return editor.chain().focus().setHorizontalRule().run();
    case 'paragraph:bullet-list': return editor.chain().focus().toggleBulletList().run();
    case 'paragraph:ordered-list': return editor.chain().focus().toggleOrderedList().run();
    case 'paragraph:task-list': return editor.chain().focus().toggleTaskList().run();
    case 'paragraph:task-toggle': return editor.isActive('taskItem') && editor.chain().focus().updateAttributes('taskItem', { checked: !editor.getAttributes('taskItem').checked }).run();
    case 'paragraph:list-indent': return editor.chain().focus().sinkListItem(item).run();
    case 'paragraph:list-outdent': return editor.chain().focus().liftListItem(item).run();
    case 'paragraph:table-row-after': return editor.chain().focus().addRowAfter().run();
    case 'paragraph:table-column-after': return editor.chain().focus().addColumnAfter().run();
    case 'paragraph:table-delete': return editor.chain().focus().deleteTable().run();
    default: return false;
  }
}
