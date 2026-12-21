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

export const BUS_ERRORS = {
  CLOSED: 'E_GATEWAY_BUS_CLOSED',
  SESSION: 'E_GATEWAY_SESSION_UNKNOWN',
  SUBSCRIBER: 'E_GATEWAY_SUBSCRIBER_UNKNOWN',
  CONFIG: 'E_GATEWAY_CONFIG_INVALID',
};

const fail = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

let nextSubscriberId = 0;

export class LinkageBus {
  #sessions = new Map();
  #subscribers = new Map();
  #closed = false;

  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw fail(BUS_ERRORS.CONFIG, 'bus options must be an object', {});
    }
    const { capacity = 8 } = options;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw fail(BUS_ERRORS.CONFIG, 'capacity must be a positive integer', { capacity });
    }
    this.capacity = capacity;
  }

  get closed() { return this.#closed; }
  get subscriberCount() { return this.#subscribers.size; }

  open(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw fail(BUS_ERRORS.SESSION, 'a session needs an id', { sessionId });
    if (!this.#sessions.has(sessionId)) this.#sessions.set(sessionId, { seq: 0 });
    return { sessionId, seq: this.#sessions.get(sessionId).seq };
  }

  subscribe({ sessionId, rendererId, mode = 'patch' } = {}) {
    if (this.#closed) throw fail(BUS_ERRORS.CLOSED, 'the bus is closed', {});
    if (!this.#sessions.has(sessionId)) throw fail(BUS_ERRORS.SESSION, `no session ${sessionId} is open`, { sessionId });
    nextSubscriberId += 1;
    const subscriber = {
      id: `sub-${nextSubscriberId}`,
      sessionId,
      rendererId: rendererId ?? `renderer-${nextSubscriberId}`,
      mode,
      paused: false,
      queue: [],
      dropped: 0,
    };
    this.#subscribers.set(subscriber.id, subscriber);
    return { id: subscriber.id, sessionId: subscriber.sessionId, rendererId: subscriber.rendererId, mode: subscriber.mode };
  }

  pause(subscriberId) {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    subscriber.paused = true;
    return subscriber.id;
  }

  resume(subscriberId) {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    subscriber.paused = false;
    return subscriber.id;
  }

  unsubscribe(subscriberId) {
    this.#subscribers.delete(subscriberId);
    return true;
  }

  publish({ sessionId, event } = {}) {
    if (this.#closed) throw fail(BUS_ERRORS.CLOSED, 'the bus is closed', { sessionId });
    const session = this.#sessions.get(sessionId);
    if (!session) throw fail(BUS_ERRORS.SESSION, `no session ${sessionId} is open`, { sessionId });

    session.seq += 1;
    const stamped = { seq: session.seq, ...event };

    let delivered = 0;
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.sessionId !== sessionId) continue;
      this.#enqueue(subscriber, stamped);
      delivered += 1;
    }
    return { seq: session.seq, delivered };
  }

  #enqueue(subscriber, event) {
    subscriber.queue.push(event);
    if (!subscriber.paused || subscriber.queue.length <= this.capacity) return;

    // Past the bound: drop the oldest entries, keep the newest, and leave one
    // marker at the tail whose `coalesced` is cumulative since the last drain.
    const overflow = subscriber.queue.length - this.capacity;
    const removed = subscriber.queue.splice(0, overflow);
    subscriber.dropped += removed.filter((e) => e.type !== 'STATE_SNAPSHOT').length;
    subscriber.queue = subscriber.queue.filter((e) => e.type !== 'STATE_SNAPSHOT');
    subscriber.queue.push({ type: 'STATE_SNAPSHOT', seq: event.seq, coalesced: subscriber.dropped, reason: 'BACKPRESSURE' });
    while (subscriber.queue.length > this.capacity) subscriber.queue.shift();
  }

  drain(subscriberId) {
    const subscriber = this.#subscribers.get(subscriberId);
    if (!subscriber) throw fail(BUS_ERRORS.SUBSCRIBER, `no subscriber ${subscriberId}`, { subscriberId });
    const events = subscriber.queue;
    const coalesced = events
      .filter((e) => e.type === 'STATE_SNAPSHOT')
      .reduce((sum, e) => sum + e.coalesced, 0);
    const dropped = subscriber.dropped;
    subscriber.queue = [];
    subscriber.dropped = 0;
    return { events, dropped, coalesced };
  }

  sessions() {
    return [...this.#sessions.keys()].sort();
  }

  close() {
    if (this.#closed) return true;
    this.#closed = true;
    this.#subscribers.clear();
    this.#sessions.clear();
    return true;
  }
}
