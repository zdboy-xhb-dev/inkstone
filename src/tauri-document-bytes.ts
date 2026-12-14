import type { DocumentData } from './types';
import type { NativeResult } from './native-source';

export type DocumentBytes = ArrayBuffer | number[];

// commands::document_reply and NativeSnapshot::compact both prefix LF UTF-8
// with the little-endian length of the JSON metadata. The latter nests the
// document beside the authoritative selection and generation.
export function decodeDocument<T extends DocumentData | NativeResult | null>(reply: T | DocumentBytes, snapshot = false): T {
  if (!(reply instanceof ArrayBuffer) && !Array.isArray(reply)) return reply;
  // Message IPC may supply a byte array instead of fetch's ArrayBuffer.
  const bytes = reply instanceof ArrayBuffer ? new Uint8Array(reply) : Uint8Array.from(reply);
  const bodyStart = 4 + new DataView(bytes.buffer).getUint32(0, true);
  if (bodyStart === 4 || bodyStart > bytes.length) throw new RangeError('Invalid document response');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const header = JSON.parse(decoder.decode(bytes.subarray(4, bodyStart)));
  const document = snapshot ? header.document : header;
  if (document?.markdown !== '') throw new RangeError('Invalid document header');
  document.markdown = decoder.decode(bytes.subarray(bodyStart));
  return header;
}
