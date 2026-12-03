import type { FolioCommentAnchor, FolioCommentStore } from "./types";
import { equalFolioCommentAnchors } from "./store";

type Write = { anchor: FolioCommentAnchor; report: (cause: unknown) => void };
interface Queue {
  running: boolean;
  active?: FolioCommentAnchor;
  acknowledged?: FolioCommentAnchor;
  pending?: Write;
}
const queues = new WeakMap<FolioCommentStore, Map<string, Queue>>();

/** Recognize our acknowledgements without treating a stale response as a remote edit. */
export function isLocalAnchorWrite(
  store: FolioCommentStore,
  id: string,
  anchor: FolioCommentAnchor,
) {
  const queue = queues.get(store)?.get(id);
  return Boolean(
    queue &&
    (queue.acknowledged === anchor ||
      (queue.active && equalFolioCommentAnchors(queue.active, anchor))),
  );
}
export function pruneAnchorWrites(store: FolioCommentStore, ids: Set<string>) {
  const entries = queues.get(store);
  if (!entries) return;
  for (const [id, queue] of entries) if (!queue.running && !ids.has(id)) entries.delete(id);
}
/** One in-flight write per store/thread; edits coalesce to the latest mapped range. */
export function queueAnchorWrite(
  store: FolioCommentStore,
  id: string,
  anchor: FolioCommentAnchor,
  report: (cause: unknown) => void,
): void {
  if (!store.updateAnchor) return;
  let entries = queues.get(store);
  if (!entries) queues.set(store, (entries = new Map()));
  let queue = entries.get(id);
  if (!queue) entries.set(id, (queue = { running: false }));
  queue.pending = { anchor: { ...anchor }, report };
  if (queue.running) return;
  queue.running = true;
  const target = queue;
  void (async () => {
    try {
      while (target.pending) {
        const write = target.pending;
        target.pending = undefined;
        const thread = store.getSnapshot().find((entry) => entry.id === id);
        if (!thread || equalFolioCommentAnchors(thread.anchor, write.anchor)) continue;
        target.active = write.anchor;
        try {
          await store.updateAnchor!(id, write.anchor);
          const saved = store.getSnapshot().find((entry) => entry.id === id)?.anchor;
          if (saved && equalFolioCommentAnchors(saved, write.anchor)) target.acknowledged = saved;
        } catch (cause) {
          try {
            write.report(cause);
          } catch {
            /* Diagnostics must not reject the queue. */
          }
        } finally {
          target.active = undefined;
        }
      }
    } finally {
      target.running = false;
      if (!store.getSnapshot().some((entry) => entry.id === id)) entries!.delete(id);
    }
  })();
}
