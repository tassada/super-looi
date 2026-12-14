/**
 * Single source of truth for the AI companion's persona identity and wake phrases.
 *
 * Keeping character identity separate from hardware dock identifiers (e.g. LOOI BLE
 * chassis) and technical tool/API names lets rebranding or future user customization
 * change one place without leaking stale names into prompts, protocols, or UI copy.
 */

export type CompanionLocale = "zh-CN" | "en-US";

export interface CompanionIdentity {
  /** Primary Chinese character/display name (e.g. "小嘀"). */
  readonly zhName: string;
  /** Primary English character/display name (e.g. "XiaoDi"). */
  readonly enName: string;
  /** Brand / product family name (e.g. "Deepano"). */
  readonly brandName: string;
  /** Concise primary Chinese wake phrase shown in compact UI hints. */
  readonly primaryWakePhraseZh: string;
  /** Concise primary English wake phrase shown in compact UI hints. */
  readonly primaryWakePhraseEn: string;
  /** All recognized Chinese / mixed wake phrases. */
  readonly wakePhrasesZh: readonly string[];
  /** All recognized English wake phrases shown in English UI hints. */
  readonly wakePhrasesEn: readonly string[];
}

export const COMPANION_IDENTITY: CompanionIdentity = Object.freeze({
  zhName: "小嘀",
  enName: "XiaoDi",
  brandName: "Deepano",
  primaryWakePhraseZh: "小嘀小嘀",
  primaryWakePhraseEn: "XiaoDi XiaoDi",
  wakePhrasesZh: Object.freeze([
    "小嘀小嘀",
    "小嘀你好",
    "你好小嘀",
    "小嘀同学",
    "小嘀在吗",
    "Hey 小嘀",
    "Hi 小嘀",
  ]),
  wakePhrasesEn: Object.freeze(["XiaoDi XiaoDi", "Hi XiaoDi", "Hey XiaoDi"]),
});

/** Returns the companion's display and spoken name for the given locale. */
export function companionName(
  locale: CompanionLocale = "zh-CN",
  identity: CompanionIdentity = COMPANION_IDENTITY,
): string {
  return locale === "en-US" ? identity.enName : identity.zhName;
}

/** Returns the primary concise wake phrase for the given locale. */
export function companionPrimaryWakePhrase(
  locale: CompanionLocale = "zh-CN",
  identity: CompanionIdentity = COMPANION_IDENTITY,
): string {
  return locale === "en-US"
    ? identity.primaryWakePhraseEn
    : identity.primaryWakePhraseZh;
}

/** Formats the recognized wake phrases list for prompts or help text. */
export function companionWakePhrasesText(
  locale: CompanionLocale = "zh-CN",
  identity: CompanionIdentity = COMPANION_IDENTITY,
): string {
  if (locale === "en-US") {
    return identity.wakePhrasesEn.map((p) => `"${p}"`).join(", ");
  }
  return identity.wakePhrasesZh.map((p) => `「${p}」`).join("");
}

/** Default voice preview greeting line for the given locale. */
export function companionPreviewGreeting(
  locale: CompanionLocale = "zh-CN",
  identity: CompanionIdentity = COMPANION_IDENTITY,
): string {
  return locale === "en-US"
    ? `Hi, I am ${identity.enName}. Let's start chatting.`
    : `你好，我是${identity.zhName}。我们可以开始聊天了。`;
}

/** Concise English persona intro used by realtime/subagent protocol defaults. */
export function companionDefaultPersonaEn(
  identity: CompanionIdentity = COMPANION_IDENTITY,
): string {
  return `You are ${identity.enName}, a playful, warm, and capable desktop robot companion by ${identity.brandName}.`;
}
