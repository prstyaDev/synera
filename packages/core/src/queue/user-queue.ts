import crypto from 'node:crypto';

export interface QueuedTaskHandle<T> {
  id: string;
  position: number; // 0 = langsung jalan, >= 1 = antre di belakang tugas lain
  promise: Promise<T>;
}

export interface UserQueueSnapshot {
  jid: string;
  running: boolean;
  queued: number;
  total: number;
}

export interface QueueSnapshot {
  activeUsers: number;
  totalPending: number;
  users: UserQueueSnapshot[];
}

interface QueueState {
  tail: Promise<void>;
  inFlight: number;
  running: boolean;
}

/**
 * In-memory per-user FIFO queue built on chained Promises.
 * Guarantees tasks from the same JID never overlap on the same workspace,
 * while different users can execute concurrently and errors stay isolated.
 */
export class UserQueue {
  private readonly queues = new Map<string, QueueState>();

  enqueue<T>(jid: string, task: () => Promise<T>): QueuedTaskHandle<T> {
    const id = crypto.randomUUID();
    let state = this.queues.get(jid);
    if (!state) {
      state = {
        tail: Promise.resolve(),
        inFlight: 0,
        running: false,
      };
      this.queues.set(jid, state);
    }

    const position = state.inFlight;
    state.inFlight += 1;

    const currentState = state;
    const previous = currentState.tail;

    let releaseNext!: () => void;
    currentState.tail = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });

    const promise = previous.then(async () => {
      currentState.running = true;
      try {
        return await task();
      } finally {
        currentState.running = false;
        currentState.inFlight -= 1;
        if (currentState.inFlight === 0) {
          this.queues.delete(jid);
        }
        releaseNext();
      }
    });

    return { id, position, promise };
  }

  getUserDepth(jid: string): number {
    return this.queues.get(jid)?.inFlight ?? 0;
  }

  getSnapshot(jid?: string): QueueSnapshot {
    const users: UserQueueSnapshot[] = [];
    const entries = jid
      ? (() => {
          const st = this.queues.get(jid);
          return st ? ([[jid, st]] as const) : ([] as const);
        })()
      : Array.from(this.queues.entries());

    let totalPending = 0;
    for (const [userJid, state] of entries) {
      const queued = Math.max(0, state.inFlight - (state.running ? 1 : 0));
      users.push({
        jid: userJid,
        running: state.running,
        queued,
        total: state.inFlight,
      });
      totalPending += state.inFlight;
    }

    return {
      activeUsers: users.filter((u) => u.running).length,
      totalPending,
      users,
    };
  }
}
