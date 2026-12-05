import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import type { ChatInputApi } from '@/components/chat/types';
import type { ConversationDraft } from '@/components/droids-view/types';
import {
  createComposerStore,
  selectComposerAttachments,
  selectComposerTextEmpty,
  useComposerDraftField,
} from '@/hooks/composerStore';
import type { ComposerStore, RestorablePrompt } from '@/hooks/types';
import { usePromptStash } from '@/hooks/usePromptStash';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ChatDraftAttachments } from '@/types/types';
import {
  createEmptyChatDraftAttachments,
  hasChatDraftAttachments,
  prependPromptToChatDraft,
  prependPromptToComposerStore,
} from '@/utils/chatDraftAttachments';
import {
  extractQueuedPromptContent,
  isQueuedPromptContentEmpty,
} from '@/utils/queuedPromptContent';

import type { DiscardedQueuedMessage } from '@factory/droid-sdk-core/protocol/droid';

interface UseChatDraftParams {
  initialDraft?: string;
  initialCursorPosition?: number;
  setQueuedReviewActive: Dispatch<SetStateAction<boolean>>;
}

/**
 * The main chat's composer draft and its Ctrl+S stash. One store owns it for
 * the life of the app, so the composer reads and writes it in place and a
 * remount picks it up as it was; submit, droid switches and back-to-back
 * hand-backs read it between renders.
 */
export function useChatDraft({
  initialDraft,
  initialCursorPosition,
  setQueuedReviewActive,
}: UseChatDraftParams) {
  const chatInputApiRef = useRef<ChatInputApi | null>(null);
  const [composerStore] = useState(() =>
    createComposerStore({
      text: initialDraft ?? '',
      cursor: initialCursorPosition,
    })
  );
  const isChatDraftTextEmpty = useComposerDraftField(
    composerStore,
    selectComposerTextEmpty
  );
  const chatDraftAttachments = useComposerDraftField(
    composerStore,
    selectComposerAttachments
  );
  const { promptStash, notice: draftNotice } = usePromptStash({
    composerStore,
  });
  const restoredQueuedHeadTextRef = useRef<string | null>(null);

  const getChatDraft = useCallback(
    () => composerStore.getState().active,
    [composerStore]
  );

  const setChatInputValue = useCallback(
    (value: string) => {
      composerStore.setText(value, value.length);
    },
    [composerStore]
  );

  // A Workstream tab's composer can show this chat's session. It names the
  // requests it sends here, so a prompt handed back for one goes to that
  // tab's draft; the tab lets go when it drops the draft.
  const handBackStoresRef = useRef(new Map<string, ComposerStore>());
  const routeHandBack = useCallback(
    (requestId: string, store: ComposerStore) => {
      const stores = handBackStoresRef.current;
      stores.set(requestId, store);
      return () => {
        if (stores.get(requestId) === store) {
          stores.delete(requestId);
        }
      };
    },
    []
  );

  // A tab's draft a prompt came back to, by the session the prompt left.
  // The queue kept the prompt until then, so the chat keeps the draft for
  // that session when the tab drops it, until the tab sends or clears it.
  const handedBackDraftsRef = useRef(
    new Map<ComposerStore, { sessionId: string; forget: () => void }>()
  );
  const holdHandedBackDraft = useCallback(
    (store: ComposerStore, sessionId: string) => {
      const held = handedBackDraftsRef.current;
      if (held.has(store)) return;
      const unsubscribe = store.subscribe(() => {
        const { active } = store.getState();
        if (
          active.text.trim() === '' &&
          !hasChatDraftAttachments(active.attachments)
        ) {
          held.get(store)?.forget();
        }
      });
      held.set(store, {
        sessionId,
        forget: () => {
          unsubscribe();
          held.delete(store);
        },
      });
    },
    []
  );

  const setChatDraftAttachments = useCallback(
    (value: SetStateAction<ChatDraftAttachments>) => {
      composerStore.setAttachments(value);
    },
    [composerStore]
  );

  // A prompt pulled back into the composer goes ahead of whatever the user
  // has typed since, so it cannot wipe that draft. The combined text is armed
  // as the restored head, since that is what a resend will submit.
  const restorePromptIntoChatDraft = useCallback(
    (prompt: RestorablePrompt) => {
      const withdraw = prependPromptToComposerStore(composerStore, prompt);
      if (isQueuedPromptContentEmpty(prompt)) {
        return withdraw;
      }
      const head = getChatDraft().text.trim() || null;
      restoredQueuedHeadTextRef.current = head;
      return () => {
        withdraw();
        if (restoredQueuedHeadTextRef.current === head) {
          restoredQueuedHeadTextRef.current = null;
        }
      };
    },
    [composerStore, getChatDraft]
  );

  // A prompt the queue still holds under its request id comes back whole;
  // one this client never held comes back as the text the notice carries.
  // The prompts one notice hands back are joined in queue order and come
  // back as the stash hands back a refused prompt: the composer's draft,
  // which may be one the stash restored when the prompt was taken, is
  // parked rather than merged with them. For a session the chat isn't
  // showing, only the prompts a tab's draft routed come back, to that draft.
  const restoreDiscardedQueuedMessages = useCallback(
    ({
      messages,
      sessionId,
      inChat = true,
    }: {
      messages: DiscardedQueuedMessage[];
      sessionId?: string;
      inChat?: boolean;
    }) => {
      const manager = sessionId
        ? getTuiDaemonAdapter()
            .getSessionStateManager()
            .getSessionManager(sessionId)
        : undefined;
      let handedBack = {
        text: '',
        attachments: createEmptyChatDraftAttachments(),
      };
      for (const { requestId, text } of messages.toReversed()) {
        const senderStore =
          requestId === undefined
            ? undefined
            : handBackStoresRef.current.get(requestId);
        if (!inChat && !senderStore) {
          continue;
        }
        let prompt: RestorablePrompt = { text };
        if (requestId !== undefined) {
          // The first restore takes everything a request held, so a notice
          // that reaches the client again, or names a request the daemon has
          // since confirmed as a message, restores nothing for it.
          if (manager?.claimHandedBackRequest(requestId) === false) {
            continue;
          }
          const queuedMessage = manager?.getQueuedMessage(requestId);
          if (queuedMessage) {
            const queuedPrompt = extractQueuedPromptContent(
              queuedMessage.content
            );
            // A document cannot come back into this composer; its entry
            // stays paused for the queue review instead.
            if ((queuedPrompt.files?.length ?? 0) > 0) {
              if (inChat) setQueuedReviewActive(true);
              continue;
            }
            manager?.clearQueuedMessage(requestId);
            prompt = queuedPrompt;
          }
        }
        if (senderStore) {
          prependPromptToComposerStore(senderStore, prompt);
          if (sessionId && !isQueuedPromptContentEmpty(prompt)) {
            holdHandedBackDraft(senderStore, sessionId);
          }
        } else {
          handedBack = prependPromptToChatDraft(handedBack, prompt);
        }
      }
      if (
        isQueuedPromptContentEmpty({
          text: handedBack.text,
          images: handedBack.attachments.images,
        })
      ) {
        return;
      }
      restoredQueuedHeadTextRef.current = handedBack.text.trim() || null;
      promptStash.handBack(handedBack);
    },
    [holdHandedBackDraft, promptStash, setQueuedReviewActive]
  );

  /**
   * Moves the draft a prompt was handed back to in `store`, a Workstream
   * tab's, to the chat's draft for that prompt's session: the composer's,
   * parking what it holds, while `shownSessionId` is on screen, else the one
   * kept for it. A draft with no hand-back, or sent or cleared since, stays.
   */
  const keepHandedBackDraft = useCallback(
    (
      store: ComposerStore,
      {
        conversationDrafts,
        shownSessionId,
      }: {
        conversationDrafts: Map<string, ConversationDraft>;
        shownSessionId: string | null;
      }
    ) => {
      const held = handedBackDraftsRef.current.get(store);
      if (!held) return;
      held.forget();
      const { active } = store.getState();
      store.load(undefined);
      if (held.sessionId === shownSessionId) {
        restoredQueuedHeadTextRef.current = active.text.trim() || null;
        promptStash.handBack(active);
        return;
      }
      const saved = conversationDrafts.get(held.sessionId);
      const occupant = saved?.active;
      const parksOccupant =
        occupant !== undefined &&
        (occupant.text.trim() !== '' ||
          hasChatDraftAttachments(occupant.attachments));
      conversationDrafts.set(held.sessionId, {
        active,
        shelf: [...(saved?.shelf ?? []), ...(parksOccupant ? [occupant] : [])],
      });
    },
    [promptStash]
  );

  /**
   * Keeps the draft and the parked drafts for `sessionId`, the conversation
   * leaving the screen.
   */
  const saveConversationDraft = useCallback(
    (conversationDrafts: Map<string, ConversationDraft>, sessionId: string) => {
      conversationDrafts.set(sessionId, composerStore.getState());
    },
    [composerStore]
  );

  /** Puts back what was kept for `sessionId`, or an empty composer. */
  const restoreConversationDraft = useCallback(
    (conversationDrafts: Map<string, ConversationDraft>, sessionId: string) => {
      const saved = conversationDrafts.get(sessionId);
      conversationDrafts.delete(sessionId);
      composerStore.load(saved);
    },
    [composerStore]
  );

  /**
   * Runs `run` with the conversation's composer set aside: the draft and the
   * parked drafts belong to that conversation, so they leave the composer
   * first, and what is typed while `run` is in flight belongs to whatever
   * conversation is on screen afterwards. They come back if the same
   * conversation is still on screen, parking anything typed since; otherwise
   * they are kept for the one that was.
   */
  const runWithChatDraftSetAside = useCallback(
    async ({
      getCurrentSessionId,
      conversationDrafts,
      run,
    }: {
      getCurrentSessionId: () => string | null;
      conversationDrafts: Map<string, ConversationDraft>;
      run: () => Promise<void>;
    }) => {
      const previousSessionId = getCurrentSessionId();
      const saved = composerStore.setAside();
      await run();
      if (!saved) {
        return;
      }
      if (getCurrentSessionId() === previousSessionId) {
        composerStore.putBack(saved);
      } else if (previousSessionId) {
        // A switch during `run` kept what was parked since for that
        // conversation.
        const { shelf = [] } = conversationDrafts.get(previousSessionId) ?? {};
        conversationDrafts.set(previousSessionId, {
          active: saved.active,
          shelf: [...saved.shelf, ...shelf],
        });
      }
    },
    [composerStore]
  );

  return {
    chatInputApiRef,
    composerStore,
    promptStash,
    draftNotice,
    isChatDraftTextEmpty,
    chatDraftAttachments,
    restoredQueuedHeadTextRef,
    setChatInputValue,
    setChatDraftAttachments,
    restorePromptIntoChatDraft,
    restoreDiscardedQueuedMessages,
    routeHandBack,
    keepHandedBackDraft,
    saveConversationDraft,
    restoreConversationDraft,
    runWithChatDraftSetAside,
  };
}
