export type TextHeading = { level: number; text: string; offset: number };
const number = '[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟0-9０-９]';
const chapter = new RegExp(`^第\\s*${number}(?:${number}|\\s){0,24}([部卷篇集幕章回节])`);
const bare = new RegExp(`^第\\s*${number}{1,20}(?:\\s+[^。！？；]+)?$`);
const list = new RegExp(`^(?:${number}{1,12}[、．.]|[（(]${number}{1,12}[）)])\\s*\\S`);

// One bounded line at a time: keep original UTF-16 offsets, never split a novel
// into an array of all lines. The worker owns the full scan for large text.
export function textOutline(text: string, limit = 10000): { headings: TextHeading[]; truncated: boolean } {
  const headings: TextHeading[] = [];
  let offset = 0, fence = '';
  while (offset < text.length) {
    const end = text.indexOf('\n', offset);
    const stop = end < 0 ? text.length : end;
    if (stop - offset <= 140) {
      const raw = text.slice(offset, stop), title = raw.trim();
      const marker = title.match(/^(`{3,}|~{3,})/);
      if (marker) { if (!fence) fence = marker[1][0]; else if (fence === marker[1][0]) fence = ''; }
      else if (!fence && title && title.length <= 120) {
        const md = title.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        const match = chapter.exec(title);
        let level = md ? md[1].length : 0;
        if (!level && !/[。！？；]$/.test(title)) {
          if (match) level = /[部卷篇集幕]/.test(match[1]) ? 1 : /[章回]/.test(match[1]) ? 2 : 3;
          else if (bare.test(title) || /^(?:序章|序言|前言|楔子|引子|尾声|终章|后记|结束语|番外)(?:[\s：:、（(].*)?$/.test(title)) level = 2;
          else if (list.test(title)) level = /^[（(]/.test(title) ? 4 : 3;
        }
        if (level) {
          if (headings.length >= limit) return { headings, truncated: true };
          headings.push({ level, text: md ? md[2] : title, offset: offset + raw.indexOf(title) });
        }
      }
    }
    if (end < 0) break;
    offset = end + 1;
  }
  return { headings, truncated: false };
}
