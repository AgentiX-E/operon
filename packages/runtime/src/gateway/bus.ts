// Fan-out to the clients of one session, with a bound that is not "unbounded".
//
// The gateway is the only component that talks to a browser, which makes it the
// only place a slow socket can turn into a memory leak. A subscriber that has
// told the bus it is not draining (`pause`) gets a bounded queue: past the
// bound, the oldest entries are dropped and replaced by one `STATE_SNAPSHOT`
// marker that carries the cumulative coalesced count.
//
// The bus deliberately has no journal, no durable runtime and no retry: it
// receives events that are already in the log, it never writes, and recovery
// from a dropped subscriber is a snapshot rather than a replay.

import { gatewayError as fail } from './errors.js';

export const BUS_ERRORS = Object.freeze({
  CLOSED: 'E_GATEWAY_BUS_CLOSED',
  SESSION: 'E_GATEWAY_SESSION_UNKNOWN',
  SUBSCRIBER: 'E_GATEWAY_SUBSCRIBER_UNKNOWN',
  CONFIG: 'E_GATEWAY_CONFIG_INVALID',
} as const);

export interface BusEvent {
  seq: number;
  type: string;
  viewId?: string;
  payload?: unknown;
  [key: string]: unknown;
}

interface SessionState {
  seq: number;
}

interface SubscriberState {
  id: string;
  sessionId: string;
  rendererId: string;
  mode: string;
  paused: boolean;
  queue: BusEvent[];
  dropped: number;
}

export interface SubscribeInput {
  sessionId?: string;
  rendererId?: string;
  mode?: string;
}

export interface PublishInput {
  sessionId?: string;
  event?: Record<string, unknown>;
}

let nextSubscriberId = 0;

export class LinkageBus {
  readonly capacity: number;

  #sessions = new Map<string, SessionState>();
  #subscribers = new Map<string, SubscriberState>();
  #closed = false;

  constructor(options: unknown = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw fail(BUS_ERRORS.CONFIG, 'bus options must be an object', {});
    }
    const raw = (options as { capacity?: unknown }).capacity;
    const capacity = raw === undefined ? 8 : raw;
    if (typeof capacity !== 'number' || !Number.isInteger(capacity) || capacity < 1) {
      throw fail(BUS_ERRORS.CONFIG, 'capacity must be a positive integer', { capacity });
    }
    this.capacity = capacity;
  }

  get closed(): boolean { return this.#closed; }
  get subscriberCount(): number { return this.#subscribers.size; }

  open(sessionId: unknown): { sessionId: string; seq: number } {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw fail(BUS_ERRORS.SESSION, 'a session needs an id', { sessionId });
    let session = this.#sessions.get(sessionId);
    if (!session) {
      session = { seq: 0 };
      this.#sessions.set(sessionId, session);
    }
    return { sessionId, seq: session.seq };
  }

  subscribe(input: SubscribeInput = {}): { id: string; sessionId: string; rendererId: string; mode: string } {
    const { sessionId, rendererId, mode = 'patch' } = input;
    if (this.#closed) throw fail(BUS_ERRORS.CLOSED, 'the bus is closed', {});
    if (!this.#sessions.has(sessionId as string)) throw fail(BUS_ERRORS.SESSION, `no session ${String(sessionId)} is open`, { sessionId });
    nextSubscriberId += 1;
    const id = `sub-${nextSubscriberId}`;
    const subscriber: SubscriberState = {
      id,
      sessionId: sessionId as string,
      rendererId: rendererId ?? `renderer-${nextSubscriberId}`,
      mode,
      paused: false,
      queue: [],
      dropped: 0,
    };
    this.#subscribers.set(id, subscriber);
    return { id: subscriber.id, sessionId: subscriber.sessionId, rendererId: subscriber.rendererId, mode: subscriber.mode };
  }

  pause(subscriberId: string): string {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    subscriber.paused = true;
    return subscriber.id;
  }

  resume(subscriberId: string): string {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    subscriber.paused = false;
    return subscriber.id;
  }

  unsubscribe(subscriberId: string): boolean {
    this.#subscribers.delete(subscriberId);
    return true;
  }

  publish(input: PublishInput = {}): { seq: number; delivered: number } {
    const { sessionId, event } = input;
    if (this.#closed) throw fail(BUS_ERRORS.CLOSED, 'the bus is closed', { sessionId });
    const session = this.#sessions.get(sessionId as string);
    if (!session) throw fail(BUS_ERRORS.SESSION, `no session ${String(sessionId)} is open`, { sessionId });

    session.seq += 1;
    const stamped = { seq: session.seq, ...event } as BusEvent;

    let delivered = 0;
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.sessionId !== sessionId) continue;
      this.#enqueue(subscriber, stamped);
      delivered += 1;
    }
    return { seq: session.seq, delivered };
  }

  #enqueue(subscriber: SubscriberState, event: BusEvent): void {
    subscriber.queue.push(event);
    if (!subscriber.paused || subscriber.queue.length <= this.capacity) return;

    // Past the bound: drop the oldest entries, keep the newest, and leave one
    // marker at the tail whose `coalesced` is cumulative since the last drain.
    const overflow = subscriber.queue.length - this.capacity;
    const removed = subscriber.queue.splice(0, overflow);
    subscriber.dropped += removed.filter((item) => item.type !== 'STATE_SNAPSHOT').length;
    subscriber.queue = subscriber.queue.filter((item) => item.type !== 'STATE_SNAPSHOT');
    subscriber.queue.push({ type: 'STATE_SNAPSHOT', seq: event.seq, coalesced: subscriber.dropped, reason: 'BACKPRESSURE' });
    while (subscriber.queue.length > this.capacity) subscriber.queue.shift();
  }

  drain(subscriberId: string): { events: BusEvent[]; dropped: number; coalesced: number } {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    const events = subscriber.queue;
    const coalesced = events
      .filter((event) => event.type === 'STATE_SNAPSHOT')
      .reduce((sum, event) => sum + (event.coalesced as number), 0);
    const dropped = subscriber.dropped;
    subscriber.queue = [];
    subscriber.dropped = 0;
    return { events, dropped, coalesced };
  }

  sessions(): string[] {
    return [...this.#sessions.keys()].sort();
  }

  close(): boolean {
    if (this.#closed) return true;
    this.#closed = true;
    this.#subscribers.clear();
    this.#sessions.clear();
    return true;
  }
}
