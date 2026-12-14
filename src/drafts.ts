import { invoke, isTauri } from '@tauri-apps/api/core';

export type Draft = { markdown: string; baseRevision?: string | null; baseMarkdown?: string };
export type DraftRecovery = {
  kind: 'matching' | 'changed' | 'unknown';
  baseRevision: string | null;
  baseMarkdown?: string;
};

export const draftKey = (path: string | null) => `inkstone:draft:v1:${path || '__untitled'}`;
export const hasNativeDraftStorage = isTauri;

// Keep arrival order for each record even when the host runs IPC on a worker pool.
const pending = new Map<string, Promise<unknown>>();
function sequence<T>(path: string | null, operation: () => T | Promise<T>): Promise<T> {
  const key = draftKey(path);
  const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
  pending.set(key, next);
  const finish = () => { if (pending.get(key) === next) pending.delete(key); };
  void next.then(finish, finish);
  return next;
}

// One owner per document generation. Reading a previous session's draft
// does not give the editor permission to replace it. Only an explicit
// recovery decision or a write by this owner provides a mutation receipt.
export class DraftSlot {
  private id: string | null = null;
  private observed: string | null = null;
  private retained = false;
  readonly path: string | null;
  constructor(path: string | null) { this.path = path; }

  private get key() { return draftKey(this.path); }
  private get backup() { return `inkstone:retained:v1:${this.path || '__untitled'}`; }
  private get target() { return this.retained ? this.backup : this.key; }

  load(): Promise<Draft | null> {
    return sequence(this.path, async () => {
      if (isTauri()) {
        const draft = await invoke<(Draft & { draftId: string }) | null>('load_draft', { path: this.path });
        this.observed = draft?.draftId ?? null;
        return draft;
      }
      this.retained = localStorage.getItem(this.key) === null && localStorage.getItem(this.backup) !== null;
      const raw = localStorage.getItem(this.target);
      if (raw === null) return null;
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || !('markdown' in value) || typeof value.markdown !== 'string') throw new Error('Invalid recovery draft');
      this.observed = raw;
      return {
        markdown: value.markdown,
        baseRevision: 'baseRevision' in value && typeof value.baseRevision === 'string' ? value.baseRevision : null,
        baseMarkdown: 'baseMarkdown' in value && typeof value.baseMarkdown === 'string' ? value.baseMarkdown : undefined,
      };
    });
  }

  claim() {
    this.id = this.observed;
    this.observed = null;
  }

  private async release(id: string, retain: boolean) {
    if (isTauri()) {
      await invoke<void>('remove_draft', { path: this.path, draftId: id, retain });
    } else {
      if (localStorage.getItem(this.target) !== id) throw new Error('Recovery draft changed');
      if (retain && !this.retained) {
        const previous = localStorage.getItem(this.backup);
        if (previous !== null && previous !== id) throw new Error('Unresolved recovery draft');
        localStorage.setItem(this.backup, id);
      }
      if (!retain || !this.retained) localStorage.removeItem(this.target);
    }
    this.retained = false;
  }

  private async keepPrevious() {
    if (this.observed === null) return;
    await this.release(this.observed, true);
    this.observed = null;
  }

  preserve(): Promise<void> {
    return sequence(this.path, () => this.keepPrevious());
  }

  save(draft: Draft): Promise<void> {
    return sequence(this.path, async () => {
      await this.keepPrevious();
      if (isTauri()) {
        this.id = await invoke<string | null>('save_draft', { path: this.path, draft, draftId: this.id });
      } else {
        if (localStorage.getItem(this.target) !== this.id) throw new Error('Recovery draft changed');
        const raw = JSON.stringify(draft);
        localStorage.setItem(this.target, raw);
        this.id = raw;
      }
    });
  }

  remove(): Promise<void> {
    return sequence(this.path, async () => {
      if (this.id === null) return;
      await this.release(this.id, false);
      this.id = null;
    });
  }
}

export function classifyDraft(draft: Draft, disk: { path: string | null; revision: string; markdown: string }): DraftRecovery {
  const baseRevision = draft.baseRevision || null;
  if (!disk.path || (baseRevision && baseRevision === disk.revision)) {
    return { kind: 'matching', baseRevision, baseMarkdown: draft.baseMarkdown ?? disk.markdown };
  }
  return { kind: baseRevision ? 'changed' : 'unknown', baseRevision, baseMarkdown: draft.baseMarkdown };
}
