// The single internal reply for a clock tick on which there is nothing to say. It settles the
// journal turn and any waiting clock, but is not a message to the owner. Keep this exact: old
// journal readers must be able to recognise the whole reply, never a prefix of real prose.
export const QUIET_REPLY = '[teneral: no reply]';
export const ROUND_LIMIT_REPLY = '[round limit reached; waiting for the next stimulus]';
// What ends a turn that went on in calls that do nothing (brain/loop.ts). Shown: unlike a quiet tick, nothing settled it.
export const NO_OP_REPLY = '[stopped: only calls that do nothing; waiting for the next stimulus]';
// What ends a turn whose request stopped changing (brain/loop.ts): the agent was not being shown its own last steps. Shown, for the owner to see.
export const SAME_REQUEST_REPLY = '[stopped: the request stopped changing, so my last steps were not being shown to me; waiting for the next stimulus]';
// What ends a turn whose reply the provider's output limit cut twice inside a tool call (brain/loop.ts). Half a call
// is never run, and a reply that holds one is owed for ever: this closes it, and says what to do otherwise.
export const CUT_CALL_REPLY = '[not from the model] The reply was cut off by the provider\'s output limit, twice, inside a tool call too long for one reply. Nothing of that call was run. '
  + 'What is too long for one call has to be done in several smaller ones: a file written in parts, a command split in steps.';
// What stands in the place of a reply when the model gave none, twice, to someone who is owed words (brain/loop.ts).
export const EMPTY_REPLY = '[not from the model] The model gave an empty reply twice: no words and no tool call. What it did before that, if anything, stands above. Say it again, or in other words.';
export const quietReply = (text: string): boolean => {
  const rest = text.trim();
  if (rest === '') return false;
  // A model occasionally repeats the marker. It is still only an internal reply, never prose to
  // show; a marker next to any other words does not make the rest of the reply disappear.
  const markers = [QUIET_REPLY, ROUND_LIMIT_REPLY];
  let at = 0;
  while (at < rest.length) {
    const marker = markers.find(mark => rest.startsWith(mark, at));
    if (marker === undefined) return false;
    at += marker.length;
    while (at < rest.length && /\s/.test(rest[at]!)) at += 1;
  }
  return true;
};
/**
 * What stands before the marker when a reply ends with it on a line of its own, and null when it
 * does not end so. A model often says why it stays quiet and then signs off with the marker: the
 * marker is the answer, and the words before it are its reasons, not a message to anyone.
 * The marker first and prose after it is a reply, as above.
 */
export const quietEnd = (text: string): string | null => {
  const rest = text.trim();
  if (!rest.endsWith(QUIET_REPLY)) return null;
  const before = rest.slice(0, rest.length - QUIET_REPLY.length);
  if (before !== '' && !before.endsWith('\n')) return null;
  return before.trim();
};

/** How a reply the provider did not let finish is marked, in its own text: every reader of the journal knows it by this. */
export const CUT_MARK = '[this reply was cut off by the provider:';
/** The reasons that mean the output limit, after which a reply is continued: the one of chat-completions and the one of Responses. */
const LIMIT_REASONS = ['length', 'max_output_tokens'];

/**
 * Why a reply is not whole, or null when it is: the output limit, a filter, whatever the provider
 * named. A request that asks for an answer in a form (a memory, a look ahead, a verdict) keeps
 * nothing of such a reply: half an answer read as a whole one would be kept for good.
 */
export function cutReason(reply: { text: string; cutOff?: boolean }): string | null {
  const at = reply.text.lastIndexOf(CUT_MARK);
  if (at === -1) return reply.cutOff === true ? 'length' : null;
  return reply.text.slice(at + CUT_MARK.length).replace(/\]\s*$/, '').trim() || 'no reason given';
}

/** Whether a journaled reply's text ends as one the output limit stopped: the kind that is continued once. */
export function stoppedAtLimit(text: string): boolean {
  const rest = text.trimEnd();
  return LIMIT_REASONS.some((reason) => rest.endsWith(`${CUT_MARK} ${reason}]`));
}

/**
 * What is wrong with a reply the provider did not let finish, or null when it is whole. The output
 * limit or a filter may stop an answer in the middle; it still has a title and an outcome, and read
 * as a memory it would be half of one, with the provider's mark in it, kept for good.
 */
export function unfinished(reply: { text: string; cutOff?: boolean }): { problem: string } | null {
  const why = cutReason(reply);
  return why === null ? null : { problem: `the provider cut the reply off before it was whole (${why})` };
}

/**
 * A reply as its owner is shown it: without the marks at the end of a line. A reply in the terminal names what it puts to the owner
 * by marks at its end, the day's report by `R` and the day (brain/agenda.ts): they are the body's to read, and the journal keeps them.
 * A mark in the middle of a sentence is the agent's own wording and stays. On 17 Dec 2026 an owner read `I7346330d I6f40c325` and
 * `R20261217` at the ends of two paragraphs of a report.
 */
const MARKS_AT_END = /[ \t]*(?:[(\[`]?(?<![0-9A-Za-z])(?:[A-Z][0-9a-f]{8}|R\d{8})(?![0-9A-Za-z])[)\]`]?[ \t,;.]*)+$/gm;
export const withoutMarks = (text: string): string => text.replace(MARKS_AT_END, '').replace(/\n{3,}/g, '\n\n').trim();
