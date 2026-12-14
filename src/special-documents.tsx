import { useEffect, useState } from 'react';
import { getFormatStylesheet, renderXMindPreview, type XMindResult } from './formats';
import { normalizeLocale, translate } from './i18n-core';
import { useI18n } from './i18n';

export { MermaidDocumentPreview, MermaidWorkspace, type MermaidWorkspaceHandle } from './MermaidWorkspace';

export function XMindDocumentPreview({ result, onImport, loading }: { result: XMindResult | null; onImport(): void; loading: boolean }) {
  const { t, locale } = useI18n();
  const [sheet, setSheet] = useState(0);
  const [css, setCss] = useState('');
  useEffect(() => {
    let active = true;
    void getFormatStylesheet().then(css => { if (active) setCss(css); });
    return () => { active = false; };
  }, []);
  if (!result || !result.ok) return <p role="alert">{result ? (locale === 'en' ? t(`app.xmind.${result.code}`) : result.message) : t('documents.xmind.loading')}</p>;
  return <>
    <div className="xmind-document-actions">
      <label>{t('documents.xmind.canvas')} <select value={sheet} onChange={event => setSheet(Number(event.currentTarget.value))}>{result.document.sheets.map((entry, index) => <option key={index} value={index}>{entry.title}</option>)}</select></label>{' '}
      <button className="secondary-button" type="button" onClick={onImport} disabled={loading}>{t('documents.xmind.import')}</button>
    </div>
    <style>{css}</style>
    <div className="tiptap xmind-document" dangerouslySetInnerHTML={{ __html: renderXMindPreview(result.document, sheet) }} />
  </>;
}

export function xmindDocumentHTML(result: XMindResult | null) {
  if (!result?.ok) {
    const locale = normalizeLocale(typeof document === 'undefined' ? null : document.documentElement.lang) ?? 'zh-CN';
    throw new Error(translate(locale, 'documents.xmind.exportMissing'));
  }
  return renderXMindPreview(result.document);
}
