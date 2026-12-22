// The WHATWG event-stream parser, written for the client rather than around
// EventSource.
//
// The browser's EventSource cannot attach an `x-operon-session` header, so the
// Playground reads the stream with fetch and parses it itself. The parser
// follows the HTML standard's field rules: comments are ignored, a single
// leading space after the colon is stripped, multi-line `data` is joined with
// newlines, an event is dispatched only on the blank line that terminates it,
// and the last event id is retained for events that carry none.

import type { SseDecodeResult, SseFrame } from './types.js';

export const SSE_CONTENT_TYPE = 'text/event-stream';

export class SseDecoder {
  readonly #decoder = new TextDecoder('utf-8');

  #buffer = '';

  #data = '';

  #event = '';

  #id = '';

  #retry: number | null = null;

  #started = false;

  get lastEventId(): string {
    return this.#id;
  }

  get retry(): number | null {
    return this.#retry;
  }

  /** Feed one chunk (string or UTF-8 bytes) and return the frames it completed. */
  push(chunk: string | Uint8Array): SseFrame[] {
    let text: string;
    if (typeof chunk === 'string') text = chunk;
    else if (chunk instanceof Uint8Array) text = this.#decoder.decode(chunk, { stream: true });
    else throw new TypeError('an SSE chunk is a string or a Uint8Array');
    return this.#consume(text, false);
  }

  /** Flush the decoder at end of stream; an unterminated event is discarded. */
  end(): SseFrame[] {
    return this.#consume(this.#decoder.decode(), true);
  }

  #consume(input: string, final: boolean): SseFrame[] {
    let text = input;
    if (!this.#started) {
      this.#started = true;
      if (text.startsWith('\uFEFF')) text = text.slice(1);
    }
    this.#buffer += text;
    const frames: SseFrame[] = [];
    let rest = this.#buffer;
    for (;;) {
      const cr = rest.indexOf('\r');
      const lf = rest.indexOf('\n');
      if (cr === -1 && lf === -1) break;
      let at: number;
      let width: number;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (cr === rest.length - 1 && !final) break; // a CR may be the first half of CRLF
        at = cr;
        width = rest[cr + 1] === '\n' ? 2 : 1;
      } else {
        at = lf;
        width = 1;
      }
      const line = rest.slice(0, at);
      rest = rest.slice(at + width);
      this.#line(line, frames);
    }
    if (final && rest.length > 0) {
      // A trailing partial line at EOF is complete, but the event still needs
      // its terminating blank line to be dispatched.
      this.#line(rest, frames);
      rest = '';
    }
    this.#buffer = rest;
    return frames;
  }

  #line(line: string, frames: SseFrame[]): void {
    if (line === '') {
      this.#dispatch(frames);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') this.#data += `${value}\n`;
    else if (name === 'event') this.#event = value;
    else if (name === 'id') {
      if (!value.includes('\0')) this.#id = value;
    } else if (name === 'retry') {
      if (/^\d+$/.test(value)) this.#retry = Number(value);
    }
  }

  #dispatch(frames: SseFrame[]): void {
    const event = this.#event === '' ? 'message' : this.#event;
    if (this.#data === '') {
      this.#event = '';
      return;
    }
    frames.push({ id: this.#id, event, data: this.#data.slice(0, -1) });
    this.#data = '';
    this.#event = '';
  }
}

/** Parse a whole stream, handing every frame to `onFrame`. */
export async function decodeSseStream(
  stream: AsyncIterable<string | Uint8Array>,
  onFrame?: (frame: SseFrame) => void,
): Promise<SseDecodeResult> {
  const decoder = new SseDecoder();
  let count = 0;
  const emit = (frames: readonly SseFrame[]): void => {
    for (const frame of frames) {
      count += 1;
      if (onFrame) onFrame(frame);
    }
  };
  for await (const chunk of stream) emit(decoder.push(chunk));
  emit(decoder.end());
  return { count, lastEventId: decoder.lastEventId, retry: decoder.retry };
}
