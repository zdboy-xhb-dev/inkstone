import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import './document-transition.css';

export type DocumentTransitionRequest = symbol;

type TransitionState = { request: DocumentTransitionRequest; phase: 'pending' | 'waiting' | 'readable' };

export function useDocumentTransition() {
  const [state, setState] = useState<TransitionState | null>(null);
  const current = useRef<DocumentTransitionRequest | null>(null);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current = null;
    };
  }, []);

  const begin = useCallback((): DocumentTransitionRequest | null => {
    if (!mounted.current) return null;
    const request = Symbol();
    current.current = request;
    setState({ request, phase: 'pending' });
    return request;
  }, []);

  const waitForBody = useCallback((request: DocumentTransitionRequest) => {
    if (current.current !== request) return;
    setState(previous => previous?.request === request && previous.phase === 'pending' ? { request, phase: 'waiting' } : previous);
  }, []);

  // A real preview satisfies this request's wait for readable text. Keep
  // ownership and the edit lock through the full-document commit.
  const readable = useCallback((request: DocumentTransitionRequest) => {
    if (current.current === request) setState({ request, phase: 'readable' });
  }, []);

  const finish = useCallback((request: DocumentTransitionRequest) => {
    if (current.current !== request) return;
    current.current = null;
    setState(null);
  }, []);

  const isCurrent = useCallback((request: DocumentTransitionRequest) => current.current === request, []);
  const isPending = useCallback(() => current.current !== null, []);

  return { begin, waitForBody, readable, finish, isCurrent, isPending, pending: state !== null, visible: state?.phase === 'waiting' };
}

export function DocumentTransition({ visible, label }: { visible: boolean; label: string }) {
  // Keep the live region mounted so assistive technology can announce the text update.
  return <div className="document-transition" role="status" aria-atomic="true">
    {visible && <span className="document-transition__badge">
      <span className="document-transition__indicator" aria-hidden="true" />
      {label}
    </span>}
  </div>;
}
