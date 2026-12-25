'use strict';

// Use the primary browser locale, including regional, script and Chinese language tags.
const siteEnglish = !/^(zh|cmn|yue|wuu|nan|hak|gan|hsn|cdo|cjy|cpx|czh|czo|lzh|mnp|csp|cnp|zho|chi)([-_]|$)/i.test(navigator.language || navigator.languages?.[0] || '');
if (siteEnglish) {
  document.documentElement.lang = 'en';
  // Translate only direct text nodes. Keep inline links, icons and code intact.
  for (const element of document.querySelectorAll('[data-en]')) {
    const parts = element.dataset.en.split('|');
    for (const child of element.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE || !child.data.trim()) continue;
      child.data = child.data === '。' ? '. ' : parts.shift();
    }
  }
  const description = 'A lightweight Markdown reader and editor for Windows. Read and write offline.';
  for (const meta of document.querySelectorAll('meta[name="description"],meta[property="og:description"]')) meta.content = description;
  document.querySelector('meta[property="og:title"]').content = document.title;
  document.querySelector('#runtime-answer a').href = 'https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section';
  document.querySelector('#screen').alt = 'The Inkstone editor with an outline, quotation and table';
  document.querySelector('#book').title = 'Turn the page';
  document.querySelector('#motion').title = 'Pause animation';
  for (const [selector, label] of Object.entries({
    nav: 'Main navigation', '#motion': 'Pause animation', '#book': 'Turn the page',
    '[role=tablist]': 'Inkstone previews', '#full': 'Open full image in a new tab',
  })) document.querySelector(selector).setAttribute('aria-label', label);
}
