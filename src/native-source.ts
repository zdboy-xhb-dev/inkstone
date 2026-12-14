import { physicalRect } from './startup-surface';
import type { DocumentData, DocumentViewState } from './types';
import type { Candidate, RendererHost } from './startup-surface-protocol';

type Selection = { anchor: number; head: number };
type Rect = ReturnType<typeof physicalRect>;
type NativeChange = { generation: number; revision: string; sequence: number; pageStart: number; from: number; to: number; text: string; selection: Selection };
type NativeView = { key: Candidate['key']; sequence: number; view: DocumentViewState; selection: Selection; focused: boolean };
export type NativeTarget = { requestId: string; path: string | null; revision: string };
export type NativeInput = {
  generation: number; sequence: number;
  action: 'snapshot' | 'replace' | 'navigate' | 'focus' | 'modal' | 'editable' | 'undo' | 'redo' | 'beginSwitch' | 'commitSwitch' | 'cancelSwitch';
  from?: number; to?: number; text?: string; selection?: Selection; view?: DocumentViewState; rect?: Rect; enabled?: boolean;
  revision?: string; target?: NativeTarget; switchId?: string; candidate?: Candidate; discarded?: boolean; dark?: boolean;
};
export type NativeResult = {
  generation: number; sequence: number; view: DocumentViewState; selection: Selection; dirty: boolean; composing: boolean; document?: DocumentData;
  switchId?: string; targetGeneration?: number; switchStatus?: 'pending' | 'committed' | 'cancelled';
};
export type NativeBridge = {
  nativeCommand(input: NativeInput): Promise<NativeResult>;
  onNativeChange(fn: (change: NativeChange) => void): () => void;
  onNativeView(fn: (event: NativeView) => void): () => void;
};
export type NativeState = Omit<NativeResult, 'document'> & { document: DocumentData; focused: boolean };
type Command = Omit<NativeInput, 'generation' | 'sequence'>;
const validIndex = (text: string, index: number) => Number.isSafeInteger(index) && index >= 0 && index <= text.length &&
  !(index && /[\ud800-\udbff]/.test(text[index - 1]) && /[\udc00-\udfff]/.test(text[index]));

// The mirror drives the outline, find and chrome. Persistence and replacements
// always round-trip to the UI thread, including when no changes were reported.
export class NativeSource {
  readonly bridge: NativeBridge;
  readonly generation: number;
  state?: NativeState;
  private key?: NativeView['key'];
  private disposed = false;
  private switching = false;
  private pending?: Promise<NativeState>;
  private initialLayout?: Promise<void>;
  private stop: Array<() => void> = [];
  private readonly update: (value: NativeState, changed: boolean) => void;
  private readonly fail: (error: unknown) => void;

  constructor(api: RendererHost, generation: number, update: (value: NativeState, changed: boolean) => void, fail: (error: unknown) => void) {
    // The native capability is optional in Web-only builds.
    this.bridge = api as RendererHost & NativeBridge;
    this.generation = generation;
    this.update = update;
    this.fail = fail;
  }
  dispose() {
    this.disposed = true;
    for (const stop of this.stop.splice(0)) stop();
  }
  private publish(next: NativeState) {
    if (this.disposed || next.generation !== this.generation || next.sequence < (this.state?.sequence ?? 0)) return;
    const changed = !this.state || this.state.sequence !== next.sequence || this.state.document.revision !== next.document.revision || this.state.dirty !== next.dirty;
    this.state = next;
    this.update(next, changed);
  }
  private resync() {
    if (!this.pending) {
      this.pending = this.snapshot().finally(() => { this.pending = undefined; });
      void this.pending.catch(this.fail);
    }
  }
  private async send(command: Command, sequence = this.state?.sequence ?? 0) {
    if (this.disposed) throw new Error('native_command: detached');
    const reply = await this.bridge.nativeCommand({ ...command, generation: this.generation, sequence });
    if (this.disposed || reply.generation !== this.generation || !Number.isSafeInteger(reply.sequence) || reply.sequence < sequence) throw new Error('native_command: stale');
    return reply;
  }
  async snapshot() {
    // A new event can win the race with serialization of a large snapshot.
    // Never regress or persist the older answer.
    for (;;) {
      const value = await this.send({ action: 'snapshot' });
      if (!value.document?.revision || !value.document.path) throw new Error('native_command: missing document');
      if (value.sequence < (this.state?.sequence ?? 0)) continue;
      const result = { ...value, document: value.document, focused: this.state?.focused ?? false };
      this.publish(result);
      if (result.composing) throw new Error('native_command: IME');
      return result;
    }
  }
  async connect() {
    this.stop.push(this.bridge.onNativeChange(change => {
      const old = this.state;
      if (this.disposed || change.generation !== this.generation || !old || change.sequence <= old.sequence) return;
      const text = old.document.markdown;
      if (change.sequence !== old.sequence + 1 || change.revision !== old.document.revision || change.pageStart > change.from ||
          change.from > change.to || !validIndex(text, change.from) || !validIndex(text, change.to)) return this.resync();
      const markdown = text.slice(0, change.from) + change.text + text.slice(change.to);
      this.publish({ ...old, sequence: change.sequence, selection: change.selection, dirty: true, document: { ...old.document, markdown } });
    }));
    this.stop.push(this.bridge.onNativeView(event => {
      const old = this.state;
      const { key, sequence, view, selection, focused } = event;
      if (this.disposed || key.generation !== this.generation || !old || sequence < old.sequence) return;
      if (sequence > old.sequence || (view.revision && view.revision !== old.document.revision)) return this.resync();
      if (this.key && (key.layout < this.key.layout || key.viewport < this.key.viewport || key.paint < this.key.paint)) return;
      this.key = key;
      this.publish({ ...old, view, selection, focused });
    }));
    return this.snapshot();
  }
  async command(command: Command) {
    if (this.switching || this.disposed) return;
    const value = await this.send(command);
    if (value.sequence > (this.state?.sequence ?? 0)) this.resync();
    return value;
  }
  dispatch(command: Command) { void this.command(command).catch(this.fail); }
  async replace(from: number, to: number, text: string, expected: string) {
    const current = await this.snapshot();
    if (current.document.markdown !== expected || !validIndex(expected, from) || !validIndex(expected, to) || from > to) throw new Error('native_command: stale replacement');
    const head = from + text.length;
    await this.command({ action: 'replace', from, to, text, revision: current.document.revision, selection: { anchor: head, head } });
  }
  navigate(anchor: number, head = anchor, focus = true) {
    const view = this.state?.view;
    if (!view) return;
    this.dispatch({ action: 'navigate', view: { ...view, anchor, pageInset: 0 }, selection: focus ? { anchor, head } : undefined, enabled: focus });
  }

  // Serialize modal updates so closing or resizing one dialog cannot reopen
  // an old hole in the crop. With no rectangle the host locks input only.
  private modalTail = Promise.resolve();
  modal(enabled: boolean, rect?: Rect) {
    const request = this.modalTail.then(async () => {
      const result = await this.command({ action: 'modal', enabled, rect });
      if (!result) throw new Error('native_command: modal unavailable');
    });
    this.modalTail = request.catch(() => {});
    return request;
  }

  async enableAfterLayout() {
    // Let the host apply the first cutout before it samples the toolbar.
    // Later resizes are independent of the initial edit transition.
    await this.initialLayout;
    return this.command({ action: 'editable', enabled: true });
  }
  // Geometry updates must not change the caret or request focus. The host
  // revalidates the HWND crop and layout before acknowledging the new rect.
  observe(body: HTMLElement) {
    let previous = '';
    let updates = Promise.resolve();
    let modal: HTMLElement | null = null;
    let modalKey = '';
    const measure = () => {
      if (!body.isConnected || this.disposed || this.switching) return;
      const rect = physicalRect(body);
      const key = JSON.stringify([rect, devicePixelRatio, document.documentElement.dataset.theme]);
      if (key !== previous && rect.width > 0 && rect.height > 0) {
        previous = key;
        const dark = document.documentElement.dataset.theme === 'dark';
        const update = updates.then(async () => {
          if (key === previous && body.isConnected) await this.command({ action: 'navigate', rect, dark });
        });
        this.initialLayout ??= update;
        updates = update.catch(error => {
          if (key === previous) previous = '';
          if (!this.disposed) this.fail(error);
        });
      }
      const dialogs = 'dialog[open], [role="dialog"], .startup-recovery .modal';
      const next = document.activeElement?.closest<HTMLElement>(dialogs) ??
        Array.from(document.querySelectorAll<HTMLElement>(dialogs)).filter(el => el.getClientRects().length).at(-1) ?? null;
      if (modal !== next) {
        if (modal) resize.unobserve(modal);
        if (next) resize.observe(next);
        modal = next;
      }
      const region = modal ? physicalRect(modal) : undefined;
      const nextKey = region ? JSON.stringify(region) : '';
      if (modalKey !== nextKey) {
        modalKey = nextKey;
        void this.modal(Boolean(region), region).catch(this.fail);
      }
    };
    const resize = new ResizeObserver(measure);
    const changes = new MutationObserver(measure);
    resize.observe(body);
    changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'class', 'data-theme'] });
    window.addEventListener('resize', measure);
    measure();
    return () => { resize.disconnect(); changes.disconnect(); window.removeEventListener('resize', measure); };
  }

  async beginSwitch(target: NativeTarget, expected: NativeState, discarded: boolean) {
    if (this.switching || expected.composing || expected.sequence !== this.state?.sequence || (expected.dirty && !discarded)) throw new Error('beginSwitch: stale');
    this.switching = true;
    const sequence = expected.sequence;
    const source = { revision: expected.document.revision, target, discarded };
    let start: NativeResult;
    try {
      start = await this.send({ action: 'beginSwitch', ...source }, sequence);
    } catch (error) { this.switching = false; throw error; }
    const { switchId, targetGeneration } = start;
    if (!switchId || start.sequence !== sequence || start.composing || targetGeneration === undefined || start.switchStatus !== 'pending') {
      if (switchId) await this.send({ action: 'cancelSwitch', ...source, switchId }, sequence);
      this.switching = false;
      throw new Error('beginSwitch: denied');
    }
    const matches = (r: NativeResult) => r.switchId === switchId && r.sequence === sequence && r.targetGeneration === targetGeneration;
    const status = () => this.send({ action: 'snapshot', switchId, ...source }, sequence);
    let committed = false;
    return {
      generation: targetGeneration,
      commit: async (candidate: Candidate) => {
        const result = await this.send({ action: 'commitSwitch', switchId, candidate, ...source }, sequence).catch(status);
        committed = matches(result) && result.switchStatus === 'committed';
        if (!committed) throw new Error('commitSwitch: presentation not confirmed');
      },
      cancel: async () => {
        if (committed) return false;
        const result = await this.send({ action: 'cancelSwitch', switchId, ...source }, sequence).catch(status);
        if (!matches(result)) throw new Error('cancelSwitch: stale');
        if (result.switchStatus === 'committed') { committed = true; return false; }
        if (result.switchStatus !== 'cancelled') throw new Error('cancelSwitch: unconfirmed');
        this.switching = false;
        return true;
      },
    };
  }
}
