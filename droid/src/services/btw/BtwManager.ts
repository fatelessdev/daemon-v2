import {
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_READ_ONLY,
} from '@factory/common/session';
import {
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { buildBtwPriorExchangesMetadata } from '@factory/utils/session';

import { getI18n } from '@/i18n';
import { BtwEntryStatus, BtwSideChatTag } from '@/services/btw/enums';
import type { BtwEntry, BtwSideChatState } from '@/services/btw/types';
import { isProcessExitNotification } from '@/services/daemon/processExitNotifications';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isSuccessfulTurnCompletionReason } from '@/utils/agentTurnCompletion';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { generateUUID } from '@/utils/uuid';

import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';

type Listener = () => void;

type ForkNotification = DaemonSessionNotificationParams['notification'];

/** The question the fork is answering. */
interface ActiveTurn {
  entryId: string;
  /** Sent as the question's message id; the fork names its turn after it. */
  messageId: string;
  /** true once we see a non-Idle state, a delta, or an assistant message */
  hasObservedWork: boolean;
}

/** The question whose turn ended last, until the next turn shows work. */
interface EndedTurn {
  entryId: string;
  /** true while the answer is the generic failure text, not the fork's error */
  placeholderAnswer: boolean;
}

const BTW_FORK_TITLE = '/btw side conversation (hidden)';

/**
 * How long a fork whose last question failed before its turn started stays
 * subscribed for the ERROR that follows that turn's completion.
 */
const TRAILING_ERROR_GRACE_MS = 1_000;

const EMPTY_STATE: BtwSideChatState = {
  entries: [],
  queuedEntryIds: [],
  draft: '',
  scrollOffset: 0,
  hasUnseenReply: false,
};

/**
 * BtwManager owns a main session's side chat: its entries, the unsent draft
 * and the scroll position (all of which outlive the pane, which unmounts on
 * Esc), plus the hidden fork session that answers
 * side questions without polluting the main session transcript. The pane
 * reads all of it through one immutable snapshot (`getState`).
 *
 * Fork lifecycle:
 *   - lazy: the fork is only created on the first /btw <question>.
 *   - one at a time: a question asked while another is being answered waits
 *     and is sent when the fork goes Idle, so every notification belongs to
 *     the question that was sent last.
 *   - fresh: each batch of questions gets a fresh fork; the fork is
 *     closed, and its files deleted, once no question is waiting or being
 *     answered, or when the question it is answering is stopped, so the
 *     next question forks from the latest main-session context.
 *   - cleanup(): drops the side chat and any active fork (used on /clear,
 *     /new, session change).
 */
export class BtwManager {
  private readonly mainSessionId: string;

  private forkSessionId: string | null = null;

  private forkInitPromise: Promise<string> | null = null;

  private unsubscribeFromFork: (() => void) | null = null;

  private state: BtwSideChatState = EMPTY_STATE;

  /**
   * Set when a question is sent and cleared when the fork finishes answering
   * it (its AGENT_TURN_COMPLETED, Idle after observed work, a process exit, or
   * a failed send) or the question is stopped. A generic error does not end
   * the turn: the runner keeps going until its turn-finally completion, so
   * dispatching the next question earlier would misroute whatever the failed
   * turn still emits. The fork runner would inject a message sent mid-turn
   * into the running loop with no Idle in between, and its deltas arrive
   * before the assistant message that names them, so routing by message id
   * cannot tell two questions apart.
   */
  private activeTurn: ActiveTurn | null = null;

  /**
   * A turn that fails before it starts emits AGENT_TURN_COMPLETED and then
   * its ERROR, with no Idle; that ERROR belongs to the ended turn, not to the
   * next question, which has not run yet.
   */
  private endedTurn: EndedTurn | null = null;

  /**
   * Set while the fork stays open after its last question failed before its
   * turn started, so the trailing ERROR can replace the generic text.
   */
  private deferredTeardown: ReturnType<typeof setTimeout> | null = null;

  private listeners = new Set<Listener>();

  /**
   * Set to true by cleanup(). Observed at each async boundary in ensureFork()
   * so an in-flight fork-creation flow can self-tear-down (unsubscribe and
   * close the daemon session) if the manager was disposed mid-flight. Without
   * this, a `/btw` question racing against a session change would orphan
   * both a daemon fork session and its notification subscription.
   */
  private isDisposed = false;

  /** The side chat is on screen, so a turn ending there is seen. */
  private isViewed = false;

  constructor(mainSessionId: string) {
    this.mainSessionId = mainSessionId;
  }

  public getMainSessionId(): string {
    return this.mainSessionId;
  }

  /** Immutable snapshot, replaced on every change (useSyncExternalStore-safe). */
  public getState = (): BtwSideChatState => this.state;

  public subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public setDraft(draft: string): void {
    if (draft === this.state.draft) return;
    this.update({ draft });
  }

  public setScrollOffset(scrollOffset: number): void {
    if (scrollOffset === this.state.scrollOffset) return;
    this.update({ scrollOffset });
  }

  /** The pane calls this as it mounts (true) and unmounts (false). */
  public setViewed(viewed: boolean): void {
    this.isViewed = viewed;
    if (viewed && this.state.hasUnseenReply) {
      this.update({ hasUnseenReply: false });
    }
  }

  /**
   * Stops the question being answered, keeping the text shown so far, and
   * returns whether there was one. Closing its fork (unsubscribed first) is
   * what keeps the stopped turn's last output out of the side chat, so the
   * next question is sent at once, to a fresh fork, and takes the view.
   */
  public stop(): boolean {
    const turn = this.activeTurn;
    if (!turn) return false;
    this.activeTurn = null;
    this.updateEntry(turn.entryId, (e) => ({
      ...e,
      status: BtwEntryStatus.Stopped,
    }));
    if (this.state.queuedEntryIds.length > 0) {
      this.update({ scrollOffset: null });
    }
    this.noteTurnEnded();
    void this.teardownFork();
    void this.dispatchNext();
    return true;
  }

  /**
   * Adds a side question to the thread and sends it once the questions
   * before it are answered, creating the fork on the first. Nothing waits on
   * the send, so questions join the thread in the order they are asked.
   * Asked while nothing is being answered, it also moves the view to its
   * turn.
   */
  public submit(question: string): void {
    const trimmed = question.trim();
    // A disposed manager is unreachable through getBtwManager; a stale
    // reference must not grow a side chat that nothing will answer.
    if (!trimmed || this.isDisposed) {
      return;
    }

    const entry: BtwEntry = {
      id: `btw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      question: trimmed,
      answer: '',
      status: BtwEntryStatus.Pending,
      createdAt: Date.now(),
    };
    const scrollOffset =
      !this.activeTurn && this.state.queuedEntryIds.length === 0
        ? null
        : this.state.scrollOffset;

    // The local daemon runs this binary; a main session on another
    // machine's daemon gets side chats only when that daemon reports that
    // its droids refuse writes in them.
    if (!getTuiDaemonAdapter().supportsReadOnlySideChats(this.mainSessionId)) {
      this.update({
        entries: [
          ...this.state.entries,
          {
            ...entry,
            status: BtwEntryStatus.Error,
            answer: getI18n().t('commands:slashMessages.btwNotAvailable'),
          },
        ],
        scrollOffset,
      });
      this.noteTurnEnded();
      return;
    }

    this.update({
      entries: [...this.state.entries, entry],
      queuedEntryIds: [...this.state.queuedEntryIds, entry.id],
      scrollOffset,
    });
    void this.dispatchNext();
  }

  /**
   * Dispose of the side chat and its hidden fork (closes the daemon session,
   * deleting its files, and unsubscribes handlers).
   *
   * Safe to call while an ensureFork() IIFE is still in flight: the flag is
   * set first, then we await the in-flight promise so its self-teardown
   * (which runs at the next await boundary) can finish before cleanup
   * returns.
   */
  public async cleanup(): Promise<void> {
    this.isDisposed = true;
    this.listeners.clear();
    this.state = EMPTY_STATE;
    this.activeTurn = null;
    this.endedTurn = null;

    // Wait for any in-flight fork-creation to observe isDisposed and
    // self-tear-down. We swallow rejection because that is the expected
    // signal that the IIFE saw disposal and aborted.
    const pendingInit = this.forkInitPromise;
    if (pendingInit) {
      try {
        await pendingInit;
      } catch {
        // Expected when the IIFE aborts on disposal.
      }
    }

    await this.teardownFork();
  }

  // ── internals ──

  /**
   * Send the oldest waiting question when no turn is running; with nothing
   * left to send, close the fork.
   */
  private async dispatchNext(): Promise<void> {
    if (this.isDisposed || this.activeTurn) return;
    this.cancelDeferredTeardown();
    const [entryId, ...stillQueued] = this.state.queuedEntryIds;
    if (entryId === undefined) {
      if (this.endedTurn?.placeholderAnswer) {
        this.deferredTeardown = setTimeout(() => {
          this.deferredTeardown = null;
          void this.teardownFork();
        }, TRAILING_ERROR_GRACE_MS);
        return;
      }
      await this.teardownFork();
      return;
    }
    this.update({ queuedEntryIds: stillQueued });
    const entry = this.state.entries.find((e) => e.id === entryId);
    if (!entry) {
      await this.dispatchNext();
      return;
    }
    const turn: ActiveTurn = {
      entryId,
      messageId: generateUUID(),
      hasObservedWork: false,
    };
    this.activeTurn = turn;

    try {
      const forkId = await this.ensureFork();
      if (this.activeTurn !== turn) {
        // Stopped while the fork was being created.
        if (!this.activeTurn && this.state.queuedEntryIds.length === 0) {
          await this.teardownFork();
        }
        return;
      }
      this.updateEntry(entryId, (e) => ({
        ...e,
        status: BtwEntryStatus.Streaming,
      }));

      await getTuiDaemonAdapter().addUserMessage({
        sessionId: forkId,
        messageId: turn.messageId,
        text: escapeUserMessageSystemTags(entry.question),
      });
    } catch (error) {
      if (this.isDisposed || this.activeTurn !== turn) return;
      logException(error, '[BtwManager] Failed to submit /btw question');
      this.updateEntry(entryId, (e) => ({
        ...e,
        status: BtwEntryStatus.Error,
        answer:
          e.answer ||
          (error instanceof Error ? error.message : 'Failed to ask question'),
      }));
      this.activeTurn = null;
      this.noteTurnEnded();
      await this.dispatchNext();
    }
  }

  /** The active turn ended; send the next question or close the fork. */
  private finishActiveTurn(placeholderAnswer = false): void {
    const turn = this.activeTurn;
    this.endedTurn = turn ? { entryId: turn.entryId, placeholderAnswer } : null;
    this.activeTurn = null;
    this.noteTurnEnded();
    void this.dispatchNext();
  }

  private noteTurnEnded(): void {
    if (!this.isViewed && !this.state.hasUnseenReply) {
      this.update({ hasUnseenReply: true });
    }
  }

  private markObservedWork(turn: ActiveTurn): void {
    turn.hasObservedWork = true;
    this.endedTurn = null;
  }

  private cancelDeferredTeardown(): void {
    if (this.deferredTeardown) {
      clearTimeout(this.deferredTeardown);
      this.deferredTeardown = null;
    }
  }

  /**
   * Tear down the current fork: unsubscribe from notifications, close the
   * daemon session (deleting its files), and reset fork state so the next
   * question creates a fresh fork from the latest main-session context.
   */
  private async teardownFork(): Promise<void> {
    this.cancelDeferredTeardown();
    this.endedTurn = null;
    if (this.unsubscribeFromFork) {
      this.unsubscribeFromFork();
      this.unsubscribeFromFork = null;
    }
    const forkId = this.forkSessionId;
    this.forkSessionId = null;
    if (forkId) {
      await this.closeFork(forkId, 'teardown');
    }
  }

  /**
   * Answers live in the side-chat state; nothing reads a closed fork again,
   * so the daemon deletes its transcript and settings with it.
   */
  private async closeFork(
    forkId: string,
    stage: 'teardown' | 'post-load' | 'post-subscribe'
  ) {
    try {
      await getTuiDaemonAdapter().closeSession(forkId, undefined, {
        deleteBtwForkFiles: true,
      });
    } catch (error) {
      logWarn('[BtwManager] Failed to close btw fork session', {
        cause: error,
        sessionId: forkId,
        stage,
      });
    }
  }

  private async ensureFork(): Promise<string> {
    if (this.isDisposed) {
      throw new Error('BtwManager disposed');
    }
    if (this.forkSessionId) {
      return this.forkSessionId;
    }
    if (this.forkInitPromise) {
      return this.forkInitPromise;
    }
    const init = (async () => {
      const adapter = getTuiDaemonAdapter();
      logInfo('[BtwManager] Creating hidden /btw fork', {
        sessionId: this.mainSessionId,
      });
      const newForkId = await this.forkMainSession();
      // Disposal checkpoint: the fork JSONL now exists on disk but nothing
      // daemon-side has been created yet. The file is already tagged as a
      // btw-fork, so it is hidden from session listings, and the daemon's
      // startup sweep deletes it once it is old; abort without further
      // cleanup.
      if (this.isDisposed) {
        throw new Error('BtwManager disposed before loadSession');
      }
      // Load the fork session in the daemon so it gets its own droid process.
      await adapter.loadSession({ sessionId: newForkId });
      // Disposal checkpoint: the daemon now owns a live session for this
      // fork. Close it to avoid leaking a daemon-side session + droid proc.
      if (this.isDisposed) {
        await this.closeFork(newForkId, 'post-load');
        throw new Error('BtwManager disposed after loadSession');
      }
      const unsubscribe = adapter.subscribeToSessionNotifications(
        newForkId,
        (notification) => this.handleForkNotification(notification)
      );
      // Final disposal checkpoint: if we raced a cleanup right at the end,
      // tear down both the subscription we just created and the daemon
      // session before publishing any state onto `this`.
      if (this.isDisposed) {
        try {
          unsubscribe();
        } catch {
          // Best-effort cleanup; ignore.
        }
        await this.closeFork(newForkId, 'post-subscribe');
        throw new Error('BtwManager disposed after subscribe');
      }
      this.forkSessionId = newForkId;
      this.unsubscribeFromFork = unsubscribe;
      return newForkId;
    })();
    // Set only while the fork is being created, so a teardown meanwhile
    // leaves it to the question waiting on it.
    this.forkInitPromise = init;
    try {
      return await init;
    } finally {
      if (this.forkInitPromise === init) this.forkInitPromise = null;
    }
  }

  /**
   * The droid process that runs the main session forks it, applying the btw
   * boundary and hidden-fork options for the btw tag, so the side question
   * also reaches that process's prompt cache keep-warm. For a droid on
   * another machine, the adapter routes the fork and every later call for it
   * to that machine's daemon.
   */
  private async forkMainSession(): Promise<string> {
    // Each batch forks main afresh, so the fork knows the side chat's
    // earlier questions only through this metadata.
    const priorExchanges = buildBtwPriorExchangesMetadata(
      this.state.entries
        .filter(
          (entry) =>
            entry.status === BtwEntryStatus.Complete &&
            entry.answer.trim() !== ''
        )
        .map(({ question, answer }) => ({ question, answer }))
    );
    const { newSessionId } = await getTuiDaemonAdapter().forkSession(
      this.mainSessionId,
      {
        title: BTW_FORK_TITLE,
        // The tags hide the fork and mark it read-only for listings. The
        // droid's side-chat gate enforces read-only, and submit() forks only
        // where `supportsReadOnlySideChats` says that gate exists.
        tags: [
          {
            name: SESSION_TAG_BTW_FORK,
            ...(priorExchanges && { metadata: priorExchanges }),
          },
          { name: SESSION_TAG_READ_ONLY },
        ],
      }
    );
    return newSessionId;
  }

  private handleForkNotification(notification: ForkNotification): void {
    if (notification.type === SessionNotificationType.ERROR) {
      this.handleForkError(notification);
      return;
    }
    const turn = this.activeTurn;
    if (!turn) return;

    switch (notification.type) {
      case SessionNotificationType.ASSISTANT_TEXT_DELTA: {
        this.markObservedWork(turn);
        this.updateEntry(turn.entryId, (e) => ({
          ...e,
          answer: e.answer + notification.textDelta,
          status:
            e.status !== BtwEntryStatus.Streaming
              ? BtwEntryStatus.Streaming
              : e.status,
        }));
        break;
      }
      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED: {
        this.updateEntry(turn.entryId, (entry) => ({
          ...entry,
          answer: '',
        }));
        break;
      }
      case SessionNotificationType.CREATE_MESSAGE: {
        const msg = notification.message;
        if (msg.role !== MessageRole.Assistant) break;
        this.markObservedWork(turn);
        if (Array.isArray(msg.content)) {
          const text = msg.content
            .filter(
              (b): b is { type: MessageContentBlockType.Text; text: string } =>
                (b as { type: string }).type === MessageContentBlockType.Text
            )
            .map((b) => b.text)
            .join('');
          if (text) {
            this.updateEntry(turn.entryId, (e) =>
              text.length > e.answer.length ? { ...e, answer: text } : e
            );
          }
        }
        break;
      }
      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        if (notification.newState !== DroidWorkingState.Idle) {
          // Any non-Idle state (Thinking, StreamingAssistantMessage,
          // ExecutingTool, etc.) counts as observed work so the next Idle
          // is treated as this turn's completion.
          this.markObservedWork(turn);
          break;
        }
        // An Idle before any work is the fork settling after load, not
        // the end of this turn.
        if (!turn.hasObservedWork) break;
        this.updateEntry(turn.entryId, (e) =>
          e.status === BtwEntryStatus.Streaming ||
          e.status === BtwEntryStatus.Pending
            ? { ...e, status: BtwEntryStatus.Complete }
            : e
        );
        this.finishActiveTurn();
        break;
      }
      case SessionNotificationType.AGENT_TURN_COMPLETED: {
        // A completion naming another message is for a turn that already
        // ended on its Idle.
        if (notification.turnId && notification.turnId !== turn.messageId) {
          break;
        }
        if (isSuccessfulTurnCompletionReason(notification.reason)) {
          this.updateEntry(turn.entryId, (e) =>
            e.status === BtwEntryStatus.Streaming ||
            e.status === BtwEntryStatus.Pending
              ? { ...e, status: BtwEntryStatus.Complete }
              : e
          );
          this.finishActiveTurn();
          break;
        }
        // A turn can fail without an ERROR (a failed slash command), or
        // send its ERROR after this; show generic text until one arrives.
        const placeholderAnswer = !this.state.entries.find(
          (e) => e.id === turn.entryId
        )?.answer;
        this.updateEntry(turn.entryId, (e) => ({
          ...e,
          status: BtwEntryStatus.Error,
          answer: e.answer || getI18n().t('commands:slashMessages.btwError'),
        }));
        this.finishActiveTurn(placeholderAnswer);
        break;
      }
      default:
        break;
    }
  }

  private handleForkError(
    notification: Extract<
      ForkNotification,
      { type: SessionNotificationType.ERROR }
    >
  ): void {
    const turn = this.activeTurn;
    if (isProcessExitNotification(notification)) {
      // The process sends nothing after its exit, so the turn is over.
      if (!turn) return;
      this.recordError(turn.entryId, notification.message, false);
      this.finishActiveTurn();
      return;
    }
    const ended = this.endedTurn;
    if (ended && !turn?.hasObservedWork) {
      this.recordError(
        ended.entryId,
        notification.message,
        ended.placeholderAnswer
      );
      ended.placeholderAnswer = false;
      if (this.deferredTeardown) void this.teardownFork();
      return;
    }
    if (!turn) return;
    this.recordError(turn.entryId, notification.message, false);
    this.markObservedWork(turn);
  }

  private recordError(
    entryId: string,
    message: string,
    replaceAnswer: boolean
  ): void {
    this.updateEntry(entryId, (e) => ({
      ...e,
      status: BtwEntryStatus.Error,
      answer: replaceAnswer ? message : e.answer || message,
    }));
  }

  private updateEntry(
    id: string,
    updater: (entry: BtwEntry) => BtwEntry
  ): void {
    const { entries } = this.state;
    const idx = entries.findIndex((e) => e.id === id);
    if (idx === -1) return;
    const updated = updater(entries[idx]);
    if (updated === entries[idx]) return;
    const next = entries.slice();
    next[idx] = updated;
    this.update({ entries: next });
  }

  private update(patch: Partial<BtwSideChatState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        logWarn('[BtwManager] Listener threw', { cause: error });
      }
    }
  }
}

/** A side question is waiting or being answered. */
export function isBtwAnswering(state: BtwSideChatState): boolean {
  return (
    state.queuedEntryIds.length > 0 ||
    state.entries.some(
      (e) =>
        e.status === BtwEntryStatus.Pending ||
        e.status === BtwEntryStatus.Streaming
    )
  );
}

/**
 * The closed side chat's footer tag. It changes far less often than the state
 * (not on streamed text), so a subscriber that selects it re-renders only
 * when the tag does.
 */
export function selectBtwSideChatTag(
  state: BtwSideChatState
): BtwSideChatTag | null {
  if (isBtwAnswering(state)) return BtwSideChatTag.Answering;
  if (state.hasUnseenReply) return BtwSideChatTag.NewReply;
  if (state.draft.trim() !== '') return BtwSideChatTag.DraftSaved;
  return null;
}

const BTW_SIDE_CHAT_TAG_KEYS = {
  [BtwSideChatTag.Answering]: 'common:btw.tag.answering',
  [BtwSideChatTag.NewReply]: 'common:btw.tag.newReply',
  [BtwSideChatTag.DraftSaved]: 'common:btw.tag.draftSaved',
} as const satisfies Record<BtwSideChatTag, string>;

/**
 * What a tag says, without the key that opens the side chat: the key does
 * nothing where a prompt holds the input slot.
 */
export function describeBtwSideChatTag(tag: BtwSideChatTag): string {
  return getI18n().t(BTW_SIDE_CHAT_TAG_KEYS[tag]);
}

// ── Singleton registry per main session ──
const managers = new Map<string, BtwManager>();

export function getBtwManager(mainSessionId: string): BtwManager {
  const existing = managers.get(mainSessionId);
  if (existing) return existing;
  const manager = new BtwManager(mainSessionId);
  managers.set(mainSessionId, manager);
  return manager;
}

export async function disposeBtwManager(mainSessionId: string): Promise<void> {
  const manager = managers.get(mainSessionId);
  if (!manager) return;
  managers.delete(mainSessionId);
  await manager.cleanup();
}
