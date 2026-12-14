import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentSiblings, InkstoneAPI } from './types';

export const sidebarPathKey = (path: string) => path.replaceAll('\\', '/').toLowerCase();

export function documentDirectoryKey(path: string) {
  const key = sidebarPathKey(path);
  return key.slice(0, Math.max(0, key.lastIndexOf('/')));
}

type Snapshot = { contents?: DocumentSiblings; failed?: true };
type Request = { path: string | null; sequence: number; done: Promise<void> };

// Sequence numbers also order document context updates in the desktop host.
let sequence = Math.floor(performance.timeOrigin * 1000);

export function useDocumentSiblings(api: InkstoneAPI, path: string | null, showHidden: boolean, refreshOnFocus: boolean) {
  const directory = path === null ? null : documentDirectoryKey(path);
  const [snapshots, setSnapshots] = useState(() => new Map<string, Snapshot>());
  const request = useRef<Request | null>(null);
  const syncedPath = useRef<string | null>(null);
  const refresh = useCallback(() => {
    const list = api.listDocumentSiblings;
    if (!list) return Promise.resolve();
    if (request.current?.path === path) return request.current.done;
    const next = ++sequence;
    const done = Promise.resolve().then(() => list.call(api, path, next)).then(contents => {
      if (request.current?.sequence !== next) return;
      syncedPath.current = path;
      if (directory !== null) setSnapshots(previous => new Map(previous).set(directory, { contents }));
    }, () => {
      if (request.current?.sequence !== next || directory === null) return;
      setSnapshots(previous => previous.get(directory)?.contents ? previous : new Map(previous).set(directory, { failed: true }));
    }).finally(() => {
      if (request.current?.sequence === next) request.current = null;
    });
    request.current = { path, sequence: next, done };
    return done;
  }, [api, path, directory]);

  useEffect(() => {
    void refresh();
    return () => { request.current = null; syncedPath.current = null; };
  }, [refresh, showHidden]);

  // The cached rows are usable immediately; the host still validates an open
  // against the latest displayed document. Wait for that handoff when needed.
  const synchronize = () => syncedPath.current === path ? Promise.resolve() : refresh();

  useEffect(() => {
    if (!path || !refreshOnFocus) return;
    let timer: number | undefined;
    const onFocus = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void refresh(); }, 180);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [path, refresh, refreshOnFocus]);

  return { snapshot: directory === null ? null : snapshots.get(directory) ?? null, directory, refresh, synchronize };
}
