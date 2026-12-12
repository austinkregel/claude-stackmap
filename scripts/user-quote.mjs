/**
 * Finds the user's own words in a session transcript, for plan_resolve_task: a task may be marked
 * not_needed, wont_deliver or already_done only on the user's say-so, and this is what checks it.
 *
 * Two record shapes hold a message the user sent (captured from Claude Code 2.1.345):
 *   - `type: "user"` with `origin.kind: "human"`; `message.content` is a string or an array of blocks;
 *   - `type: "attachment"` with `attachment.type: "queued_command"` and `attachment.origin.kind:
 *     "human"`, for a message sent while Claude was working; the text is in `attachment.prompt`.
 * Only that explicit mark counts. A record with no origin may be a prompt no person typed (a session
 * started from a suggestion has none), and tool results, which is where question-dialog answers are
 * recorded, notifications and other agents' messages are marked differently or not at all.
 *
 * A message can also hold text its sender didn't type: pasted text, system reminders, and the editor
 * selection or terminal output Claude Code attaches. A quote is never looked for there.
 *
 * Not a hook: it never reads a payload and is imported by plan-identity.mjs. Dependency-free.
 */
import { readTranscript, TranscriptError } from "./agent-transcript.mjs";

const HUMAN = "human";
// Claude Code wraps a paste as <pasted_content id="X">…</pasted_content id="X">, X four hex digits.
// A block with no end takes the rest of the text: leaving typed words out is the safe mistake here.
const NOT_TYPED = /<pasted_content id="([^"]*)">[\s\S]*?(?:<\/pasted_content id="\1">|$)|<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;
// Attached by the editor as a text block of its own.
const ATTACHED_BLOCK = /^\s*(?:<ide_selection>[\s\S]*<\/ide_selection>|<terminal name="[\s\S]*<\/terminal>)\s*$/;

/** The content of a message the user sent, or undefined when the record isn't one. */
function humanContent(record) {
  if (record?.isSidechain === true) return undefined;
  if (record?.type === "user" && record.origin?.kind === HUMAN) return record.message?.content ?? null;
  const a = record?.type === "attachment" ? record.attachment : undefined;
  if (a?.type === "queued_command" && a.origin?.kind === HUMAN) return a.prompt ?? null;
  return undefined;
}

/** The runs of text the user typed in a message, with everything they didn't type cut out. */
function typedText(content, where) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) throw new TranscriptError(`${where} is a message from the user with unreadable content`);
  return blocks.filter((b) => b?.type === "text").flatMap(({ text }) => {
    if (typeof text !== "string") throw new TranscriptError(`${where} is a message from the user with a text block that has no text`);
    if (ATTACHED_BLOCK.test(text)) return [];
    const runs = [];
    let from = 0;
    for (const m of text.matchAll(NOT_TYPED)) {
      runs.push(text.slice(from, m.index));
      from = m.index + m[0].length;
    }
    return [...runs, text.slice(from)];
  });
}

const WORD = /[\p{L}\p{N}_]/u;

/** Whether `quote` is in `text` as written, without starting or ending inside a word ("no" isn't in "now"). */
function quotes(text, quote) {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    const cutsWord = (a, b) => a !== undefined && b !== undefined && WORD.test(a) && WORD.test(b);
    if (!cutsWord(text[at - 1], quote[0]) && !cutsWord(quote.at(-1), text[end])) return true;
  }
  return false;
}

/**
 * Look for `quote` in what the user typed in this session. Returns `{ uuid, messages }`: the uuid of
 * the most recent message containing it (user decision), or null, and how many messages were searched.
 * Throws TranscriptError when the transcript can't be read in full.
 */
export function findUserQuote(transcriptPath, quote) {
  if (typeof quote !== "string" || quote.trim() === "") throw new TypeError("quote: expected non-empty text");
  let uuid = null;
  let messages = 0;
  for (const { record, line } of readTranscript(transcriptPath).records) {
    const content = humanContent(record);
    if (content === undefined) continue;
    const where = `line ${line} of ${transcriptPath}`;
    messages++;
    if (!typedText(content, where).some((text) => quotes(text, quote))) continue;
    if (typeof record.uuid !== "string" || record.uuid === "") throw new TranscriptError(`${where} is a message from the user with no uuid`);
    uuid = record.uuid;
  }
  return { uuid, messages };
}
