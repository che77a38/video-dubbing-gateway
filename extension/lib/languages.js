// The language table the settings page offers.
//
// This lives in one place on purpose. The settings page, the overlay and the
// dubbing pipeline all have to agree on what a language is called, and the
// display name is what ends up in the instruction to the translation model --
// a locale string such as "zh-CN" is for the interface, not for the model.
//
// The table is keyed by plain language code. Region variants ("zh-CN",
// "zh-TW", "en-US") are resolved through the prefix fallback, so every
// language benefits from it and none has to be listed twice.
//
// Loaded before anything that needs it, so both the content script and the
// background service worker see the same list.
(function (global) {
  if (global.LumeoLanguages?.__loaded) return;

  // The first block is the one the settings page shows under "popular".
  const LANGUAGES = [
    ["vi", "越南语 (Tiếng Việt)"],
    ["en", "英语 (English)"],
    ["ja", "日语 (日本語)"],
    ["ko", "韩语 (한국어)"],
    ["zh", "中文 (中文)"],
    ["es", "西班牙语 (Español)"],
    ["fr", "法语 (Français)"],
    ["de", "德语 (Deutsch)"],
    ["ar", "阿拉伯语 (العربية)"],
    ["bn", "孟加拉语 (বাংলা)"],
    ["cs", "捷克语 (Čeština)"],
    ["da", "丹麦语 (Dansk)"],
    ["nl", "荷兰语 (Nederlands)"],
    ["fi", "芬兰语 (Suomi)"],
    ["el", "希腊语 (Ελληνικά)"],
    ["he", "希伯来语 (עברית)"],
    ["hi", "印地语 (हिन्दी)"],
    ["hu", "匈牙利语 (Magyar)"],
    ["id", "印尼语 (Bahasa Indonesia)"],
    ["it", "意大利语 (Italiano)"],
    ["ms", "马来语 (Bahasa Melayu)"],
    ["no", "挪威语 (Norsk)"],
    ["fa", "波斯语 (فارسی)"],
    ["pl", "波兰语 (Polski)"],
    ["pt", "葡萄牙语 (Português)"],
    ["ro", "罗马尼亚语 (Română)"],
    ["ru", "俄语 (Русский)"],
    ["sv", "瑞典语 (Svenska)"],
    ["th", "泰语 (ไทย)"],
    ["tr", "土耳其语 (Türkçe)"],
    ["uk", "乌克兰语 (Українська)"],
    ["ur", "乌尔都语 (اردو)"],
  ];

  const LANG_NAME = Object.fromEntries(LANGUAGES);

  // A region variant falls back to its language: "zh-CN" -> "zh".
  const LANG_NAME_BY_PREFIX = Object.fromEntries(
    LANGUAGES.map(([code, name]) => [code.split("-")[0], name]),
  );

  // The name to use in an instruction to the model. An unknown code is
  // returned as it is, which is still a better instruction than nothing.
  function nameFor(code) {
    const key = String(code || "").trim();
    if (!key) return "";
    return LANG_NAME[key] || LANG_NAME_BY_PREFIX[key.split("-")[0]] || key;
  }

  // The lookup is done by key, so the map has to answer for the region
  // variants too. A Proxy keeps it in step with the table above.
  const LANG_NAME_LOOKUP = new Proxy(LANG_NAME, {
    get(target, prop) {
      if (typeof prop !== "string") return target[prop];
      return target[prop] ?? LANG_NAME_BY_PREFIX[prop.split("-")[0]];
    },
  });

  global.LumeoLanguages = {
    __loaded: true,
    LANGUAGES,
    LANG_NAME,
    nameFor,
    // For code lookups. Use nameFor() when the code is already in hand.
    byCode: LANG_NAME_LOOKUP,
  };
})(globalThis);
