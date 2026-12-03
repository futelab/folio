import { Extension, MappablePosition, type Editor } from "@tiptap/core";
import {
  CollaborationMappablePosition,
  isChangeOrigin,
  createMappablePosition as createCollaborativePosition,
  getUpdatedPosition as updateCollaborativePosition,
} from "@tiptap/extension-collaboration";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import {
  createAbsolutePositionFromRelativePosition,
  createRelativePositionFromTypeIndex,
} from "yjs";
import type {
  FolioCommentAnchor,
  FolioCommentsOptions,
  FolioCommentThread,
  FolioCommentStore,
} from "./types";
import { equalFolioCommentAnchors } from "./store";
import { isLocalAnchorWrite, pruneAnchorWrites, queueAnchorWrite } from "./anchorWrites";

interface MappedCommentAnchor {
  anchor: FolioCommentAnchor;
  start: MappablePosition;
  end: MappablePosition;
}
export interface FolioCommentsState {
  threads: readonly FolioCommentThread[];
  anchors: Map<string, MappedCommentAnchor>;
  decorations: DecorationSet;
  pending: Map<string, { mapped: MappedCommentAnchor; complete: boolean }>;
}
export const folioCommentsPluginKey = new PluginKey<FolioCommentsState>("folioComments");

function position(value: number, state: EditorState, assoc: number): MappablePosition {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding.mapping.size) return new MappablePosition(value);
  const mapped = createCollaborativePosition(value, state);
  const absolute =
    mapped.yRelativePosition &&
    createAbsolutePositionFromRelativePosition(mapped.yRelativePosition, sync.doc);
  // Comment boundaries exclude insertions immediately before/after the selection.
  // Set affinity explicitly instead of depending on the cursor adapter's default.
  return absolute
    ? new CollaborationMappablePosition(
        value,
        createRelativePositionFromTypeIndex(absolute.type, absolute.index, assoc),
      )
    : mapped;
}
function record(anchor: FolioCommentAnchor, state: EditorState): MappedCommentAnchor {
  const from = Math.max(0, Math.min(anchor.from, state.doc.content.size));
  const to = Math.max(from, Math.min(anchor.to, state.doc.content.size));
  const safe = { ...anchor, from, to, orphaned: Boolean(anchor.orphaned) || from === to };
  return { anchor: safe, start: position(from, state, 1), end: position(to, state, -1) };
}
function mapRecord(
  current: MappedCommentAnchor,
  transaction: Transaction,
  state: EditorState,
  blocks: Map<string, { from: number; to: number }>,
): MappedCommentAnchor {
  const { anchor } = current;
  if (anchor.kind === "block" && anchor.blockId) {
    const block = blocks.get(anchor.blockId);
    return block
      ? record({ ...anchor, ...block, orphaned: false }, state)
      : record({ ...anchor, from: 0, to: 0, orphaned: true }, state);
  }
  const collaborative = Boolean(ySyncPluginKey.getState(state));
  const start = collaborative
    ? updateCollaborativePosition(current.start, transaction, state)
    : null;
  const end = collaborative ? updateCollaborativePosition(current.end, transaction, state) : null;
  const a = transaction.mapping.mapResult(anchor.from, 1);
  const b = transaction.mapping.mapResult(anchor.to, -1);
  const remote = collaborative && isChangeOrigin(transaction);
  let from = remote ? (start?.position.position ?? a.pos) : a.pos;
  let to = remote ? (end?.position.position ?? b.pos) : b.pos;
  // Reordering a whole block deletes/reinserts it; stable block identity retains
  // an internal text range even though the ordinary StepMap reports deletion.
  if (!collaborative && anchor.blockId && a.deleted && b.deleted) {
    const before = transaction.before;
    let oldPosition: number | undefined;
    before.descendants((node, pos) => {
      if (node.attrs.folioBlockId === anchor.blockId) oldPosition = pos;
    });
    const moved = blocks.get(anchor.blockId);
    if (
      moved &&
      oldPosition !== undefined &&
      transaction.doc.nodeAt(moved.from)?.eq(before.nodeAt(oldPosition)!)
    ) {
      from = moved.from + anchor.from - oldPosition;
      to = moved.from + anchor.to - oldPosition;
    }
  }
  const next = { ...anchor, from, to, orphaned: Boolean(anchor.orphaned) || from >= to };
  const result = record(next, state);
  if (start && end) {
    result.start = start.position;
    result.end = end.position;
    result.start.position = result.anchor.from;
    result.end.position = result.anchor.to;
  }
  return result;
}
type PendingChange =
  | { type: "track"; id: string; anchor: FolioCommentAnchor }
  | { type: "complete" | "cancel"; id: string };

function build(
  store: FolioCommentStore,
  state: EditorState,
  previous?: FolioCommentsState,
  transaction?: Transaction,
): FolioCommentsState {
  const threads = store.getSnapshot();
  const anchors = new Map<string, MappedCommentAnchor>();
  const pending = new Map(previous?.pending);
  const decorations: Decoration[] = [];
  const previousThreads = new Map(previous?.threads.map((thread) => [thread.id, thread]));
  const blocks = new Map<string, { from: number; to: number }>();
  if (threads.length || pending.size)
    state.doc.descendants((node, pos) => {
      if (typeof node.attrs.folioBlockId === "string")
        blocks.set(node.attrs.folioBlockId, { from: pos, to: pos + node.nodeSize });
    });
  if (transaction?.docChanged)
    for (const [id, entry] of pending)
      pending.set(id, { ...entry, mapped: mapRecord(entry.mapped, transaction, state, blocks) });
  const change = transaction?.getMeta(folioCommentsPluginKey) as PendingChange | true | undefined;
  if (change && change !== true) {
    if (change.type === "track")
      pending.set(change.id, { mapped: record(change.anchor, state), complete: false });
    else if (change.type === "cancel") pending.delete(change.id);
    else {
      const entry = pending.get(change.id);
      if (entry) pending.set(change.id, { ...entry, complete: true });
    }
  }
  const ids = new Set(threads.map((thread) => thread.id));
  pruneAnchorWrites(store, ids);
  for (const thread of threads) {
    const old = previous?.anchors.get(thread.id);
    const source = previousThreads.get(thread.id);
    const unchanged =
      old &&
      source &&
      (equalFolioCommentAnchors(source.anchor, thread.anchor) ||
        isLocalAnchorWrite(store, thread.id, thread.anchor));
    const creating = pending.get(thread.id);
    const mapped =
      creating?.mapped ??
      (unchanged
        ? transaction?.docChanged
          ? mapRecord(old, transaction, state, blocks)
          : old
        : record(thread.anchor, state));
    anchors.set(thread.id, mapped);
    if (creating?.complete) pending.delete(thread.id);
    if (thread.resolved || mapped.anchor.orphaned) continue;
    const attributes = {
      class: "folio-comment-highlight",
      "data-folio-comment-id": thread.id,
      style: "background-color:var(--folio-comment-highlight, #fef08a88);",
    };
    const { from, to, kind } = mapped.anchor;
    if (kind === "block") {
      const node = state.doc.nodeAt(from);
      if (node && from + node.nodeSize === to)
        decorations.push(Decoration.node(from, to, attributes));
    } else decorations.push(Decoration.inline(from, to, attributes));
  }
  return { threads, anchors, pending, decorations: DecorationSet.create(state.doc, decorations) };
}

/** Track the selection before an asynchronous store publishes the new thread. */
export function trackPendingComment(editor: Editor, id: string, anchor: FolioCommentAnchor) {
  let last = record(anchor, editor.state);
  const installed = Boolean(folioCommentsPluginKey.getState(editor.state));
  const update = ({ transaction }: { transaction: Transaction }) => {
    if (installed) {
      const current = folioCommentsPluginKey.getState(editor.state);
      last = current?.pending.get(id)?.mapped ?? current?.anchors.get(id) ?? last;
    } else if (transaction.docChanged) {
      const blocks = new Map<string, { from: number; to: number }>();
      editor.state.doc.descendants((node, pos) => {
        if (typeof node.attrs.folioBlockId === "string")
          blocks.set(node.attrs.folioBlockId, { from: pos, to: pos + node.nodeSize });
      });
      last = mapRecord(last, transaction, editor.state, blocks);
    }
  };
  editor.on("transaction", update);
  if (installed)
    editor.view.dispatch(
      editor.state.tr.setMeta(folioCommentsPluginKey, {
        type: "track",
        id,
        anchor,
      } satisfies PendingChange),
    );
  return (complete: boolean) => {
    editor.off("transaction", update);
    if (!editor.isDestroyed && installed)
      editor.view.dispatch(
        editor.state.tr.setMeta(folioCommentsPluginKey, {
          type: complete ? "complete" : "cancel",
          id,
        } satisfies PendingChange),
      );
    return last.anchor;
  };
}

export function createFolioCommentsExtension(
  options: Pick<FolioCommentsOptions, "store" | "onError">,
) {
  const { store } = options;
  return Extension.create({
    name: "folioComments",
    addProseMirrorPlugins() {
      return [
        new Plugin<FolioCommentsState>({
          key: folioCommentsPluginKey,
          state: {
            init: (_config, state) => build(store, state),
            apply: (transaction, current, _old, state) =>
              transaction.docChanged || transaction.getMeta(folioCommentsPluginKey)
                ? build(store, state, current, transaction)
                : current,
          },
          props: {
            decorations: (state) => folioCommentsPluginKey.getState(state)?.decorations ?? null,
          },
          view: (view) => {
            let disposed = false;
            let pending = false;
            let revision = 0;
            const report = (cause: unknown) => {
              if (!disposed)
                options.onError?.(cause instanceof Error ? cause : new Error(String(cause)));
            };
            const unsubscribe = store.subscribe(() => {
              if (disposed || pending) return;
              pending = true;
              queueMicrotask(() => {
                pending = false;
                if (!disposed && !view.isDestroyed)
                  view.dispatch(view.state.tr.setMeta(folioCommentsPluginKey, true));
              });
            });
            return {
              update: () => {
                const version = ++revision;
                const state = folioCommentsPluginKey.getState(view.state);
                if (!state || !store.updateAnchor) return;
                const changes = state.threads.flatMap((thread) => {
                  const anchor = state.anchors.get(thread.id)?.anchor;
                  return anchor &&
                    !state.pending.has(thread.id) &&
                    !equalFolioCommentAnchors(thread.anchor, anchor)
                    ? [{ id: thread.id, anchor }]
                    : [];
                });
                if (!changes.length) return;
                queueMicrotask(() => {
                  if (disposed || version !== revision) return;
                  for (const change of changes)
                    queueAnchorWrite(store, change.id, change.anchor, report);
                });
              },
              destroy: () => {
                disposed = true;
                unsubscribe();
              },
            };
          },
        }),
      ];
    },
  });
}
