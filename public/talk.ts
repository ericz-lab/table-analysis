/**
 * The one way in to the AI is ai-space's "New conversation" over the app, a conversation with the app's
 * agent beside this page (`/_space/talk.js`, added by index.html). The page only says what is open (ids and
 * titles, never a text: the agent reads that with scripts/cli.ts), opens a conversation about one finding, and reads
 * its data again after an answer. On the app's own port and in an older ai-space there is no `spaceTalk`:
 * all of it does nothing then, and what carries `.talk-only` stays hidden.
 */
export type TalkItem = { kind: string; id: string | number; title: string; open?: boolean } & Record<string, string | number | boolean | undefined>;
export type TalkContext = { summary: string; items?: TalkItem[]; view?: { name?: string; filter?: string; count?: number }; more?: number };
type SpaceTalk = {
  context?(c: TalkContext | null): void;
  compose?(input: { text?: string; selection?: string }): void;
  onAnswer?(fn: () => void): () => void;
};
declare global { interface Window { spaceTalk?: SpaceTalk } }

/** ai-space keeps at most this many items; the rest is counted. */
const MAX_ITEMS = 20;
let read: () => TalkContext | null = () => null;
let sent: string | undefined;
let queued = false;

function send() {
  queued = false;
  if (!window.spaceTalk?.context) return;
  const c = read();
  if (c?.items && c.items.length > MAX_ITEMS) { c.more = (c.more ?? 0) + c.items.length - MAX_ITEMS; c.items = c.items.slice(0, MAX_ITEMS); }
  const now = JSON.stringify(c);
  if (now === sent) return;
  sent = now;
  window.spaceTalk.context(c);
}

/** What is on screen may have changed: told once per task, and only when it is something else. */
export function tellTalk() {
  if (queued) return;
  queued = true;
  queueMicrotask(send);
}

export const canTalk = () => typeof window.spaceTalk?.compose === "function";
/** A new conversation about what is open, with these words in its box, not sent. */
export function talkAbout(text: string, selection = "") {
  send();
  window.spaceTalk?.compose?.({ text, ...(selection ? { selection } : {}) });
}

/** Wires the page once: `context` reads what is open, `answered` reads the data again. */
export function startTalk(context: () => TalkContext | null, answered: () => void) {
  read = context;
  let wired = false;
  const ready = () => {
    if (wired || !window.spaceTalk) return;
    wired = true;
    document.documentElement.toggleAttribute("data-talk", canTalk());
    window.spaceTalk.onAnswer?.(answered);
    tellTalk();
  };
  // index.html fires this when the script has loaded, which may be before or after this module runs.
  addEventListener("space-talk", ready);
  ready();
}
