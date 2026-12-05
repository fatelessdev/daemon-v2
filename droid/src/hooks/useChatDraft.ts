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
  emptyComposerDraft,
  isComposerDraftEmpty,
  selectComposerAttachments,
  selectComposerTextEmpty,
  useComposerDraftField,
} from '@/hooks/composerStore';
import type {
  ComposerDraft,
  ComposerState,
  ComposerStore,
  RestorablePrompt,
} from '@/hooks/types';
import { usePromptStash } from '@/hooks/usePromptStash';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ChatDraftAttachments } from '@/types/types';
import {
  createEmptyChatDraftAttachments,
  prependPromptToChatDraft,
  prependPromptToComposerStore,
} from '@/utils/chatDraftAttachments';
import {
  extractQueuedPromptContent,
  isQueuedPromptContentEmpty,
} from '@/utils/queuedPromptContent';

import type { DiscardedQueuedMessage } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Keeps `active` as the draft for `sessionId`, a conversation off screen,
 * parking the one kept for it before, then `parked`.
 */
function keepConversationDraft(
  conversationDrafts: Map<string, ConversationDraft>,
  sessionId: string,
  active: ComposerDraft,
  parked: readonly ComposerDraft[] = []
) {
  const saved = conversationDrafts.get(sessionId);
  const occupant = saved?.active;
  const parksOccupant =
    occupant !== undefined && !isComposerDraftEmpty(occupant);
  conversationDrafts.set(sessionId, {
    active,
    shelf: [
      ...(saved?.shelf ?? []),
      ...(parksOccupant ? [occupant] : []),
      ...parked,
    ],
  });
}

const isHandedBack = (draft: ComposerDraft) =>
  draft.handedBackFrom !== undefined;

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
  // tab's draft; the tab lets go when it drops the draft. `onParked` hears
  // when a prompt coming back parks what the draft held.
  const handBackStoresRef = useRef(
    new Map<string, { store: ComposerStore; onParked?: () => void }>()
  );
  const routeHandBack = useCallback(
    (requestId: string, store: ComposerStore, onParked?: () => void) => {
      const stores = handBackStoresRef.current;
      stores.set(requestId, { store, onParked });
      return () => {
        if (stores.get(requestId)?.store === store) {
          stores.delete(requestId);
        }
      };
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
  // The prompts one notice hands back to a draft are joined in queue order
  // and come back as the stash hands back a refused prompt: the draft,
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
      const nothing = () => ({
        text: '',
        attachments: createEmptyChatDraftAttachments(),
      });
      let handedBack = nothing();
      const toSenders = new Map<ComposerStore, typeof handedBack>();
      const onParkedOf = new Map<ComposerStore, () => void>();
      for (const { requestId, text } of messages.toReversed()) {
        const route =
          requestId === undefined
            ? undefined
            : handBackStoresRef.current.get(requestId);
        const senderStore = route?.store;
        if (senderStore && route.onParked) {
          onParkedOf.set(senderStore, route.onParked);
        }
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
          toSenders.set(
            senderStore,
            prependPromptToChatDraft(
              toSenders.get(senderStore) ?? nothing(),
              prompt
            )
          );
        } else {
          handedBack = prependPromptToChatDraft(handedBack, prompt);
        }
      }
      const isEmpty = ({ text, attachments }: typeof handedBack) =>
        isQueuedPromptContentEmpty({ text, images: attachments.images });
      // The queue kept these prompts until now, so the chat takes back the
      // drafts they land in if the tab drops them unsent.
      for (const [senderStore, { text, attachments }] of toSenders) {
        if (isEmpty({ text, attachments })) continue;
        const parked = senderStore.present({
          text,
          cursor: text.length,
          pastes: new Map(),
          attachments,
          isBashMode: false,
          handedBackFrom: sessionId,
        });
        if (parked) onParkedOf.get(senderStore)?.();
      }
      if (isEmpty(handedBack)) {
        return;
      }
      restoredQueuedHeadTextRef.current = handedBack.text.trim() || null;
      promptStash.handBack(handedBack);
    },
    [promptStash, setQueuedReviewActive]
  );

  /**
   * Moves the drafts prompts were handed back to in `store`, a Workstream
   * tab's, parked or not, to the chat's draft for their session: the
   * composer's while `shownSessionId` is on screen, else the one kept for it.
   * The one the tab shows comes first, and the rest are parked behind it in
   * the order the stash would bring them back. The tab's own drafts stay.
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
      const { active, shelf } = store.getState();
      const [first, ...rest] = [active, ...shelf.toReversed()].filter(
        isHandedBack
      );
      const sessionId = first?.handedBackFrom;
      if (!sessionId) return;
      store.load({
        active: isHandedBack(active) ? emptyComposerDraft() : active,
        shelf: shelf.filter((draft) => !isHandedBack(draft)),
      });
      const parked = rest
        .toReversed()
        .map((draft) => ({ ...draft, handedBackFrom: undefined }));
      if (sessionId === shownSessionId) {
        for (const draft of parked) composerStore.present(draft);
        restoredQueuedHeadTextRef.current = first.text.trim() || null;
        promptStash.handBack(first);
        return;
      }
      keepConversationDraft(
        conversationDrafts,
        sessionId,
        { ...first, handedBackFrom: undefined },
        parked
      );
    },
    [composerStore, promptStash]
  );

  /**
   * Keeps the drafts of a Workstream tab that will not open again, parked
   * ones included, as the chat's for `sessionId`: the composer's, parking
   * what it holds, while that session is on screen, else the one kept for
   * it. The one the tab shows comes first, and the rest are parked behind it
   * in the order the stash would bring them back.
   */
  const keepTabDraft = useCallback(
    (
      sessionId: string,
      { active, shelf }: ComposerState,
      {
        conversationDrafts,
        shownSessionId,
      }: {
        conversationDrafts: Map<string, ConversationDraft>;
        shownSessionId: string | null;
      }
    ) => {
      const [first, ...rest] = [active, ...shelf.toReversed()].filter(
        (draft) => !isComposerDraftEmpty(draft)
      );
      if (!first) return;
      const parked = rest.toReversed();
      if (sessionId === shownSessionId) {
        for (const draft of parked) composerStore.present(draft);
        promptStash.handBack(first);
        return;
      }
      keepConversationDraft(conversationDrafts, sessionId, first, parked);
    },
    [composerStore, promptStash]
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
    keepTabDraft,
    saveConversationDraft,
    restoreConversationDraft,
    runWithChatDraftSetAside,
  };
}
