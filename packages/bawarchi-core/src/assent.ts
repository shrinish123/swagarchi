/**
 * Deciding what counts as a human saying yes.
 *
 * This is the narrowest and most consequential piece of parsing in the product.
 * A false positive here places an order nobody asked for. So the rule is:
 * **anything not clearly affirmative is not consent.** Ambiguity is a no.
 *
 * A button tap is unambiguous and always preferred. Free text exists because
 * people type "yes" instead of tapping, and refusing that would be obtuse.
 */

export type Assent =
  | { kind: 'affirmative'; via: 'button' | 'text'; evidence: string }
  | { kind: 'negative'; via: 'button' | 'text'; evidence: string }
  /** Neither. The caller must ask again rather than guess. */
  | { kind: 'unclear'; evidence: string };

/** Button payloads. Unambiguous by construction, so they get their own path. */
export const CONFIRM_BUTTON_ID = 'bawarchi_confirm';
export const REJECT_BUTTON_ID = 'bawarchi_reject';

/**
 * Phrases that mean yes on their own.
 *
 * Deliberately short. Every entry is something a person would only send in
 * answer to "shall I order this?" — nothing here could plausibly appear in a
 * message that means something else.
 */
const AFFIRMATIVE = [
  'yes',
  'y',
  'yep',
  'yeah',
  'yup',
  'ya',
  'ok',
  'okay',
  'k',
  'sure',
  'confirm',
  'confirmed',
  'go ahead',
  'go for it',
  'do it',
  'place it',
  'place the order',
  'order it',
  'send it',
  'please do',
  'haan',
  'haan ji',
  'ha',
  'thik hai',
  'theek hai',
  'kar do',
  'order kar do',
];

const NEGATIVE = [
  'no',
  'n',
  'nope',
  'nah',
  'cancel',
  'stop',
  'dont',
  "don't",
  'do not',
  'not now',
  'no thanks',
  'no thank you',
  'later',
  'skip',
  'nahi',
  'nahin',
  'rehne do',
  'mat karo',
];

/**
 * Words that flip or undercut an otherwise affirmative message. "yes but make
 * it two" is not consent to the cart as proposed — it is a change request, and
 * treating it as yes would order the wrong thing.
 */
const QUALIFIERS = [
  'but',
  'except',
  'instead',
  'change',
  'make it',
  'add',
  'remove',
  'without',
  'actually',
  'wait',
  'hold on',
  'maybe',
  'probably',
  'think',
  'if',
];

function normalise(text: string): string {
  return text
    .toLowerCase()
    .trim()
    // Strip trailing punctuation and emoji so "yes!" and "yes 👍" still count.
    .replace(/[\p{P}\p{S}\p{Emoji_Presentation}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Classify a button payload. Anything we do not recognise is unclear — a
 * button id we did not mint must never be treated as consent.
 */
export function readButton(buttonId: string): Assent {
  if (buttonId === CONFIRM_BUTTON_ID) {
    return { kind: 'affirmative', via: 'button', evidence: buttonId };
  }
  if (buttonId === REJECT_BUTTON_ID) {
    return { kind: 'negative', via: 'button', evidence: buttonId };
  }
  return { kind: 'unclear', evidence: buttonId };
}

/**
 * Classify free text.
 *
 * Only a message that is *entirely* an affirmation counts. "yes" is consent;
 * "yes but hold the onions" is not, because the thing being consented to has
 * changed. When in doubt this returns `unclear`, and the caller asks again.
 */
export function readText(text: string): Assent {
  const normalised = normalise(text);
  if (normalised.length === 0) return { kind: 'unclear', evidence: text };

  // Negatives win outright — never let "no thanks" resolve to yes because it
  // happens to contain a token that appears in some affirmative phrase.
  if (NEGATIVE.includes(normalised)) {
    return { kind: 'negative', via: 'text', evidence: text };
  }
  for (const phrase of NEGATIVE) {
    if (normalised.startsWith(`${phrase} `)) {
      return { kind: 'negative', via: 'text', evidence: text };
    }
  }

  if (AFFIRMATIVE.includes(normalised)) {
    return { kind: 'affirmative', via: 'text', evidence: text };
  }

  // Beyond an exact match we accept only a short affirmative opener with no
  // qualifier — "yes please", "ok go ahead". Anything longer is a sentence
  // that happens to start with yes, and we do not gamble on those.
  const words = normalised.split(' ');
  if (words.length <= 3 && !QUALIFIERS.some((q) => normalised.includes(q))) {
    const opener = words[0]!;
    const politeTail = words.slice(1).every((w) => ['please', 'pls', 'plz', 'ji', 'now'].includes(w));
    if (AFFIRMATIVE.includes(opener) && politeTail) {
      return { kind: 'affirmative', via: 'text', evidence: text };
    }
  }

  return { kind: 'unclear', evidence: text };
}

/** True only for an unambiguous yes. Everything else, including doubt, is false. */
export function isAffirmative(assent: Assent): boolean {
  return assent.kind === 'affirmative';
}
