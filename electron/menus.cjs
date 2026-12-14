'use strict';
// https://www.electronjs.org/docs/latest/api/menu-item
function menuTemplate({ send, preferences: p, state = {}, recent = [], native = {} }) {
  const sep = { type: 'separator' };
  const item = (label, action, accelerator, extra = {}) => ({ id: action, label, ...(accelerator ? { accelerator } : {}), click: () => send(action), ...extra });
  const check = (label, action, checked, accelerator, enabled = true) => item(label, action, accelerator, { type: 'checkbox', checked: !!checked, enabled });
  const rich = !state.source;
  const fmt = (label, name, accelerator) => check(label, `format:${name}`, state.format?.includes(name), accelerator, rich && !(name === 'highlight' && !p.highlightEnabled) && !(name === 'superscript' && !p.superscriptEnabled) && !(name === 'subscript' && !p.subscriptEnabled));
  return [
    { label: '文件(&F)', submenu: [
      item('新建', 'new', 'CmdOrCtrl+N'), item('打开…', 'open', 'CmdOrCtrl+O'), item('打开文件夹…', 'folder', 'CmdOrCtrl+Shift+O'),
      { label: '打开最近使用的文件', submenu: [...(recent.length ? recent.map((file, i) => item(`${i + 1}. ${file.replaceAll('&', '&&')}`, `recent:${file}`)) : [{ label: '没有最近文稿', enabled: false }]), sep, item('清除最近文件', 'clear-recents', undefined, { enabled: recent.length > 0 })] }, sep,
      item('保存', 'save', 'CmdOrCtrl+S'), item('另存为…', 'save-as', 'CmdOrCtrl+Shift+S'), item('从磁盘重新加载', 'revert'),
      { label: '导出', submenu: [item('HTML', 'export-html'), item('PDF', 'export-pdf'), { label: 'Word / EPUB / LaTeX（需要导出引擎）', enabled: false }] },
      item('打印…', 'print', 'CmdOrCtrl+P'), sep,
      item('在文件资源管理器中显示', 'reveal'), item('复制文件路径', 'copy-path'), sep,
      item('偏好设置…', 'preferences', 'CmdOrCtrl+,'), sep,
      { label: '关闭', role: 'close', accelerator: 'CmdOrCtrl+W' }, { label: '退出', id: 'quit', click: native.quit },
    ] },
    { label: '编辑(&E)', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, sep,
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, item('粘贴为纯文本', 'paste-plain', 'CmdOrCtrl+Shift+V'), item('删除', 'delete-selection'), sep,
      item('复制为 Markdown', 'copy-markdown', 'CmdOrCtrl+Shift+C'), item('复制为 HTML', 'copy-html'), sep,
      { label: '选择', submenu: [item('全选', 'select-all', 'CmdOrCtrl+A'), item('选择当前单词', 'select-word'), item('选择当前行', 'select-line')] },
      { label: '查找和替换', submenu: [item('查找…', 'find', 'CmdOrCtrl+F'), item('查找下一个', 'find-next', 'F3'), item('查找上一个', 'find-previous', 'Shift+F3'), item('替换…', 'replace', 'CmdOrCtrl+H')] },
      { label: '跳转', submenu: [item('跳转到开头', 'jump-top', 'CmdOrCtrl+Home'), item('跳转到末尾', 'jump-bottom', 'CmdOrCtrl+End')] }, sep,
      check('拼写检查', 'spellcheck', p.spellcheck),
    ] },
    { label: '段落(&P)', submenu: [
      ...[1, 2, 3, 4, 5, 6].map(level => check(`${['一', '二', '三', '四', '五', '六'][level - 1]}级标题`, `heading:${level}`, state.heading === level, `CmdOrCtrl+${level}`, rich)),
      check('段落', 'heading:0', !state.heading, 'CmdOrCtrl+0', rich),
      item('增加标题级别', 'paragraph:increase-heading', 'CmdOrCtrl+=', { enabled: rich }), item('降低标题级别', 'paragraph:decrease-heading', 'CmdOrCtrl+-', { enabled: rich }), sep,
      item('表格', 'paragraph:table', 'CmdOrCtrl+T', { enabled: rich }), item('代码块', 'paragraph:code-block', 'CmdOrCtrl+Shift+K', { enabled: rich }), item('公式块', 'paragraph:math-block'),
      item('引用', 'paragraph:quote', 'CmdOrCtrl+Shift+Q', { enabled: rich }), item('水平分割线', 'paragraph:horizontal-rule', 'CmdOrCtrl+Shift+-', { enabled: rich }), sep,
      item('有序列表', 'paragraph:ordered-list', 'CmdOrCtrl+Shift+[', { enabled: rich }), item('无序列表', 'paragraph:bullet-list', 'CmdOrCtrl+Shift+]', { enabled: rich }),
      { label: '任务列表', submenu: [item('任务列表', 'paragraph:task-list', undefined, { enabled: rich }), item('切换任务状态', 'paragraph:task-toggle', undefined, { enabled: rich })] },
      item('增加缩进', 'paragraph:list-indent', 'CmdOrCtrl+]', { enabled: rich }), item('减少缩进', 'paragraph:list-outdent', 'CmdOrCtrl+[', { enabled: rich }),
      { label: '表格操作', submenu: [item('在下方插入行', 'paragraph:table-row-after', undefined, { enabled: rich }), item('在右侧插入列', 'paragraph:table-column-after', undefined, { enabled: rich }), item('删除表格', 'paragraph:table-delete', undefined, { enabled: rich })] },
    ] },
    { label: '格式(&O)', submenu: [
      fmt('加粗', 'bold', 'CmdOrCtrl+B'), fmt('斜体', 'italic', 'CmdOrCtrl+I'), fmt('下划线', 'underline', 'CmdOrCtrl+U'), fmt('代码', 'code', 'CmdOrCtrl+Shift+`'), fmt('删除线', 'strike', 'Alt+Shift+5'),
      fmt('高亮', 'highlight'), fmt('上标', 'superscript'), fmt('下标', 'subscript'), sep,
      item('超链接…', 'format:link', 'CmdOrCtrl+K', { enabled: rich }), item('图像…', 'format:image', 'CmdOrCtrl+Shift+I'), item('清除样式', 'format:clear', 'CmdOrCtrl+\\', { enabled: rich }), item('换行符', 'format:linebreak', 'Shift+Return', { enabled: rich }),
    ] },
    { label: '视图(&V)', submenu: [
      check('源代码模式', 'source', state.source, 'CmdOrCtrl+/'), check('专注模式', 'focus', state.focus, 'F8'), check('打字机模式', 'typewriter', p.typewriter, 'F9'), sep,
      check('侧边栏', 'sidebar', state.sidebar), check('大纲', 'outline', state.outline), check('工具栏', 'show-toolbar', p.showToolbar), check('状态栏', 'show-statusbar', p.showStatusBar), sep,
      { label: '全屏', role: 'togglefullscreen', accelerator: 'F11' }, check('保持在最前', 'always-on-top', p.alwaysOnTop),
      { label: '缩放', submenu: [{ label: '放大', role: 'zoomIn', accelerator: 'CmdOrCtrl+Alt+=' }, { label: '缩小', role: 'zoomOut', accelerator: 'CmdOrCtrl+Alt+-' }, { label: '实际大小', role: 'resetZoom', accelerator: 'CmdOrCtrl+Alt+0' }] },
    ] },
    { label: '主题(&T)', submenu: [
      ...[['paper', '墨页 · 纸白'], ['github', 'Github'], ['newsprint', 'Newsprint'], ['night', 'Night'], ['pixyll', 'Pixyll'], ['whitey', 'Whitey'], ['system', '跟随系统']].map(([value, label]) => item(label, `theme:${value}`, undefined, { type: 'radio', checked: p.theme === value })),
      sep, item('主题与字体设置…', 'preferences:appearance'),
    ] },
    { label: '帮助(&H)', submenu: [item('Markdown 参考', 'quick-reference'), item('快捷键与使用说明', 'help'), sep, item('检查更新…', 'check-update'), item('关于墨页', 'about')] },
  ];
}
module.exports = { menuTemplate };
