import test from 'node:test';
import assert from 'node:assert/strict';
import { textOutline } from '../src/text-outline.ts';

test('novel hierarchy and exact original offsets cover Chinese, Arabic, fullwidth and bare 第xx headings', () => {
  const titles = [
    ['第一部 风起', 1], ['第２卷 风起之二', 1], ['第1章 开始', 2], ['第两百零三回 故事', 2],
    ['第三节 早晨', 3], ['第一百二十', 2], ['第123', 2], ['一、起床', 3], ['（二）洗漱', 4],
    ['3. 早餐', 3], ['(4) 出门', 4], ['序章', 2], ['尾声', 2], ['## Markdown literal title', 2],
  ];
  let text = '普通正文中提到第一章，但不是标题。\r\n';
  const expected = [];
  for (const [title, level] of titles) {
    const prefix = title === '第123' ? '  ' : '';
    expected.push({ text: title.startsWith('## ') ? title.slice(3) : title, level, offset: text.length + prefix.length });
    text += prefix + title + '\r\n这里是正文内容。\r\n';
  }
  const result = textOutline(text);
  assert.deepEqual(result.headings, expected); assert.equal(result.truncated, false);
  for (const item of result.headings) assert.ok(text.slice(item.offset).startsWith(item.text) || text.slice(item.offset).startsWith('## '));
});

test('paragraph mentions, fence contents and very long lines are excluded; cap reports truncation', () => {
  const text = '普通正文第一章 内容\n第一章这是一个完整的句子。\n```txt\n第二章 围栏内示例\n```\n' + '第三章 长段'.repeat(60) + '\n第一章 真正标题\n第二章 后续标题\n第三章 超过上限\n';
  assert.deepEqual(textOutline(text).headings.map(item => item.text), ['第一章 真正标题', '第二章 后续标题', '第三章 超过上限']);
  const limited = textOutline(text, 2); assert.equal(limited.headings.length, 2); assert.equal(limited.truncated, true);
});
