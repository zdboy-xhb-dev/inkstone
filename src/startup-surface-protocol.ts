import type { DocumentViewState, InkstoneAPI, StartupState } from './types';

// Renderer capability boundary. Preview builds and older hosts implement only
// the three-argument reveal. Use keyed submissions only with a startup flow.
export type StartupFlow = { generation: number; requestId: string | null; surface: 'native' | 'web'; previewPending: boolean; layout: number };
export type StartupSnapshot = StartupState & { startupFlow?: StartupFlow };
export type Candidate = {
  key: { generation: number; viewport: number; layout: number; paint: number };
  requestId: string | null; stage: 'loading' | 'body' | 'empty' | 'recovery'; surface: StartupFlow['surface'];
  rect: { x: number; y: number; width: number; height: number }; viewStart: number; anchor: number;
};
export type Receipt = { key: Candidate['key']; stage: Candidate['stage']; status: 'presented' | 'superseded' | 'cancelled' | 'timeout' | 'failed' };
export type PresentationHost = {
  windowReady?(name?: string, painted?: boolean, loading?: boolean, candidate?: Candidate): void | Promise<void | Receipt>;
  startupCandidate?(candidate: Candidate): Promise<Receipt>;
};
export type RendererHost = Omit<InkstoneAPI, keyof PresentationHost | 'finishClose'> & PresentationHost & {
  finishClose(input?: { generation: number; sequence: number; path: string | null; revision: string; view: DocumentViewState | null; discarded: boolean }): void | Promise<void>;
};
