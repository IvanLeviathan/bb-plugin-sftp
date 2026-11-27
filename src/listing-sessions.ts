type Connection = { close(): void };
type Session<T> = { connection?: T; tail: Promise<unknown>; pending: number; timer?: ReturnType<typeof setTimeout> };

/** Serializes directory reads per connection (also required by FTP). Never used for mutations. */
export class ListingSessions<T extends Connection> {
  private sessions = new Map<string, Session<T>>();
  private disposed = false;
  private idleMs: number;
  constructor(idleMs = 60_000) { this.idleMs = idleMs; }

  async run<R>(key: string, connect: () => Promise<T>, read: (connection: T) => Promise<R>, signal?: AbortSignal): Promise<R> {
    if (this.disposed) throw new Error("Listing sessions disposed");
    let session = this.sessions.get(key);
    if (!session) {
      session = { tail: Promise.resolve(), pending: 0 };
      this.sessions.set(key, session);
    }
    const current = session;
    clearTimeout(current.timer);
    current.pending++;
    const execute = async () => {
      signal?.throwIfAborted();
      if (this.disposed) throw new Error("Listing sessions disposed");
      const reused = !!current.connection;
      const discard = () => { current.connection?.close(); current.connection = undefined; };
      const attempt = async () => {
        current.connection ??= await connect();
        if (this.disposed || signal?.aborted) { discard(); signal?.throwIfAborted(); throw new Error("Listing sessions disposed"); }
        let abort: (() => void) | undefined;
        try {
          const cancelled = new Promise<never>((_, reject) => {
            abort = () => { discard(); reject(signal?.reason ?? new Error("Directory read cancelled")); };
            signal?.addEventListener("abort", abort, { once: true });
          });
          return await Promise.race([read(current.connection), cancelled]);
        } finally { if (abort) signal?.removeEventListener("abort", abort); }
      };
      try { return await attempt(); }
      catch (error) {
        discard();
        if (!reused || signal?.aborted || this.disposed) throw error;
        // A server may have closed an idle socket. Only directory reads are retried.
        try { return await attempt(); }
        catch (retryError) { discard(); throw retryError; }
      }
    };
    const result = current.tail.then(execute, execute);
    current.tail = result.catch(() => {});
    try { return await result; }
    finally {
      if (--current.pending === 0) {
        if (this.disposed) { current.connection?.close(); this.sessions.delete(key); }
        else {
          current.timer = setTimeout(() => { current.connection?.close(); this.sessions.delete(key); }, this.idleMs);
          current.timer.unref?.();
        }
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const session of this.sessions.values()) { clearTimeout(session.timer); session.connection?.close(); session.connection = undefined; }
    this.sessions.clear();
  }
}
