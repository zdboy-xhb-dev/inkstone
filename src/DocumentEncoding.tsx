import { useEffect, useId, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import encodings from '../shared/text-encodings.json';
import { useI18n } from './i18n';
import type { DocumentData } from './types';

type Props = {
  document: Pick<DocumentData, 'encoding' | 'bom' | 'encodingGuessed'>;
  selected: string;
  onSelect(encoding: string): void;
  onReopen(): void;
  onSaveAs(): void;
  canReopen: boolean;
  disabled?: boolean;
  placement?: 'status' | 'toolbar';
};

export function DocumentEncoding({ document, selected, onSelect, onReopen, onSaveAs, canReopen, disabled, placement = 'status' }: Props) {
  const { t } = useI18n();
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const selectId = useId();
  const label = encodings.find(encoding => encoding.id === (document.encoding || 'utf8'))?.label;
  const current = `${label ?? document.encoding ?? 'UTF-8'}${document.bom ? ' BOM' : ''}`;

  function close() {
    if (details.current) details.current.open = false;
    trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    const control = details.current;
    if (!control) return;
    const owner = control.ownerDocument;
    const outside = (event: PointerEvent | FocusEvent) => {
      if (control.open && !event.composedPath().includes(control)) control.open = false;
    };
    owner.addEventListener('pointerdown', outside);
    owner.addEventListener('focusin', outside);
    return () => {
      owner.removeEventListener('pointerdown', outside);
      owner.removeEventListener('focusin', outside);
    };
  }, []);

  return <details ref={details} className={`encoding-controls encoding-disclosure encoding-${placement}`} onKeyDown={event => {
    if (event.key === 'Escape' && details.current?.open && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <summary ref={trigger} className="encoding-trigger" aria-label={t(document.encodingGuessed ? 'encoding.triggerGuessed' : 'encoding.trigger', { current })} title={t('encoding.title')}>
      {current}{document.encodingGuessed && <span className="encoding-guessed">{t('encoding.guessed')}</span>}<ChevronDown aria-hidden="true" />
    </summary>
    <div className="encoding-popover" role="group" aria-label={t('encoding.options')}>
      {document.encodingGuessed && <p>{t('encoding.guessedNote')}</p>}
      <label htmlFor={selectId}>{t('encoding.select')}</label>
      <select id={selectId} value={selected} onChange={event => onSelect(event.target.value)} disabled={disabled}>
        {encodings.map(encoding => <option value={encoding.id} key={encoding.id}>{encoding.label}</option>)}
      </select>
      <button type="button" disabled={disabled || !canReopen} onClick={() => { close(); onReopen(); }}>{t('encoding.reopen')}</button>
      <button type="button" disabled={disabled} onClick={() => { close(); onSaveAs(); }}>{t('encoding.saveAs')}</button>
    </div>
  </details>;
}
