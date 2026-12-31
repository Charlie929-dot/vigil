// Adapted from T3 Code 1c9911bd (MIT, see LICENSE.txt).
import type { EditorView } from '@tiptap/pm/view';
import { Slice } from '@tiptap/pm/model';
import { markAsClipboardEdit } from './undoGrouping';

const COMPOSER_CONTEXT_CLIPBOARD_MIME = "web application/x-t3-context-fragment+json";
type ComposerContextClipboardFragment = { version: 1; token: string };
const MAX_FRAGMENT_CHARS = 256;

export function encodeComposerContextFragment(
  fragment: ComposerContextClipboardFragment,
): string | null {
  const encoded = JSON.stringify(fragment);
  return encoded.length <= MAX_FRAGMENT_CHARS ? encoded : null;
}

const HTML_WRAPPER_SLACK_CHARS = 4096;

export function encodeComposerContextClipboardHtml(
  text: string,
  fragment: string,
  html?: string,
): string {
  if (html !== undefined)
    return `<div data-t3-context-fragment="${encodeURIComponent(fragment)}">${html}</div>`;
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<pre data-t3-context-fragment="${encodeURIComponent(fragment)}">${escaped}</pre>`;
}

export function decodeComposerContextClipboardHtml(
  html: string | null | undefined,
): ComposerContextClipboardFragment | null {
  // Percent encoding can expand each UTF-16 code unit to nine characters.
  if (!html || html.length > MAX_FRAGMENT_CHARS * 9 + HTML_WRAPPER_SLACK_CHARS) return null;
  // `encodeURIComponent` leaves `'` as is, so each quote style must end only at its own quote.
  const match = /data-t3-context-fragment=(?:"([^"]+)"|'([^']+)')/.exec(html);
  const encoded = match?.[1] ?? match?.[2];
  if (!encoded) return null;
  try {
    return decodeComposerContextFragment(decodeURIComponent(encoded));
  } catch {
    return null;
  }
}

export function decodeComposerContextFragment(
  raw: string | null | undefined,
): ComposerContextClipboardFragment | null {
  if (!raw || raw.length > MAX_FRAGMENT_CHARS) return null;
  try {
    const value = JSON.parse(raw);
    return value?.version === 1 && typeof value.token === "string" ? value : null;
  } catch {
    return null;
  }
}

// Clipboard HTML is untrusted. Resolve only a token from this renderer and session,
// never a file path, serialized File object or attachment ID supplied by a webpage.
let held: { token: string; text: string; slice: Slice; scope: object; goal?: string } | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

export function copyContext(view: EditorView, event: ClipboardEvent, scope: object, goal?: string) {
  const { selection, doc } = view.state;
  const cut = event.type === 'cut';
  const data = event.clipboardData;
  if (!data || selection.empty || (cut && !view.editable)) return false;
  let hasReference = false;
  let saved = false;
  let unsupported = false;
  const text = doc.textBetween(selection.from, selection.to, '\n', node => {
    const item = node.attrs.item;
    if (!item) return '';
    hasReference = true;
    saved ||= !!item.kind;
    unsupported ||= !!item.nativeClipboard;
    return item.name;
  });
  if (!hasReference) return false;
  event.preventDefault();
  data.setData('text/plain', text);
  if (unsupported || (saved && !goal)) return true;
  const token = crypto.randomUUID();
  const fragment = encodeComposerContextFragment({ version: 1, token })!;
  data.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
  data.setData('text/html', encodeComposerContextClipboardHtml(text, fragment));
  held = { token, text, slice: selection.content(), scope, goal: saved ? goal : undefined };
  clearTimeout(expiry);
  expiry = setTimeout(() => { held = undefined; }, 5 * 60_000);
  if (cut) view.dispatch(markAsClipboardEdit(view.state.tr.deleteSelection(), 'cut').scrollIntoView());
  return true;
}

export function pasteContext(view: EditorView, data: DataTransfer, scope: object, goal?: string) {
  const fragment = decodeComposerContextFragment(data.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
    ?? decodeComposerContextClipboardHtml(data.getData('text/html'));
  if (!held || !fragment || held.token !== fragment.token || held.scope !== scope ||
      (held.goal && held.goal !== goal) || data.getData('text/plain').replace(/\r\n?/g, '\n') !== held.text) return false;
  // Each Tiptap instance owns its own node types. Rebind the trusted in-memory
  // slice to the destination schema while preserving the original File objects.
  const slice = Slice.fromJSON(view.state.schema, held.slice.toJSON());
  const tr = view.state.tr.replaceSelection(slice);
  if (tr.selection.$from.nodeBefore?.type.name === 'composer-context-reference' &&
      !tr.selection.$from.nodeAfter?.text?.startsWith(' ')) tr.insertText(' ');
  view.dispatch(markAsClipboardEdit(tr, 'paste').scrollIntoView());
  return true;
}
