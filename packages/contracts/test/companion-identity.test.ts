import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPANION_IDENTITY,
  companionDefaultPersonaEn,
  companionName,
  companionPreviewGreeting,
  companionPrimaryWakePhrase,
  companionWakePhrasesText,
} from "../src/companion-identity.js";

test("companion identity provides single source of truth without legacy LOOI persona leaks", () => {
  assert.equal(COMPANION_IDENTITY.zhName, "小嘀");
  assert.equal(COMPANION_IDENTITY.enName, "XiaoDi");
  assert.equal(companionName("zh-CN"), "小嘀");
  assert.equal(companionName("en-US"), "XiaoDi");
  assert.equal(companionPrimaryWakePhrase("zh-CN"), "小嘀小嘀");
  assert.equal(companionPrimaryWakePhrase("en-US"), "XiaoDi XiaoDi");

  const greetingZh = companionPreviewGreeting("zh-CN");
  const greetingEn = companionPreviewGreeting("en-US");
  const personaEn = companionDefaultPersonaEn();
  const phrasesZh = companionWakePhrasesText("zh-CN");

  assert.match(greetingZh, /小嘀/);
  assert.match(greetingEn, /XiaoDi/);
  assert.match(personaEn, /XiaoDi/);
  assert.match(phrasesZh, /小嘀小嘀/);
  assert.doesNotMatch(greetingZh, /LOOI/i);
  assert.doesNotMatch(greetingEn, /LOOI/i);
  assert.doesNotMatch(personaEn, /LOOI/i);

  // Supports custom identity injection cleanly without hardcoding
  const custom = {
    ...COMPANION_IDENTITY,
    zhName: "小团",
    enName: "Tuan",
    primaryWakePhraseZh: "小团小团",
    primaryWakePhraseEn: "Tuan Tuan",
  };
  assert.equal(companionName("zh-CN", custom), "小团");
  assert.equal(companionName("en-US", custom), "Tuan");
  assert.match(companionPreviewGreeting("en-US", custom), /Hi, I am Tuan\./);
});
