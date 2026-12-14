import fs from 'node:fs/promises';
import path from 'node:path';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/lib/zip-native.js';

export const mixed = String.raw`# 中文混合验收

第一段待校，含纸面字体与中文标点。

单价 $100，转义 \$20，代码中的 \`$30$\`，行内公式 $x^2+7$。

$$
\begin{pmatrix}1&2\\3&4\end{pmatrix}
$$

| 项目 | 数量 |
| --- | ---: |
| 表格数据 | 42 |

![本地图像](素材/图%20像.png)

\`\`\`mermaid
flowchart LR
  A[中文流程起点] --> B[中文流程终点]
\`\`\`

\`\`\`JavaScript title="export"
const exportInkstone = "offline-text";
\`\`\`

\`\`\`unknown-inkstone-language
<plain-source> & still literal
\`\`\`

末段需要完整输出。
`.replaceAll('\\`', '`');
export const editedMixed = mixed.replace('第一段待校', '第一段已校对');
export const badMath = String.raw`\inkstoneUnknown{7}`;
export const badDiagram = 'flowchart LR\n  A[缺少右括号 -->';
export const fixedDiagram = 'flowchart LR\n  A[修复起点] --> B[修复终点]';
export const invalidFormats = `# 格式错误隔离\n\n公式前段 $${badMath}$。\n\n\`\`\`mermaid\n${badDiagram}\n\`\`\`\n\n格式错误之外的段落可以继续编辑。\n`;

export async function xmindFixtures(directory) {
  const modern = [
    { title: '产品画布', rootTopic: { id: 'root', title: '中文主题', labels: ['验收标签'], notes: { plain: { content: '纯文本备注' }, realHTML: '<p>富文本备注</p>' },
      children: { attached: [{ id: 'child', title: '附属议题', image: { src: 'xap:resources/image.png' } }], detached: [{ id: 'floating', title: '自由议题' }] } },
    relationships: [{ end1Id: 'root', end2Id: 'child' }] },
    { title: '第二画布', rootTopic: { title: '第二个主题' } },
  ];
  async function archive(name, entries) {
    const filename = path.join(directory, name);
    const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    for (const [entry, value] of Object.entries(entries)) {
      await zip.add(entry, typeof value === 'string' ? new TextReader(value) : new Uint8ArrayReader(value));
    }
    await fs.writeFile(filename, await zip.close());
    return filename;
  }
  const picture = await fs.readFile(new URL('../assets/inkstone.png', import.meta.url));
  const files = {
    modern: await archive('多画布 附件.xmind', { 'content.json': JSON.stringify(modern), 'resources/image.png': picture }),
    legacy: await archive('旧 XML.xmind', { 'content.xml': '<?xml version="1.0"?><xmap-content><sheet><topic id="r"><title>旧版主题</title></topic></sheet></xmap-content>' }),
    jsonError: await archive('损坏 JSON.xmind', { 'content.json': '[{"title":' }),
    broken: path.join(directory, '损坏 容器.xmind'),
  };
  await fs.writeFile(files.broken, Buffer.from('PK\u0003\u0004截断的容器'));
  return files;
}

export const textLimit = 50 * 1024 * 1024;
export const txtOld = '原始末句';
export const txtNew = '验收末句';
export function largeChineseBytes(tail = txtOld) {
  const head = Buffer.from('\ufeff第1章 河岸\r\n');
  const end = Buffer.from(`\r\n第99章 末章\r\n${tail}\r\n`);
  const line = Buffer.from('清晨河岸覆着薄雾。行人慢慢过桥，远山显出轮廓。\r\n');
  const fill = Buffer.alloc(textLimit - head.length - end.length, 0x20);
  fill.fill(line, 0, fill.length - fill.length % line.length);
  return Buffer.concat([head, fill, end]);
}
