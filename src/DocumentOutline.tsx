import type { ReactNode } from 'react';
import { useI18n } from './i18n';

type Props = {
  headings: readonly { level: number; text: string; offset: number }[];
  activeIndex: number;
  onSelect(index: number): void;
  empty: ReactNode;
  compact?: boolean;
};

export function DocumentOutline({ headings, activeIndex, onSelect, empty, compact }: Props) {
  const { t } = useI18n();
  return <nav className={`outline-list${compact ? ' sidebar-outline' : ''}`} aria-label={t('outline.navigation')} onKeyDown={event => {
    const button = event.target;
    if (!(button instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const list = event.currentTarget;
    const next = event.key === 'ArrowUp' ? button.previousElementSibling
      : event.key === 'ArrowDown' ? button.nextElementSibling
      : event.key === 'Home' ? list.firstElementChild
      : event.key === 'End' ? list.lastElementChild : null;
    if (next instanceof HTMLButtonElement) {
      event.preventDefault();
      next.focus();
    }
  }}>
    {headings.length ? headings.map((heading, index) => <button
      type="button"
      key={`${heading.offset}-${index}`}
      className={`outline-item level-${heading.level}${activeIndex === index ? ' active' : ''}`}
      style={{ paddingInlineStart: (heading.level - 1) * 12 }}
      aria-current={activeIndex === index ? 'location' : undefined}
      title={heading.text}
      onClick={() => onSelect(index)}
    ><span className="outline-marker" aria-hidden="true" />{heading.text}</button>) : <p className="empty-note">{empty}</p>}
  </nav>;
}
