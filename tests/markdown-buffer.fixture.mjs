// Exact source used by both Markdown editor prototypes.
export const mixedMarkdown = '\ufeff' + [
  '---\r\n', '标题:   样本\r\n', '---\r\n', '\r\n',
  '## 中文标题 ##  \r\n', '\n',
  '首段 __强调__ 与 [图书][read]，改这里。  \r\n', '\n',
  '第二段保留 `价格 $20$`、$$x^2$$ 和脚注[^n]。\n', '\n',
  '| 姓名| 城市 |\r\n', '|:---|---:|\n', '|甲 |北京|\r\n', '\n',
  '~~~~ mermaid\r\n', 'graph TD\n', 'A[中文] --> B[流程]\r\n', '~~~~\n', '\n',
  '```` text\n', '```\n', '价格 $20$\n', '```\n', '````\n', '\n',
  '<!--原样保留-->\n', '\n',
  '[^n]: 脚注原文\n', '\n',
  '[read]: <图 片.png> "原题注"\n', '\n',
  '末段 \t  \r\n', '\n', '\r\n',
].join('');
