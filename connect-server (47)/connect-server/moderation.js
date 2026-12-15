"use strict";
// Эта часть собирается автоматически из public/index.html (между MOD-START и MOD-END).
/* MOD-START */
  /* ---------- модерация: мат и объявления о продаже ----------
     Списки можно править: слова проверяются по началу слова, поэтому «небо» или «хлеб» не срабатывают. */
  var MOD_RU = ["хуй", "хуя", "хуе", "хую", "хуил", "пизд", "пздц", "ебат", "ебал", "ебан", "ебну", "ебуч", "ебет", "ебеш", "ебош", "ебыр", "ебло", "ебла", "ебли",
    "блят", "бляд", "сука", "суки", "суке", "суку", "сукой", "сучк", "сучар", "сучье", "мудак", "мудил", "мудозв", "мудач", "пидор", "пидар", "пидр", "педик",
    "залуп", "гандон", "гондон", "шлюх", "ублюд", "долбоеб", "далбоеб", "еблан", "уеба", "уебо", "уебк", "заеб", "наеб", "объеб", "выеб", "съеб", "отъеб", "поеб", "проеб", "разъеб", "разеб", "доеб", "приеб",
    "нахуй", "нахуя", "нахуе", "похуй", "похуя", "похуе", "нихуй", "нихуя", "нихуе", "охуе", "охуи", "охуя", "дохуя", "дохуй", "захуя", "расхуя", "схуя"];
  var MOD_RU_EXACT = ["бля", "хули", "хуле", "еб", "ебу", "ебут", "ебя", "пзд"];
  var MOD_LAT = ["fuck", "fuk", "shit", "bitch", "cunt", "asshole", "dickhead", "nigg", "blyat", "blyad", "pizd", "pidor", "pidar", "pidr", "zalup", "gandon", "gondon",
    "mudak", "mudil", "ebat", "eban", "yebat", "yeban", "xuy", "xui", "nahuy", "nahui", "pohuy", "pohui", "nihuya", "huyn", "huev", "huyev", "suka"];
  var MOD_LAT_EXACT = ["blya", "xuj", "huj"];
  var MOD_SALE = [
    /(^|[^а-я])(продам|продаю|продаем|продается|продаются|продаете|продажа|продажу|продажи|продаже)(?![а-я])/,
    /(^|[^а-я])на\s+продаж/,
    /(^|[^а-я])(реализую|в\s+наличии|заказывайте|покупайте|оптом|торг\s+уместен|торг\s+есть)(?![а-я])/,
    /(^|[^а-я])(цена|стоимость)[^\n]{0,30}\d/,
    /(^|[^а-я])(отдам|отдаю|отдаем)\s+за\s+\d/,
    /(^|[^a-z])(for\s+sale|selling|buy\s+now|i\s+sell|we\s+sell)(?![a-z])/
  ];
  var MOD_LOOK = { a: "а", c: "с", e: "е", h: "н", k: "к", m: "м", o: "о", p: "р", t: "т", x: "х", y: "у" };
  function modVariants(tok) {
    var out = [tok], lat = /[a-z]/.test(tok), cyr = /[а-я]/.test(tok), dig = /[0-9]/.test(tok);
    if ((lat && cyr) || (dig && (lat || cyr))) {
      var base = tok.replace(/0/g, "о").replace(/3/g, "з").replace(/6/g, "б");
      if (lat) ["в", "б"].forEach(function (bv) { out.push(base.replace(/[a-z]/g, function (ch) { return ch === "b" ? bv : (MOD_LOOK[ch] || ch); })); });
      else out.push(base);
    }
    return out.concat(out.map(function (v) { return v.replace(/(.)\1+/g, "$1"); }));
  }
  function modWordHit(w) {
    var i, list, exact;
    if (/^[а-я]+$/.test(w)) { list = MOD_RU; exact = MOD_RU_EXACT; }
    else if (/^[a-z]+$/.test(w)) { list = MOD_LAT; exact = MOD_LAT_EXACT; }
    else return false;
    if (exact.indexOf(w) >= 0) return true;
    for (i = 0; i < list.length; i++) if (w.indexOf(list[i]) === 0) return true;
    return false;
  }
  /* Возвращает "profanity", "sale" или "" (нарушений нет). */
  function modCheck(text) {
    var t = String(text || "").toLowerCase().replace(/ё/g, "е");
    var toks = t.match(/[a-zа-я0-9]+/g) || [], cand = toks.slice(), run = "", i, k, vs;
    toks.concat([""]).forEach(function (w) {
      if (w.length === 1 && /[a-zа-я]/.test(w)) run += w;
      else { if (run.length >= 3) cand.push(run); run = ""; }
    });
    for (i = 0; i + 1 < toks.length; i++) if (toks[i].length <= 2) cand.push(toks[i] + toks[i + 1]);
    for (i = 0; i < cand.length; i++) {
      vs = modVariants(cand[i]);
      for (k = 0; k < vs.length; k++) if (modWordHit(vs[k])) return "profanity";
    }
    for (i = 0; i < MOD_SALE.length; i++) if (MOD_SALE[i].test(t)) return "sale";
    return "";
  }
  function modWhy(kind) { return kind === "sale" ? "продавать вещи и рекламировать товары нельзя." : "нецензурная лексика запрещена."; }
  function modHidden(kind) { return kind === "sale" ? "Сообщение скрыто: продажа вещей" : "Сообщение скрыто: нецензурная лексика"; }
  /* MOD-END */
module.exports = { modCheck: modCheck };
