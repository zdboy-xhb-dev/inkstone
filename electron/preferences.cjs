'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const defaults = require('../shared/preferences.json');

const enums = {
  theme: ['paper', 'github', 'newsprint', 'night', 'pixyll', 'whitey', 'system'],
  uiLanguage: ['system', 'zh-CN', 'en'],
  fontFamily: ['serif', 'sans', 'system'], codeFontFamily: ['Cascadia Code', 'Consolas', 'Courier New'],
  tabSize: [2, 4, 8], lineEnding: ['preserve', 'lf', 'crlf'], markdownBullet: ['-', '*', '+'],
  imageInsertAction: ['embed', 'copy'], exportPageSize: ['A4', 'A5', 'Letter'],
};
const ranges = { autoSaveDelay: [1000, 60000], fontSize: [12, 32], lineHeight: [1.2, 2.6], contentWidth: [480, 1200], codeFontSize: [10, 24], sourceFontSize: [10, 24], exportMargin: [0, 50], exportFontSize: [8, 24], wordsPerMinute: [100, 1500], arrowScrollStep: [16, 240] };
function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置内容无效。');
  const valid = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== typeof defaults[key]) throw new Error(`无效的设置：${key}`);
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('数值设置必须是有限数字。');
    if (enums[key] && !enums[key].includes(value)) throw new Error(`设置选项无效：${key}`);
    if (ranges[key] && (value < ranges[key][0] || value > ranges[key][1])) throw new Error(`设置数值超出范围：${key}`);
    if (key === 'imageFolder' && (value.length > 160 || !value.trim() || path.isAbsolute(value) || value.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) throw new Error('图片目录必须是文稿内的相对目录，例如 assets 或 assets/images。');
    valid[key] = value;
  }
  return valid;
}

class PreferencesStore {
  constructor(directory) {
    this.directory = directory;
    this.file = path.join(directory, 'preferences.json');
    this.values = { ...defaults };
    this.recent = [];
    this.lastDocumentPath = null;
    this.queue = Promise.resolve();
  }
  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return this.get();
      for (const [key, value] of Object.entries(saved.preferences || {})) {
        try { Object.assign(this.values, validatePatch({ [key]: value })); } catch { /* Recover valid settings without admitting unknown keys. */ }
      }
      this.recent = this.values.rememberRecent && Array.isArray(saved.recent) ? saved.recent.filter(item => typeof item === 'string' && path.isAbsolute(item)).slice(0, 20) : [];
      this.lastDocumentPath = this.values.restoreLastFile && typeof saved.lastDocumentPath === 'string' && path.isAbsolute(saved.lastDocumentPath) ? saved.lastDocumentPath : null;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    return this.get();
  }
  get() { return { ...this.values }; }
  mutate(operation) {
    const pending = this.queue.then(async () => {
      const before = { values: this.values, recent: this.recent, lastDocumentPath: this.lastDocumentPath };
      try {
        await operation();
        await fs.mkdir(this.directory, { recursive: true });
        const temp = path.join(this.directory, `.preferences-${randomUUID()}.tmp`);
        try {
          await fs.writeFile(temp, JSON.stringify({ version: 1, preferences: this.values, recent: this.recent, lastDocumentPath: this.lastDocumentPath }, null, 2), 'utf8');
          await fs.rename(temp, this.file);
        } finally { await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      } catch (error) { Object.assign(this, before); throw error; }
      return this.get();
    });
    this.queue = pending.catch(() => {});
    return pending;
  }
  update(patch) {
    const valid = validatePatch(patch);
    return this.mutate(() => {
      this.values = { ...this.values, ...valid };
      if (!this.values.rememberRecent) this.recent = [];
      if (!this.values.restoreLastFile) this.lastDocumentPath = null;
    });
  }
  reset() { return this.update({ ...defaults }); }
  remember(file) {
    return this.mutate(() => {
      if (this.values.rememberRecent) this.recent = [file, ...this.recent.filter(item => item !== file)].slice(0, 20);
      if (this.values.restoreLastFile) this.lastDocumentPath = file;
    });
  }
  clearRecent() { return this.mutate(() => { this.recent = []; }); }
}
module.exports = { PreferencesStore, validatePatch, defaults };
