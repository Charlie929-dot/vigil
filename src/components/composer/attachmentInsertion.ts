// Adapted from T3 Code 1c9911bd, packages/client-runtime/src/composerEditor (MIT, see LICENSE.txt).
import type { Editor, EditorEvents } from "@tiptap/core";
import { Selection, type EditorState } from "@tiptap/pm/state";
import { markAsClipboardEdit } from "./undoGrouping";
import type { InlineItem } from "../InlineAttachmentEditor";

// Plain paragraphs have no Markdown delimiters. Use ProseMirror positions directly
// for T3's leadingBoundary and inlineContextReferenceReplacement rules.
export function leadingBoundary(previous: string) {
  return previous && !/\s$/.test(previous) ? " " : "";
}

export function inlineContextReferenceReplacement(
  state: EditorState, from: number, to: number, references: ReadonlyArray<InlineItem>,
) {
  const { doc, schema } = state;
  const nodeType = schema.nodes["composer-context-reference"];
  const before = doc.resolve(from).nodeBefore;
  const after = doc.resolve(to).nodeAfter;
  const content = references.flatMap(item => [
    nodeType.create({ item }),
    schema.text(" "),
  ]);
  if (before && leadingBoundary(before.text ?? "\uFFFC")) content.unshift(schema.text(" "));
  const replaceEnd = after?.text?.startsWith(" ") ? to + 1 : to;
  const tr = state.tr.replaceWith(from, replaceEnd, content);
  const end = tr.mapping.map(replaceEnd, 1);
  if (state.selection.from === from && state.selection.to === to) {
    tr.setSelection(Selection.near(tr.doc.resolve(end), -1)).scrollIntoView();
  }
  return { tr, end };
}

const INSERTION_ORDER_META = "composerAttachmentInsertionOrder";
let nextInsertionOrder = 0;

export function captureComposerAttachmentInsertion(editor: Editor, readDraftKey: () => string) {
  const order = nextInsertionOrder++;
  const draftKey = readDraftKey();
  let { from, to } = editor.state.selection;
  let lost = false;
  let doc = editor.state.doc;
  // VIGIL replaces the entire editor state on a draft switch. Never remap into another draft.
  const followDraft = (current: typeof doc) => readDraftKey() === draftKey && current.eq(doc);
  const track = ({ transaction, appendedTransactions }: EditorEvents["transaction"]) => {
    for (const tr of [transaction, ...appendedTransactions]) {
      if (!followDraft(tr.before)) continue;
      doc = tr.doc;
      // Stay before text typed at the paste point, but after an earlier capture's references.
      const insertion: { order: number; from: number; end: number } | undefined =
        tr.getMeta(INSERTION_ORDER_META);
      const followsEarlier = insertion !== undefined && insertion.order < order;
      const start = tr.mapping.mapResult(from, followsEarlier ? 1 : -1);
      const end = tr.mapping.mapResult(to, followsEarlier ? 1 : -1);
      // Replacing the following space maps its start left regardless of association.
      if (followsEarlier && from === to && from === insertion.from) {
        from = to = insertion.end;
        continue;
      }
      // A replacement spanning the paste point (such as a controlled setContent) leaves no
      // position to keep, so the caller falls back to the current caret.
      lost ||= start.deletedAcross || end.deletedAcross;
      from = start.pos;
      to = start.deletedAfter || end.deletedBefore ? from : end.pos;
    }
  };
  editor.on("transaction", track);
  const dispose = () => {
    editor.off("transaction", track);
  };
  return {
    insert: (references: ReadonlyArray<InlineItem>): boolean => {
      dispose();
      if (editor.isDestroyed || !followDraft(editor.state.doc)) return false;
      if (lost || references.length === 0) return false;
      const { tr, end } = inlineContextReferenceReplacement(editor.state, from, to, references);
      editor.view.dispatch(
        markAsClipboardEdit(tr, "paste").setMeta(INSERTION_ORDER_META, {
          order,
          from,
          end,
        }),
      );
      return true;
    },
    dispose,
  };
}

export type ComposerAttachmentInsertion = ReturnType<typeof captureComposerAttachmentInsertion>;
