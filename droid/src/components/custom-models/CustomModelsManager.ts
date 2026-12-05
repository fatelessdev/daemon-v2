import { CustomModelEditorMode } from '@factory/common/settings';
import {
  createCustomModelEditorState,
  getCustomModelEditorSecrets,
  reduceCustomModelEditor,
  validateCustomModelEditor,
} from '@factory/utils/settings';

import type {
  CustomModelsDependencies,
  CustomModelsSnapshot,
  CustomModelsView,
} from '@/components/custom-models/types';
import type { OpenTextInEditorAsyncSuccess } from '@/services/types';

import type { CustomModelEditorAction } from '@factory/common/settings';
import type { DaemonCustomModelSummary } from '@factory/droid-sdk-core/protocol/daemon';

/** App-session owner, outside disposable panes. Never persists drafts or automatically reopens a pane. */
export class CustomModelsManager {
  private snapshot: CustomModelsSnapshot = {
    view: 'list',
    busy: false,
    awaitingEditor: false,
  };

  private listeners = new Set<() => void>();

  private generation = 0;

  private pendingEditor?: OpenTextInEditorAsyncSuccess;

  private editorOperation?: Promise<void>;

  private visible = false;

  private readonly dependencies: CustomModelsDependencies;

  constructor(dependencies: CustomModelsDependencies) {
    this.dependencies = dependencies;
  }

  getSnapshot = (): CustomModelsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<CustomModelsSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  async open(): Promise<void> {
    this.visible = true;
    if (!this.snapshot.draft) await this.reload();
  }

  async reload(): Promise<void> {
    if (this.snapshot.busy) return;
    const generation = this.generation;
    this.update({ busy: true, error: undefined });
    try {
      const list = await this.dependencies.list();
      if (generation === this.generation) this.update({ list });
    } catch {
      if (generation === this.generation)
        this.update({ error: this.dependencies.message('loadFailed') });
    } finally {
      if (generation === this.generation) this.update({ busy: false });
    }
  }

  start(original?: DaemonCustomModelSummary): void {
    if (this.snapshot.busy) return;
    const revision = this.snapshot.list?.revision;
    // Older daemons cannot safely edit full configurations.
    if (!revision || (original && !original.editableConfig)) {
      this.update({ error: this.dependencies.message('unavailable') });
      return;
    }
    const editor = createCustomModelEditorState({
      ...(original
        ? { json: JSON.stringify(original.editableConfig, null, 2) }
        : {}),
      preservedSecrets: original?.redactedSecrets ?? [],
      isEditing: !!original,
      azureFoundry: this.dependencies.azureFoundry(),
    });
    this.update({
      draft: { editor, original, revision },
      view: editor.mode === CustomModelEditorMode.Json ? 'json' : 'form',
      error: undefined,
    });
  }

  navigate(view: CustomModelsView): void {
    if (!this.snapshot.busy && !this.snapshot.awaitingEditor)
      this.update({ view, error: undefined });
  }

  dispatch(action: CustomModelEditorAction): void {
    const draft = this.snapshot.draft;
    if (!draft || this.snapshot.busy || this.snapshot.awaitingEditor) return;
    this.update({
      draft: {
        ...draft,
        editor: reduceCustomModelEditor(draft.editor, action),
      },
      error: undefined,
    });
  }

  cancelDraft(): void {
    if (this.snapshot.busy || this.snapshot.awaitingEditor) return;
    this.update({ draft: undefined, view: 'list', error: undefined });
    void this.reload();
  }

  async save(remove = false): Promise<void> {
    const draft = this.snapshot.draft;
    if (!draft || this.snapshot.busy || this.snapshot.awaitingEditor) return;
    if (this.dependencies.areWritesProhibited()) {
      this.update({
        error: this.dependencies.message('persistenceDisabled'),
      });
      return;
    }
    const validation = validateCustomModelEditor(
      draft.editor.json,
      draft.editor.mode === CustomModelEditorMode.Form
        ? draft.editor.authentication
        : undefined,
      getCustomModelEditorSecrets(draft.editor)
    );
    if (!remove && !validation.model) {
      this.update({
        error: validation.errors
          .map((issue) => this.dependencies.validationMessage(issue.code))
          .join('\n'),
      });
      return;
    }
    const generation = this.generation;
    this.update({ busy: true, error: undefined });
    try {
      const result =
        remove && draft.original
          ? await this.dependencies.delete({
              rawIndex: draft.original.rawIndex,
              expectedModel: draft.original.model,
              expectedRevision: draft.revision,
            })
          : validation.model
            ? await this.dependencies.upsert({
                model: validation.model.model,
                provider: validation.model.provider,
                configuration: validation.model,
                preservedSecrets: getCustomModelEditorSecrets(draft.editor),
                rawIndex: draft.original?.rawIndex,
                expectedModel: draft.original?.model,
                expectedRevision: draft.revision,
              })
            : undefined;
      if (!result?.success) {
        if (generation === this.generation)
          this.update({ error: this.dependencies.message('writeFailed') });
        return;
      }
      if (generation === this.generation)
        this.update({ list: result, draft: undefined, view: 'list' });
      try {
        await this.dependencies.refresh();
      } catch {
        if (generation === this.generation)
          this.update({ error: this.dependencies.message('refreshFailed') });
      }
    } catch {
      // Never surface RPC errors or configuration content. Keep the opening revision and draft.
      if (generation === this.generation) {
        this.update({ error: this.dependencies.message('writeFailed') });
        try {
          const list = await this.dependencies.list();
          if (generation === this.generation) this.update({ list });
        } catch {
          /* Retain the draft even when the refresh fails. */
        }
      }
    } finally {
      if (generation === this.generation) this.update({ busy: false });
    }
  }

  async editJson(): Promise<void> {
    const draft = this.snapshot.draft;
    if (!draft || this.snapshot.busy || this.snapshot.awaitingEditor) return;
    const operation = this.openJsonEditor(draft);
    this.editorOperation = operation;
    try {
      await operation;
    } finally {
      if (this.editorOperation === operation) this.editorOperation = undefined;
    }
  }

  private async openJsonEditor(
    draft: NonNullable<CustomModelsSnapshot['draft']>
  ): Promise<void> {
    const generation = this.generation;
    this.update({ busy: true, error: undefined });
    try {
      const result = await this.dependencies.edit(draft.editor.json);
      if (generation !== this.generation) {
        if (result.success && result.isAsyncEditor) this.pendingEditor = result;
        return;
      }
      if (!result.success) {
        this.update({ error: this.dependencies.message('editorFailed') });
      } else if (result.isAsyncEditor) {
        this.pendingEditor = result;
        this.update({ awaitingEditor: true });
      } else {
        this.update({
          draft: {
            ...draft,
            editor: reduceCustomModelEditor(draft.editor, {
              type: 'json',
              value: result.content,
            }),
          },
          view: 'json',
        });
      }
    } catch {
      if (generation === this.generation)
        this.update({ error: this.dependencies.message('editorFailed') });
    } finally {
      if (generation === this.generation) {
        this.update({ busy: false });
        if (!this.visible && this.pendingEditor) await this.finishEditor(true);
      }
    }
  }

  async finishEditor(apply: boolean): Promise<void> {
    const pending = this.pendingEditor;
    if (!pending || this.snapshot.busy) return;
    const operation = this.finishPendingEditor(pending, apply);
    this.editorOperation = operation;
    try {
      await operation;
    } finally {
      if (this.editorOperation === operation) this.editorOperation = undefined;
    }
  }

  private async finishPendingEditor(
    pending: OpenTextInEditorAsyncSuccess,
    apply: boolean
  ): Promise<void> {
    const generation = this.generation;
    this.update({ busy: true });
    let content: string | undefined;
    try {
      content = apply ? await pending.readContent() : undefined;
    } catch {
      if (generation === this.generation)
        this.update({ error: this.dependencies.message('editorFailed') });
    } finally {
      try {
        await pending.cleanup();
        if (this.pendingEditor === pending) this.pendingEditor = undefined;
        const draft = this.snapshot.draft;
        if (content !== undefined && draft && generation === this.generation) {
          this.update({
            draft: {
              ...draft,
              editor: reduceCustomModelEditor(draft.editor, {
                type: 'json',
                value: content,
              }),
            },
            view: 'json',
          });
        }
      } catch {
        if (generation === this.generation)
          this.update({ error: this.dependencies.message('editorFailed') });
      }
      if (generation === this.generation)
        this.update({ busy: false, awaitingEditor: !!this.pendingEditor });
    }
  }

  /** Preemption preserves the draft but closes and removes any model-only temporary file. */
  async hide(): Promise<void> {
    this.visible = false;
    await this.finishEditor(true);
  }

  async dispose(): Promise<void> {
    this.generation++;
    this.visible = false;
    this.snapshot = { view: 'list', busy: false, awaitingEditor: false };
    this.listeners.clear();
    await this.editorOperation;
    const pending = this.pendingEditor;
    if (!pending) return;
    await pending.cleanup();
    if (this.pendingEditor === pending) this.pendingEditor = undefined;
  }
}
