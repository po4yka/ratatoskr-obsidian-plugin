import { edgeOrigin } from '../core/edge-address';
import type { HttpResponse, Transport } from './http';
import { TRANSPORT_LIMITS } from './node-transport';

const MIB = 1024 * 1024;

/** The part of Obsidian `requestUrl` that the transport uses. `src/main.ts` gives the real one. */
export type RequestUrl = (param: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
  throw: boolean;
}) => Promise<{ readonly status: number; readonly text: string; readonly arrayBuffer: ArrayBuffer; readonly headers: Record<string, string> }>;

/**
 * The transport of Obsidian mobile, which has no Node. `requestUrl` follows a redirect and does not
 * report where: see the README for this limit. Each request goes to its own origin, which the core
 * sets; it never reads the settings.
 */
export function requestUrlTransport(requestUrl: RequestUrl): Transport {
  return async (request): Promise<HttpResponse> => {
    const origin = edgeOrigin(request.origin);
    const body = typeof request.body === 'string' || request.body === undefined ? request.body : request.body.slice().buffer;
    const response = await inTime(requestUrl({ url: `${origin}${request.path}`, method: request.method, headers: { ...request.headers }, ...(body === undefined ? {} : { body }), throw: false }));
    if (request.answer === 'bytes' && response.status >= 200 && response.status < 300) {
      return { status: response.status, body: null, bytes: fileBytes(response) };
    }
    return { status: response.status, body: parseJson(response.text) };
  };
}

/**
 * The answer, or a failure after the 60 seconds of the desktop transport. `requestUrl` has no time
 * limit of its own to set, and no way to stop a request: a late answer is dropped.
 */
async function inTime<T>(answer: Promise<T>): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => reject(new Error('Edge did not answer in time')), TRANSPORT_LIMITS.deadlineMs);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * The bytes of a file answer, at most the 64 MiB of the desktop transport. `requestUrl` reads the
 * whole body, so the length header is checked before the body is read, and the body after.
 */
function fileBytes(response: Awaited<ReturnType<RequestUrl>>): Uint8Array {
  const max = TRANSPORT_LIMITS.maxContentBytes;
  const header = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-length')?.[1];
  if (Number(header ?? 0) > max || response.arrayBuffer.byteLength > max) {
    throw new Error(`the answer of Edge is larger than ${max / MIB} MiB`);
  }
  return new Uint8Array(response.arrayBuffer);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
