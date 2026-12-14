'use strict';
// API reference: https://nodejs.org/docs/latest-v24.x/api/fs.html
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { decodeText, encodeText } = require('./text-codec.cjs');

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.txt']);
const MAX_BYTES = 50 * 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isWithin = (root, file) => {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const isMarkdown = (file) => TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());

async function assertNoLinks(file, allowMissing = false) {
  let component = path.resolve(file);
  while (true) {
    try {
      if ((await fs.lstat(component)).isSymbolicLink()) throw new Error('不能通过符号链接或目录联接访问文档。');
    } catch (error) { if (error.code !== 'ENOENT' || !allowMissing) throw error; }
    const parent = path.dirname(component);
    if (parent === component) break;
    component = parent;
  }
}

function validateName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('请输入文档名称。');
  name = name.trim();
  if (name.length > 120 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) {
    throw new Error('名称不能包含路径、系统保留名称或特殊符号。');
  }
  if (!path.extname(name)) name += '.md';
  if (!isMarkdown(name)) throw new Error('请使用 .md、.markdown 或 .txt 扩展名。');
  return name;
}

class FileService {
  constructor() {
    this.root = '';
    this.grants = new Set();
    this.baselines = new Map();
    this.writeQueue = Promise.resolve();
    this.showHiddenFiles = false;
    this.lineEnding = 'preserve';
  }

  async setRoot(root) {
    const canonical = await fs.realpath(root);
    if (!(await fs.stat(canonical)).isDirectory()) throw new Error('请选择文件夹。');
    this.root = canonical;
    this.grants.clear();
    this.baselines.clear();
    return this.workspace();
  }

  async grantFile(file) {
    await assertNoLinks(file);
    const canonical = await fs.realpath(file);
    if (!isMarkdown(canonical)) throw new Error('只能打开 Markdown 或文本文件。');
    this.grants.add(canonical);
    return canonical;
  }

  async authorize(file, { allowMissing = false } = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) throw new Error('无效的文件路径。');
    const absolute = path.resolve(file);
    if (!isMarkdown(absolute)) throw new Error('只能操作 Markdown 或文本文件。');
    // Validate the requested path before realpath erases junction/symlink identity.
    await assertNoLinks(absolute, allowMissing);
    let canonical;
    try {
      canonical = await fs.realpath(absolute);
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT') throw error;
      canonical = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute));
    }
    if (!this.grants.has(canonical) && !isWithin(this.root, canonical)) throw new Error('请通过“打开文件”授权访问此文档。');
    return canonical;
  }

  async readFile(file, encoding) {
    const canonical = await this.authorize(file);
    const stat = await fs.stat(canonical);
    if (!stat.isFile()) throw new Error('所选路径不是文档。');
    if (stat.size > MAX_BYTES) throw new Error('支持 50 MiB 以内的文本文件。');
    const bytes = await fs.readFile(canonical);
    if (bytes.length > MAX_BYTES) throw new Error('支持 50 MiB 以内的文本文件。');
    const decoded = decodeText(bytes, encoding);
    const { text } = decoded;
    const baseline = {
      revision: digest(bytes),
      bom: decoded.bom,
      encoding: decoded.encoding,
      eol: /\r\n/.test(text) ? '\r\n' : /\r/.test(text) ? '\r' : '\n',
    };
    this.baselines.set(canonical, baseline);
    return { path: canonical, name: path.basename(canonical), markdown: text.replace(/\r\n?/g, '\n'), revision: baseline.revision, encoding: decoded.encoding, bom: decoded.bom, encodingGuessed: decoded.encodingGuessed };
  }

  async workspace() {
    let count = 0;
    let truncated = false;
    const walk = async (directory, depth) => {
      if (depth > 12 || count >= 3000) { truncated = true; return []; }
      const entries = await fs.readdir(directory, { withFileTypes: true });
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
      const nodes = [];
      for (const entry of entries) {
        if ((!this.showHiddenFiles && entry.name.startsWith('.')) || entry.name === 'node_modules' || entry.name.includes('.inkstone-') || entry.isSymbolicLink()) continue;
        if (count >= 3000) { truncated = true; break; }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          count++;
          try {
            const children = await walk(file, depth + 1);
            nodes.push({ name: entry.name, path: file, relativePath: path.relative(this.root, file), kind: 'directory', children });
          } catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
            truncated = true;
          }
        } else if (entry.isFile() && isMarkdown(entry.name)) {
          count++;
          nodes.push({ name: entry.name, path: file, relativePath: path.relative(this.root, file), kind: 'file' });
        }
      }
      return nodes;
    };
    return { root: this.root, tree: await walk(this.root, 0), truncated };
  }

  async createFile({ name, markdown }) {
    name = validateName(name);
    this.validateText(markdown);
    const bytes = encodeText(markdown, 'utf8', false);
    if (bytes.length > MAX_BYTES) throw new Error('支持 50 MiB 以内的文本文件。');
    const file = await this.authorize(path.join(this.root, name), { allowMissing: true });
    let handle;
    try {
      handle = await fs.open(file, 'wx');
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('同名文件已存在，请换一个名称。');
      throw error;
    } finally {
      if (handle) await handle.close();
    }
    return { document: await this.readFile(file), workspace: await this.workspace() };
  }

  validateText(markdown) {
    if (typeof markdown !== 'string' || markdown.length > MAX_BYTES || /[\x00-\x08\x0e-\x1f]/.test(markdown)) throw new Error('文档必须是 50 MiB 以内的文本。');
  }

  // Serialize writes so concurrent save requests cannot race their revision checks.
  saveFile(input, selection = null) {
    const write = this.writeQueue.then(() => this.performSave(input, selection));
    this.writeQueue = write.catch(() => {});
    return write;
  }

  async performSave({ path: file, markdown, expectedRevision, encoding }, selection) {
    this.validateText(markdown);
    const sourceBaseline = this.baselines.get(file);
    if (selection) {
      // Only the main process can supply a native-dialog selection.
      await assertNoLinks(selection, true);
      file = path.join(await fs.realpath(path.dirname(selection)), path.basename(selection));
      if (!isMarkdown(file)) throw new Error('请保存为 Markdown 或文本文件。');
      try {
        const existing = await fs.lstat(file);
        if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('不能覆盖符号链接或非文本路径。');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      this.grants.add(file);
    }
    file = await this.authorize(file, { allowMissing: !!selection });
    let baseline = this.baselines.get(file);
    let mode;
    let diskRevision;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('不能覆盖该文件。');
      mode = stat.mode;
      const disk = await fs.readFile(file);
      diskRevision = digest(disk);
      if (!selection && diskRevision !== (expectedRevision || baseline?.revision)) {
        throw new Error('文件已被外部修改。草稿仍在，请另存为新文件，或重新打开后合并修改。');
      }
    } catch (error) {
      if (error.code !== 'ENOENT' || !selection) throw error;
    }
    const normalized = markdown.replace(/\r\n/g, '\n');
    baseline = selection ? sourceBaseline : baseline;
    const outputEncoding = encoding || baseline?.encoding || 'utf8';
    const eol = this.lineEnding === 'crlf' ? '\r\n' : this.lineEnding === 'lf' ? '\n' : baseline?.eol || '\n';
    const outputBom = encoding && encoding !== baseline?.encoding ? outputEncoding.startsWith('utf16') : baseline?.bom;
    const bytes = encodeText(eol === '\n' ? normalized : normalized.replace(/\n/g, eol), outputEncoding, outputBom);
    if (bytes.length > MAX_BYTES) throw new Error('编码后的文件超过 50 MiB，未覆盖原文件。');
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.inkstone-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temp, 'wx', mode);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      // Recheck after writing the temporary file; do not replace an externally changed file.
      if (diskRevision && digest(await fs.readFile(file)) !== diskRevision) throw new Error('保存期间文件被外部修改，请另存为以保留两个版本。');
      if (diskRevision) await fs.rename(temp, file);
      else await fs.link(temp, file); // Exclusive atomic publish: do not replace a new external file.
    } finally {
      if (handle) await handle.close();
      await fs.unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
    return this.readFile(file, outputEncoding);
  }
}

module.exports = { FileService, validateName, isMarkdown, isWithin, MAX_BYTES, assertNoLinks };
