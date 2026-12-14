import type { KeyboardEvent } from 'react';

export function keepTabInDialog(event: KeyboardEvent<HTMLDialogElement>): void {
  if (event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
  const dialog = event.currentTarget;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]'))
    .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length > 0 && getComputedStyle(control).visibility === 'visible');
  const active = dialog.ownerDocument.activeElement;
  const first = controls[0];
  const last = controls.at(-1);
  const boundary = event.shiftKey ? first : last;
  const next = event.shiftKey ? last : first;
  if (!next || (active !== boundary && active !== dialog && dialog.contains(active))) return;
  event.preventDefault();
  next.focus();
}
