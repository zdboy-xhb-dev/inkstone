import { escapeHtml } from './html.ts';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_DEPTH = 128;

export type XMindTopic = {
  title: string;
  attached: XMindTopic[];
  detached: XMindTopic[];
  note?: string;
  labels: string[];
};

export type XMindSheet = { title: string; root: XMindTopic | null };
export type XMindDocument = {
  sheets: XMindSheet[];
  omitted: { resources: number; images: number; relationships: number; links: number; richNotes: number; summaries: number };
};

export type XMindResult = { ok: true; document: XMindDocument } | {
  ok: false;
  code: 'legacy-xml' | 'invalid-archive' | 'invalid-content' | 'too-large';
  message: string;
};

type Fields = Record<string, unknown>;

function record(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

function title(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.replace(/\s*\r?\n\s*/g, ' ').trim() : fallback;
}

function invalidContent(message = 'XMind 的 content.json 缺少有效的画布或主题层级。'): XMindResult {
  return { ok: false, code: 'invalid-content', message };
}

function readTopic(value: unknown, omitted: XMindDocument['omitted'], depth: number): XMindTopic {
  if (depth > MAX_DEPTH) throw new Error(`XMind 的主题层级超过 ${MAX_DEPTH} 层。`);
  const entry = record(value);
  if (!entry) throw new Error('XMind 的画布包含无效主题。');
  const notes = record(entry.notes);
  const plain = record(notes?.plain)?.content;
  const groups = record(entry.children);
  if (Array.isArray(groups?.summary)) omitted.summaries += groups.summary.length;
  const children = (group: 'attached' | 'detached') => {
    const members = groups?.[group];
    if (members === undefined || members === null) return [];
    if (!Array.isArray(members)) throw new Error('XMind 的子主题列表无效。');
    return members.map(child => readTopic(child, omitted, depth + 1));
  };
  if (entry.image != null) omitted.images++;
  if (entry.href != null || entry.hyperlink != null) omitted.links++;
  if (notes?.realHTML != null) omitted.richNotes++;
  return {
    title: title(entry.title, '未命名主题'),
    attached: children('attached'),
    detached: children('detached'),
    note: typeof plain === 'string' && plain.trim() ? plain : undefined,
    labels: Array.isArray(entry.labels) ? entry.labels.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [],
  };
}

/** Accept a decoded content.json when the authorized host reads the container. */
export function parseXMindContent(content: string): XMindResult {
  try {
    const data: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
    if (!Array.isArray(data) || !data.length) return invalidContent();
    const omitted = { resources: 0, images: 0, relationships: 0, links: 0, richNotes: 0, summaries: 0 };
    const sheets = data.map((value, index) => {
      const sheet = record(value);
      if (!sheet || (sheet.rootTopic == null && sheet.class !== 'sheet')) throw new Error(`第 ${index + 1} 张 XMind 画布无效。`);
      if (Array.isArray(sheet.relationships)) omitted.relationships += sheet.relationships.length;
      const root = sheet.rootTopic == null ? null : readTopic(sheet.rootTopic, omitted, 1);
      return { title: title(sheet.title, `画布 ${index + 1}`), root };
    });
    return { ok: true, document: { sheets, omitted } };
  } catch (error) {
    return invalidContent(error instanceof SyntaxError ? 'XMind 的 content.json 损坏，无法读取画布。' : error instanceof Error ? error.message : undefined);
  }
}

/** Read the in-memory ZIP and extract only content.json. */
export async function parseXMind(bytes: ArrayBuffer | Uint8Array): Promise<XMindResult> {
  const archive = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (archive.byteLength > MAX_BYTES) return { ok: false, code: 'too-large', message: 'XMind 文件超过 50 MiB。' };
  if (archive.byteLength < 22 || archive[0] !== 0x50 || archive[1] !== 0x4b) {
    return { ok: false, code: 'invalid-archive', message: '无法读取 XMind 容器，文件可能已损坏。' };
  }
  try {
    const { ZipReader, Uint8ArrayReader } = await import('@zip.js/zip.js/lib/zip-native.js');
    const reader = new ZipReader(new Uint8ArrayReader(archive), { strictness: 'strict', useWebWorkers: false });
    try {
      const entries = await reader.getEntries();
      const entry = entries.find(item => !item.directory && item.filename === 'content.json');
      if (!entry || entry.directory) {
        return entries.some(item => !item.directory && item.filename === 'content.xml')
          ? { ok: false, code: 'legacy-xml', message: '这个 XMind 容器使用旧版 content.xml。请在 XMind 中另存为现代格式后再导入。' }
          : { ok: false, code: 'invalid-archive', message: 'XMind 容器中缺少 content.json。' };
      }
      const size = entry.uncompressedSize;
      if (size > MAX_BYTES) return { ok: false, code: 'too-large', message: 'XMind 的 content.json 解压后超过 50 MiB。' };
      const json = new Uint8Array(size);
      let offset = 0;
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.byteLength > size) throw new Error('XMind 容器中的 content.json 大小不匹配。');
          json.set(chunk, offset);
          offset += chunk.byteLength;
        },
      }), { checkCrc32: true });
      if (offset !== size) throw new Error('XMind 容器中的 content.json 大小不匹配。');
      const result = parseXMindContent(new TextDecoder('utf-8', { fatal: true }).decode(json));
      if (result.ok) {
        result.document.omitted.resources = entries.filter(item => !item.directory && /^(?:resources|attachments)\/.+/.test(item.filename)).length;
      }
      return result;
    } finally {
      await reader.close();
    }
  } catch {
    return { ok: false, code: 'invalid-archive', message: '无法读取 XMind 容器，目录或 content.json 可能已损坏。' };
  }
}

function topicHtml(topic: XMindTopic, floating = false): string {
  const branches = topic.attached.map(child => topicHtml(child)).join('') + topic.detached.map(child => topicHtml(child, true)).join('');
  const labels = topic.labels.length ? `<span class="inkstone-xmind-omitted">（${topic.labels.map(escapeHtml).join('、')}）</span>` : '';
  const note = topic.note ? `<div class="inkstone-xmind-note">${escapeHtml(topic.note)}</div>` : '';
  return `<li${floating ? ' class="inkstone-xmind-floating"' : ''}>${floating ? '<span class="inkstone-xmind-omitted">浮动主题 · </span>' : ''}${escapeHtml(topic.title)}${labels}${note}${branches ? `<ul>${branches}</ul>` : ''}</li>`;
}

export function renderXMindPreview(document: XMindDocument, sheetIndex?: number): string {
  const sheets = sheetIndex === undefined ? document.sheets : document.sheets.slice(sheetIndex, sheetIndex + 1);
  const counts = document.omitted;
  const omitted = [counts.resources && `${counts.resources} 个资源文件`, counts.images && `${counts.images} 张图片`,
    counts.relationships && `${counts.relationships} 条关系线`, counts.links && `${counts.links} 项链接`,
    counts.richNotes && `${counts.richNotes} 项富文本备注`, counts.summaries && `${counts.summaries} 个概要`].filter(Boolean).join('、');
  const notice = omitted ? `<p class="inkstone-xmind-omitted">导入大纲会省略${omitted}。</p>` : '';
  const preview = sheets.map(sheet => {
    const outline = sheet.root ? `<ul>${topicHtml(sheet.root)}</ul>` : '<p class="inkstone-xmind-omitted">空白画布</p>';
    return `<section class="inkstone-xmind-sheet"><h2>${escapeHtml(sheet.title)}</h2>${outline}</section>`;
  }).join('');
  return preview + notice;
}

function markdownText(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/[!-\/:-@\[-`{-~]/g, '\\$&');
}

function writeTopicMarkdown(lines: string[], topic: XMindTopic, depth: number, floating = false) {
  const indent = '  '.repeat(depth);
  const labels = topic.labels.length ? `（${topic.labels.map(markdownText).join('、')}）` : '';
  const value = `${floating ? '**浮动主题** ' : ''}${markdownText(topic.title)}${labels}`;
  lines.push(depth === 0 ? `## ${value}` : `${indent.slice(2)}- ${value}`);
  if (topic.note) {
    lines.push('');
    for (const note of topic.note.split(/\r\n|\n|\r/)) lines.push(`${indent}> ${markdownText(note)}`.trimEnd());
    lines.push('');
  }
  for (const child of topic.attached) writeTopicMarkdown(lines, child, depth + 1);
  for (const child of topic.detached) writeTopicMarkdown(lines, child, depth + 1, true);
}

/** Produce the contents of a separate Markdown document for Save As. */
export function xmindToMarkdown(document: XMindDocument): string {
  return document.sheets.map(sheet => {
    const lines = [`# ${markdownText(sheet.title)}`, ''];
    if (sheet.root) writeTopicMarkdown(lines, sheet.root, 0);
    return lines.join('\n').trimEnd();
  }).join('\n\n') + '\n';
}
