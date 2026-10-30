/**
 * Manages a caller's connection to a daemon, independently of the daemon
 * session's lifetime. Retained callers supply a connector owned elsewhere;
 * dispatch-only callers supply an already-connected client and release action.
 * Disconnect waits for outstanding operations but never closes a session.
 */
type ConnectionOptions<TConnection> =
  | {
      connect: () => Promise<TConnection>;
      release?: (connection: TConnection) => void;
    }
  | {
      connection: TConnection;
      release: (connection: TConnection) => void;
    };

export class DelegationSession<TConnection> {
  private connection: Promise<TConnection> | undefined;

  private readonly inFlight = new Set<Promise<unknown>>();

  private disconnecting: Promise<void> | undefined;

  private readonly connectOperation: () => Promise<TConnection>;

  private readonly release: ((connection: TConnection) => void) | undefined;

  private readonly reconnectable: boolean;

  private released = false;

  constructor(options: ConnectionOptions<TConnection>) {
    if ('connection' in options) {
      this.connection = Promise.resolve(options.connection);
      this.connectOperation = () => Promise.resolve(options.connection);
      this.reconnectable = false;
    } else {
      this.connectOperation = options.connect;
      this.reconnectable = true;
    }
    this.release = options.release;
  }

  async connect(): Promise<TConnection> {
    if (this.disconnecting) await this.disconnecting;
    if (this.released) {
      throw new Error('Delegation connection has been released');
    }
    let pending = this.connection;
    if (!pending) {
      pending = this.connectOperation();
      this.connection = pending;
    }
    try {
      return await pending;
    } catch (error) {
      // Concurrent observers of an old failed attempt must not erase a newer
      // connection started after the first observer cleared the old one.
      if (this.connection === pending) this.connection = undefined;
      throw error;
    }
  }

  async run<TResult>(
    operation: (connection: TConnection) => Promise<TResult>
  ): Promise<TResult> {
    const pending = this.connect().then(operation);
    this.inFlight.add(pending);
    try {
      return await pending;
    } finally {
      this.inFlight.delete(pending);
    }
  }

  /** Releases this caller's transport, not the daemon session. */
  async disconnect(): Promise<void> {
    if (!this.release) return;
    if (this.disconnecting) return await this.disconnecting;
    const connection = this.connection;
    if (!connection) return;
    this.disconnecting = (async () => {
      try {
        await Promise.allSettled(this.inFlight);
        // Failed dials have no transport to release; keep their error with
        // the operation rather than masking it during finally cleanup.
        await connection.then(
          (connected) => {
            if (!this.reconnectable) this.released = true;
            this.release?.(connected);
          },
          () => {}
        );
      } finally {
        if (this.connection === connection) this.connection = undefined;
      }
    })().finally(() => {
      this.disconnecting = undefined;
    });
    await this.disconnecting;
  }
}
