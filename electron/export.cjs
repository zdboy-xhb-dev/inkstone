'use strict';
// Sanitizer options verified against the installed sanitize-html README.
const sanitizeHtml = require('sanitize-html');
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function exportDocument(title, html, options = {}) {
  if (typeof title !== 'string' || title.length > 300 || typeof html !== 'string' || Buffer.byteLength(html) > 40 * 1024 * 1024) throw new Error('导出内容无效或超过 40 MB。');
  const content = sanitizeHtml(html, {
    allowedTags: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'strong', 'b', 'em', 'i', 's', 'del', 'u', 'mark', 'sup', 'sub', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'hr', 'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'colgroup', 'col', 'span', 'div', 'label', 'input'],
    allowedAttributes: { a: ['href', 'title'], img: ['src', 'alt', 'title'], ol: ['start'], li: ['data-type', 'data-checked'], ul: ['data-type'], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'], code: ['class'], span: ['class'], input: ['type', 'checked', 'disabled'] },
    allowedSchemes: ['https', 'http', 'mailto'],
    allowedSchemesByTag: { img: ['data'] },
    allowProtocolRelative: false,
    transformTags: {
      input: (_tag, attrs) => ({ tagName: 'input', attribs: { type: 'checkbox', disabled: '', ...(Object.hasOwn(attrs, 'checked') ? { checked: '' } : {}) } }),
      img: (_tag, attrs) => ({ tagName: 'img', attribs: /^data:image\/(png|jpeg|gif|webp|avif);base64,[a-z0-9+/=\r\n]+$/i.test(attrs.src || '') ? { src: attrs.src, alt: attrs.alt || '' } : { alt: attrs.alt || '（本地图片请通过插入图片嵌入后再导出）' } }),
    },
  });
  const size = ['A4', 'A5', 'Letter'].includes(options.exportPageSize) ? options.exportPageSize : 'A4';
  const margin = Number.isFinite(options.exportMargin) ? Math.max(0, Math.min(50, options.exportMargin)) : 18;
  const fontSize = Number.isFinite(options.exportFontSize) ? Math.max(8, Math.min(24, options.exportFontSize)) : 11;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escape(title)}</title><style>
    *{box-sizing:border-box}body{margin:0;background:#fff;color:#262a27;font-family:Georgia,'Noto Serif SC','SimSun',serif;font-size:16px;line-height:1.85}article{max-width:780px;margin:48px auto;padding:0 28px}h1,h2,h3,h4,h5,h6{line-height:1.4;break-after:avoid}h1{font-size:34px;margin:0 0 28px}h2{font-size:25px;margin:36px 0 16px}h3{font-size:20px}a{color:#ad543b}blockquote{margin:20px 0;border-left:3px solid #ad543b;padding:0 20px;color:#666d66}pre{background:#f0f2ed;padding:18px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}code{font-family:'Cascadia Code',Consolas,monospace}p code{background:#f0f2ed;padding:2px 4px}table{border-collapse:collapse;width:100%;margin:24px 0}td,th{border:1px solid #d9ded8;padding:8px 12px}th{background:#f1f3ed;text-align:left}img{max-width:100%;height:auto}hr{border:0;border-top:1px solid #d9ded8;margin:30px 0}ul[data-type=taskList]{padding-left:0;list-style:none}li[data-type=taskItem]{display:flex;gap:9px;align-items:flex-start}li[data-type=taskItem]>div{flex:1}li[data-type=taskItem] p{margin:0}.hljs-string{color:#4d7452}.hljs-keyword{color:#946044}.hljs-number{color:#9d6149}@page{size:A4;margin:18mm}@media print{article{margin:0;padding:0;max-width:none}body{font-size:11pt}pre,blockquote,tr,img{break-inside:avoid}h1{font-size:24pt}h2{font-size:18pt}}
    @page{size:${size}${options.exportLandscape ? ' landscape' : ''};margin:${margin}mm} @media print{body{font-size:${fontSize}pt}h1{font-size:${Math.round(fontSize * 2.2)}pt}h2{font-size:${Math.round(fontSize * 1.6)}pt}} .export-document-title{font:600 13px 'Segoe UI',sans-serif;color:#656963;border-bottom:1px solid #ddd;padding-bottom:14px;margin-bottom:24px}
  </style></head><body><article>${options.exportIncludeTitle ? `<header class="export-document-title">${escape(title)}</header>` : ''}${content}</article></body></html>`;
}
module.exports = { exportDocument };
