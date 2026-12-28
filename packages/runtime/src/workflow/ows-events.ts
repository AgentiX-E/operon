// Event transport for Open Workflow `listen` tasks and event-driven schedules.
//
// The runtime never owns a broker: it subscribes to an injected `OwsEventBus`
// and consumes events in arrival order. `createEventBus()` provides an
// in-process bus that hosts publish into and tests drive deterministically; a
// run without an injected bus gets a private empty one, so `emit` stays
// side-effect free until a host supplies a bus.

/** A CloudEvents 1.0 envelope produced by `emit` or published by a host. */
export interface OwsEvent {
  readonly id: string;
  readonly specversion: '1.0';
  readonly time: string;
  readonly source: string;
  readonly type: string;
  readonly data: unknown;
}

/** How a consumed event is projected into the task output or workflow input. */
export type OwsEventRead = 'data' | 'envelope' | 'raw';

export interface OwsEventSubscription {
  /**
   * Resolve with the next event, or `null` when the subscription is closed or
   * the optional abort signal fires. Subscriptions deliver events in order and
   * never drop or reorder events that were queued before `close()`.
   */
  next(signal?: AbortSignal): Promise<OwsEvent | null>;
  /** Stop receiving events and release any pending waiter. Idempotent. */
  close(): void;
}

export interface OwsEventBus {
  /** Open a new subscription starting at the next published event. */
  subscribe(): OwsEventSubscription;
  /** Publish an event to every open subscription; optional for hosts. */
  publish?(event: OwsEvent): void;
}

export interface OwsMemoryEventBus extends OwsEventBus {
  publish(event: OwsEvent): void;
  /** Number of subscriptions that have not been closed yet. */
  readonly subscriberCount: number;
}

interface Waiter {
  readonly resolve: (event: OwsEvent | null) => void;
  readonly cleanup: () => void;
}

class MemorySubscription implements OwsEventSubscription {
  private readonly queue: OwsEvent[] = [];
  private waiter: Waiter | null = null;
  private closed = false;
  private readonly owner: MemoryEventBus;

  constructor(owner: MemoryEventBus) {
    this.owner = owner;
  }

  push(event: OwsEvent): void {
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      waiter.cleanup();
      waiter.resolve(event);
      return;
    }
    this.queue.push(event);
  }

  wake(): void {
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      waiter.cleanup();
      waiter.resolve(null);
    }
  }

  next(signal?: AbortSignal): Promise<OwsEvent | null> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed || signal?.aborted === true) return Promise.resolve(null);
    return new Promise<OwsEvent | null>((resolve) => {
      const waiter: Waiter = {
        resolve,
        cleanup: () => { signal?.removeEventListener('abort', onAbort); },
      };
      const onAbort = (): void => {
        this.waiter = null;
        waiter.cleanup();
        resolve(null);
      };
      this.waiter = waiter;
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.owner.detach(this);
    this.wake();
    this.queue.length = 0;
  }
}

class MemoryEventBus implements OwsMemoryEventBus {
  private readonly subscriptions = new Set<MemorySubscription>();

  subscribe(): OwsEventSubscription {
    const subscription = new MemorySubscription(this);
    this.subscriptions.add(subscription);
    return subscription;
  }

  publish(event: OwsEvent): void {
    for (const subscription of [...this.subscriptions]) subscription.push(event);
  }

  get subscriberCount(): number {
    return this.subscriptions.size;
  }

  detach(subscription: MemorySubscription): void {
    this.subscriptions.delete(subscription);
  }
}

/** Create an in-process event bus supporting ordered fan-out delivery. */
export function createEventBus(): OwsMemoryEventBus {
  return new MemoryEventBus();
}

/** Project an event according to the `read` mode of a listen task or schedule. */
export function readEventValue(event: OwsEvent, read: OwsEventRead): unknown {
  if (read === 'data') return event.data;
  if (read === 'envelope') return { ...event };
  return typeof event.data === 'string' ? event.data : JSON.stringify(event.data ?? null);
}
