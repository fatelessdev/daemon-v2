/**
 * Pending-only in-memory index for nested calls owned by one lifecycle run.
 *
 * Admission and result writes are serialized independently, and a failed write
 * is observed immediately. A failed admission write fails every later
 * admission, so durable call rows stay an issue-order prefix and the retry in
 * `persistPending` appends the rest in issue order; Script projection reads
 * issue order from call-row order. A failed result write does not poison later
 * result writes, and a call is evicted only after its result write succeeds.
 * Durable recovery remains responsible for reconstructing unresolved calls
 * after a process restart.
 */
export class PendingCallJournal<TPersistedCall> {
  /** `recorded` once the call's durable ToolUse write has succeeded. */
  private readonly pendingById = new Map<
    string,
    { persistedCall: TPersistedCall; recorded: boolean }
  >();

  private readonly admissionById = new Map<string, Promise<void>>();

  private admissionQueue: Promise<void> = Promise.resolve();

  private resultQueue: Promise<void> = Promise.resolve();

  private admissionError: unknown | null = null;

  private resultError: unknown | null = null;

  /** First admission-write failure, if one occurred. */
  get firstAdmissionError(): unknown | null {
    return this.admissionError;
  }

  /** First result-write failure, if one occurred. */
  get firstResultError(): unknown | null {
    return this.resultError;
  }

  /** Return the durable-admission promise for an accepted call. */
  admissionFor(callId: string): Promise<void> | undefined {
    return this.admissionById.get(callId);
  }

  /**
   * Register a call synchronously before its side effect can begin, then queue
   * its durable ToolUse write.
   */
  admit(params: {
    callId: string;
    persistedCall: TPersistedCall;
    persist: () => Promise<void>;
  }): void {
    const { callId, persistedCall } = params;
    const pending = { persistedCall, recorded: false };
    this.pendingById.set(callId, pending);

    const admission = this.admissionQueue
      .then(params.persist)
      .then(() => {
        pending.recorded = true;
      })
      .catch((error) => {
        this.admissionError ??= error;
        throw error;
      });
    this.admissionQueue = admission;
    this.admissionById.set(callId, admission);

    // A worker transport can queue more calls than the dispatch limiter can
    // begin immediately. Observe failures now while retaining the rejecting
    // promise for the eventual dispatcher.
    void admission.catch(() => {});
  }

  /** Serialize a durable result write and evict the call only on success. */
  async settle(callId: string, persist: () => Promise<void>): Promise<void> {
    const resultWrite = this.resultQueue
      .catch(() => {})
      .then(persist)
      .catch((error) => {
        this.resultError ??= error;
        throw error;
      });
    this.resultQueue = resultWrite;
    await resultWrite;
    this.pendingById.delete(callId);
    this.admissionById.delete(callId);
  }

  /** Wait until every admission accepted so far has attempted persistence. */
  async drainAdmissions(): Promise<void> {
    await this.admissionQueue.catch(() => {});
  }

  /** Wait until every result accepted so far has attempted persistence. */
  async drainResults(): Promise<void> {
    await this.resultQueue.catch(() => {});
  }

  /**
   * Retry the pending call records whose admission write failed, once the
   * admission queue drains. Transcript message IDs make this idempotent.
   */
  async persistPending(
    persist: (record: TPersistedCall) => Promise<void>
  ): Promise<void> {
    for (const pending of this.pendingById.values()) {
      if (pending.recorded) continue;
      await persist(pending.persistedCall);
      pending.recorded = true;
    }
  }
}
