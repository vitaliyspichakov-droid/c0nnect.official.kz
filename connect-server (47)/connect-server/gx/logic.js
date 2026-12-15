  /* GXL-BEGIN  (чистая логика четырёх игр: без DOM, проверяется отдельными тестами) */
  function gxRng(seed) {
    var a = seed | 0;
    return function () { a = (a + 0x6D2B79F5) | 0; var t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function gxShuffle(arr, seed) {
    var r = gxRng(seed);
    for (var i = arr.length - 1; i > 0; i--) { var j = Math.floor(r() * (i + 1)), t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
    return arr;
  }

  /* ===== шашки (русские): ходят по тёмным клеткам, бить обязательно, дамка летающая ===== */
  var CHK_D = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  function chkNew() {
    var b = [], i, r, c;
    for (i = 0; i < 64; i++) b.push("");
    for (r = 0; r < 8; r++) for (c = 0; c < 8; c++) if ((r + c) % 2 === 1) { if (r < 3) b[r * 8 + c] = "b"; else if (r > 4) b[r * 8 + c] = "w"; }
    return { b: b, turn: 0, cont: -1, dead: [], quiet: 0, win: null };
  }
  function chkOwn(p, side) { return !!p && (side === 0 ? p === "w" || p === "W" : p === "b" || p === "B"); }
  function chkJumpsFrom(x, i, side, bd, nf) {
    var b = bd || x.b, p = b[i], king = p === "W" || p === "B", r = (i / 8) | 0, c = i % 8, raw = [];
    CHK_D.forEach(function (d) {
      var rr = r + d[0], cc = c + d[1];
      if (king) while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && !b[rr * 8 + cc]) { rr += d[0]; cc += d[1]; }
      if (rr < 0 || rr > 7 || cc < 0 || cc > 7) return;
      var ci = rr * 8 + cc, q = b[ci];
      if (!q || chkOwn(q, side) || x.dead.indexOf(ci) >= 0) return;
      var lr = rr + d[0], lc = cc + d[1];
      while (lr >= 0 && lr < 8 && lc >= 0 && lc < 8 && !b[lr * 8 + lc]) { raw.push({ f: i, t: lr * 8 + lc, cap: ci }); if (!king) break; lr += d[0]; lc += d[1]; }
    });
    if (nf || !king || raw.length < 2) return raw;
    var out = [], seen = {};
    raw.forEach(function (m) {
      if (seen[m.cap]) return; seen[m.cap] = 1;
      var grp = raw.filter(function (z) { return z.cap === m.cap; });
      var cont = grp.filter(function (z) {
        var b2 = b.slice(); b2[z.f] = ""; b2[z.t] = p;
        return chkJumpsFrom({ b: b2, dead: x.dead.concat([z.cap]) }, z.t, side, b2, true).length > 0;
      });
      out = out.concat(cont.length ? cont : grp);
    });
    return out;
  }
  function chkSimple(x, i, side) {
    var b = x.b, p = b[i], king = p === "W" || p === "B", r = (i / 8) | 0, c = i % 8, out = [];
    CHK_D.forEach(function (d) {
      if (!king && d[0] !== (side === 0 ? -1 : 1)) return;
      var rr = r + d[0], cc = c + d[1];
      while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && !b[rr * 8 + cc]) { out.push({ f: i, t: rr * 8 + cc }); if (!king) break; rr += d[0]; cc += d[1]; }
    });
    return out;
  }
  function chkLegal(x, side) {
    if (x.cont >= 0) return chkJumpsFrom(x, x.cont, side);
    var j = [], s = [], i;
    for (i = 0; i < 64; i++) if (chkOwn(x.b[i], side)) j = j.concat(chkJumpsFrom(x, i, side));
    if (j.length) return j;
    for (i = 0; i < 64; i++) if (chkOwn(x.b[i], side)) s = s.concat(chkSimple(x, i, side));
    return s;
  }
  function chkApply(x, side, f, t) {
    if (x.win !== null || x.turn !== side) return false;
    var mv = chkLegal(x, side).filter(function (m) { return m.f === f && m.t === t; })[0];
    if (!mv) return false;
    var p = x.b[f], tr = (t / 8) | 0;
    x.b[f] = ""; x.b[t] = p;
    if (p === "w" && tr === 0) x.b[t] = "W";
    if (p === "b" && tr === 7) x.b[t] = "B";
    if (mv.cap !== undefined) {
      x.dead.push(mv.cap); x.quiet = 0;
      if (chkJumpsFrom(x, t, side).length) { x.cont = t; return true; }
      x.dead.forEach(function (i) { x.b[i] = ""; }); x.dead = []; x.cont = -1;
    } else if (p === "w" || p === "b") x.quiet = 0; else x.quiet++;
    x.turn = 1 - side;
    if (!chkLegal(x, x.turn).length) x.win = side; else if (x.quiet >= 30) x.win = "d";
    return true;
  }

  /* ===== шахматы: полные правила (рокировка, взятие на проходе, превращение, мат/пат/повторы/50 ходов) ===== */
  var CH_N = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  var CH_K = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  function chSide(p) { return p === p.toUpperCase() ? 0 : 1; }
  function chKey(x) { return x.b.join(",") + x.turn + x.cs + x.ep; }
  function chFromFen(fen) {
    var p = fen.split(" "), b = [];
    p[0].split("/").forEach(function (row) { for (var k = 0; k < row.length; k++) { var ch = row[k]; if (/\d/.test(ch)) for (var n = 0; n < +ch; n++) b.push(""); else b.push(ch); } });
    var ep = -1; if (p[3] && p[3] !== "-") ep = (8 - +p[3][1]) * 8 + (p[3].charCodeAt(0) - 97);
    var x = { b: b, turn: p[1] === "w" ? 0 : 1, cs: p[2] === "-" ? "" : p[2], ep: ep, hm: +p[4] || 0, win: null, hist: [], last: null };
    x.hist.push(chKey(x)); return x;
  }
  function chNew() { return chFromFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"); }
  function chAtt(b, sq, by) {
    var r = (sq / 8) | 0, c = sq % 8, i, k, rr, cc, q;
    var P = by ? "p" : "P", N = by ? "n" : "N", K = by ? "k" : "K", B = by ? "b" : "B", R = by ? "r" : "R", Q = by ? "q" : "Q";
    var pr = by ? r - 1 : r + 1;
    for (k = -1; k <= 1; k += 2) { cc = c + k; if (pr >= 0 && pr < 8 && cc >= 0 && cc < 8 && b[pr * 8 + cc] === P) return true; }
    for (i = 0; i < 8; i++) { rr = r + CH_N[i][0]; cc = c + CH_N[i][1]; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === N) return true; }
    for (i = 0; i < 8; i++) { rr = r + CH_K[i][0]; cc = c + CH_K[i][1]; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === K) return true; }
    for (i = 0; i < 8; i++) {
      var d = CH_K[i], diag = d[0] !== 0 && d[1] !== 0; rr = r + d[0]; cc = c + d[1];
      while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { q = b[rr * 8 + cc]; if (q) { if (q === Q || q === (diag ? B : R)) return true; break; } rr += d[0]; cc += d[1]; }
    }
    return false;
  }
  function chPseudo(x, side) {
    var b = x.b, out = [], i;
    for (i = 0; i < 64; i++) {
      var p = b[i]; if (!p || chSide(p) !== side) continue;
      var t = p.toUpperCase(), r = (i / 8) | 0, c = i % 8, rr, cc, k, q, d;
      if (t === "P") {
        var dir = side ? 1 : -1, start = side ? 1 : 6, last = side ? 7 : 0;
        var add = function (f, to) { if (((to / 8) | 0) === last) ["q", "r", "b", "n"].forEach(function (pp) { out.push({ f: f, t: to, p: pp }); }); else out.push({ f: f, t: to }); };
        rr = r + dir;
        if (rr >= 0 && rr < 8 && !b[rr * 8 + c]) { add(i, rr * 8 + c); if (r === start && !b[(r + 2 * dir) * 8 + c]) out.push({ f: i, t: (r + 2 * dir) * 8 + c, dp: 1 }); }
        for (k = -1; k <= 1; k += 2) {
          cc = c + k; if (cc < 0 || cc > 7 || rr < 0 || rr > 7) continue;
          q = b[rr * 8 + cc];
          if (q && chSide(q) !== side) add(i, rr * 8 + cc); else if (!q && rr * 8 + cc === x.ep) out.push({ f: i, t: rr * 8 + cc, ep: 1 });
        }
      } else if (t === "N" || t === "K") {
        var list = t === "N" ? CH_N : CH_K;
        for (k = 0; k < 8; k++) { rr = r + list[k][0]; cc = c + list[k][1]; if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue; q = b[rr * 8 + cc]; if (!q || chSide(q) !== side) out.push({ f: i, t: rr * 8 + cc }); }
        if (t === "K") {
          if (side === 0 && i === 60) {
            if (x.cs.indexOf("K") >= 0 && !b[61] && !b[62] && b[63] === "R" && !chAtt(b, 60, 1) && !chAtt(b, 61, 1) && !chAtt(b, 62, 1)) out.push({ f: 60, t: 62, cs: 1 });
            if (x.cs.indexOf("Q") >= 0 && !b[59] && !b[58] && !b[57] && b[56] === "R" && !chAtt(b, 60, 1) && !chAtt(b, 59, 1) && !chAtt(b, 58, 1)) out.push({ f: 60, t: 58, cs: 1 });
          }
          if (side === 1 && i === 4) {
            if (x.cs.indexOf("k") >= 0 && !b[5] && !b[6] && b[7] === "r" && !chAtt(b, 4, 0) && !chAtt(b, 5, 0) && !chAtt(b, 6, 0)) out.push({ f: 4, t: 6, cs: 1 });
            if (x.cs.indexOf("q") >= 0 && !b[3] && !b[2] && !b[1] && b[0] === "r" && !chAtt(b, 4, 0) && !chAtt(b, 3, 0) && !chAtt(b, 2, 0)) out.push({ f: 4, t: 2, cs: 1 });
          }
        }
      } else {
        for (k = 0; k < 8; k++) {
          d = CH_K[k]; var diag = d[0] !== 0 && d[1] !== 0;
          if (t === "B" && !diag || t === "R" && diag) continue;
          rr = r + d[0]; cc = c + d[1];
          while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { q = b[rr * 8 + cc]; if (!q) out.push({ f: i, t: rr * 8 + cc }); else { if (chSide(q) !== side) out.push({ f: i, t: rr * 8 + cc }); break; } rr += d[0]; cc += d[1]; }
        }
      }
    }
    return out;
  }
  function chMake(x, mv) {
    var b = x.b.slice(), p = b[mv.f], side = chSide(p), cs = x.cs, ep = -1, hm = x.hm + 1;
    if (b[mv.t] || p.toUpperCase() === "P") hm = 0;
    b[mv.t] = p; b[mv.f] = "";
    if (mv.ep) b[mv.t + (side ? -8 : 8)] = "";
    if (mv.dp) ep = (mv.f + mv.t) / 2;
    if (mv.p) b[mv.t] = side ? mv.p : mv.p.toUpperCase();
    if (mv.cs) { if (mv.t === 62) { b[61] = "R"; b[63] = ""; } else if (mv.t === 58) { b[59] = "R"; b[56] = ""; } else if (mv.t === 6) { b[5] = "r"; b[7] = ""; } else { b[3] = "r"; b[0] = ""; } }
    if (p === "K") cs = cs.replace("K", "").replace("Q", "");
    if (p === "k") cs = cs.replace("k", "").replace("q", "");
    [[56, "Q"], [63, "K"], [0, "q"], [7, "k"]].forEach(function (z) { if (mv.f === z[0] || mv.t === z[0]) cs = cs.replace(z[1], ""); });
    return { b: b, turn: 1 - side, cs: cs, ep: ep, hm: hm, win: null, hist: x.hist, last: { f: mv.f, t: mv.t } };
  }
  function chLegal(x) {
    var side = x.turn;
    return chPseudo(x, side).filter(function (mv) { var y = chMake(x, mv); return !chAtt(y.b, y.b.indexOf(side ? "k" : "K"), 1 - side); });
  }
  function chInCheck(x) { return chAtt(x.b, x.b.indexOf(x.turn ? "k" : "K"), 1 - x.turn); }
  function chInsufficient(b) {
    var rest = [], i; for (i = 0; i < 64; i++) if (b[i] && b[i].toUpperCase() !== "K") rest.push(b[i].toUpperCase());
    return rest.length === 0 || (rest.length === 1 && (rest[0] === "N" || rest[0] === "B"));
  }
  function chStep(x, f, t, pr) {
    if (x.win !== null) return null;
    var mv = chLegal(x).filter(function (m) { return m.f === f && m.t === t && (m.p || "") === (pr || ""); })[0];
    if (!mv) return null;
    var side = x.turn, y = chMake(x, mv);
    y.hist = x.hist.concat([chKey(y)]);
    if (!chLegal(y).length) y.win = chInCheck(y) ? side : "d";
    else if (y.hm >= 100 || chInsufficient(y.b)) y.win = "d";
    else { var key = y.hist[y.hist.length - 1], n = 0; y.hist.forEach(function (k) { if (k === key) n++; }); if (n >= 3) y.win = "d"; }
    return y;
  }

  /* ===== дурак (подкидной, 36 карт, 1 на 1) ===== */
  function duSuit(c) { return (c / 9) | 0; }
  function duRank(c) { return c % 9; }
  function duNew(seed) {
    var deck = [], i, h = [[], []];
    for (i = 0; i < 36; i++) deck.push(i);
    gxShuffle(deck, seed);
    for (i = 0; i < 6; i++) { h[0].push(deck.pop()); h[1].push(deck.pop()); }
    var ts = duSuit(deck[0]), low = [99, 99];
    [0, 1].forEach(function (s) { h[s].forEach(function (c) { if (duSuit(c) === ts) low[s] = Math.min(low[s], duRank(c)); }); });
    var att = low[1] < low[0] ? 1 : 0;
    return { deck: deck, hand: h, ts: ts, table: [], att: att, taking: false, cap: Math.min(6, h[1 - att].length), win: null };
  }
  function duBeats(x, a, d) {
    var sa = duSuit(a), sd = duSuit(d);
    if (sa === sd) return duRank(d) > duRank(a);
    return sd === x.ts && sa !== x.ts;
  }
  function duOpen(x) { var n = 0; x.table.forEach(function (p) { if (p.d === null) n++; }); return n; }
  function duWho(x) { return x.taking ? x.att : duOpen(x) ? 1 - x.att : x.att; }
  function duCanAdd(x, c) {
    if (x.table.length >= x.cap) return false;
    if (!x.table.length) return true;
    if (!x.taking && x.hand[1 - x.att].length < duOpen(x) + 1) return false;
    return x.table.some(function (p) { return duRank(p.a) === duRank(c) || (p.d !== null && duRank(p.d) === duRank(c)); });
  }
  function duLegal(x, side) {
    var acts = [];
    if (x.win !== null || duWho(x) !== side) return acts;
    if (side === x.att) {
      x.hand[side].forEach(function (c) { if (duCanAdd(x, c)) acts.push({ a: "atk", c: c }); });
      if (x.taking) acts.push({ a: "done" }); else if (x.table.length) acts.push({ a: "pass" });
    } else {
      x.table.forEach(function (p, i) { if (p.d === null) x.hand[side].forEach(function (c) { if (duBeats(x, p.a, c)) acts.push({ a: "def", c: c, i: i }); }); });
      acts.push({ a: "take" });
    }
    return acts;
  }
  function duRefill(x) {
    [x.att, 1 - x.att].forEach(function (s) { while (x.deck.length && x.hand[s].length < 6) x.hand[s].push(x.deck.pop()); });
  }
  function duEnd(x, swap) {
    if (swap) x.att = 1 - x.att;
    x.cap = Math.min(6, x.hand[1 - x.att].length);
    if (!x.deck.length) {
      var e0 = !x.hand[0].length, e1 = !x.hand[1].length;
      if (e0 && e1) x.win = "d"; else if (e0) x.win = 0; else if (e1) x.win = 1;
    }
  }
  function duAuto(x) {
    for (var g = 0; g < 4 && x.win === null; g++) {
      var acts = duLegal(x, duWho(x));
      if (x.taking && acts.length === 1 && acts[0].a === "done") duApply(x, x.att, { a: "done" });
      else if (!x.taking && x.table.length && !duOpen(x) && acts.length === 1 && acts[0].a === "pass") duApply(x, x.att, { a: "pass" });
      else break;
    }
  }
  function duApply(x, side, act, noAuto) {
    var ok = duLegal(x, side).some(function (m) { return m.a === act.a && m.c === act.c && m.i === act.i; });
    if (!ok) return false;
    var h = x.hand[side], def = 1 - x.att;
    if (act.a === "atk") { h.splice(h.indexOf(act.c), 1); x.table.push({ a: act.c, d: null }); }
    else if (act.a === "def") { h.splice(h.indexOf(act.c), 1); x.table[act.i].d = act.c; }
    else if (act.a === "take") x.taking = true;
    else if (act.a === "done") { x.table.forEach(function (p) { x.hand[def].push(p.a); if (p.d !== null) x.hand[def].push(p.d); }); x.table = []; x.taking = false; duRefill(x); duEnd(x, false); }
    else if (act.a === "pass") { x.table = []; duRefill(x); duEnd(x, true); }
    if (!noAuto) duAuto(x);
    return true;
  }

  /* ===== UNO (108 карт, 1 на 1: «пропуск» и «разворот» пропускают ход соперника) ===== */
  function unCard(id) {
    if (id >= 104) return { c: 4, v: 14 };
    if (id >= 100) return { c: 4, v: 13 };
    var c = (id / 25) | 0, j = id % 25, v;
    if (j === 0) v = 0; else if (j <= 18) v = 1 + ((j - 1) >> 1); else v = 10 + ((j - 19) >> 1);
    return { c: c, v: v };
  }
  function unNew(seed) {
    var d = [], i, h = [[], []];
    for (i = 0; i < 108; i++) d.push(i);
    gxShuffle(d, seed);
    for (i = 0; i < 7; i++) { h[0].push(d.pop()); h[1].push(d.pop()); }
    var k = d.length - 1; while (unCard(d[k]).v > 9) k--;
    var top = d.splice(k, 1)[0];
    return { deck: d, disc: [top], hand: h, turn: 0, col: unCard(top).c, drawn: -1, win: null, rs: 0, seed: seed };
  }
  function unPlayable(x, id) {
    var cd = unCard(id); if (cd.c === 4) return true;
    return cd.c === x.col || cd.v === unCard(x.disc[x.disc.length - 1]).v;
  }
  function unDraw(x) {
    if (!x.deck.length && x.disc.length > 1) { var top = x.disc.pop(); x.deck = gxShuffle(x.disc, x.seed + 977 * (++x.rs)); x.disc = [top]; }
    return x.deck.length ? x.deck.pop() : -1;
  }
  function unLegal(x, side) {
    var acts = [];
    if (x.win !== null || x.turn !== side) return acts;
    var seen = {};
    if (x.drawn >= 0) {
      var cd = unCard(x.drawn);
      if (cd.c === 4) for (var k = 0; k < 4; k++) acts.push({ a: "play", c: x.drawn, k: k }); else acts.push({ a: "play", c: x.drawn });
      acts.push({ a: "keep" });
      return acts;
    }
    x.hand[side].forEach(function (id) {
      if (!unPlayable(x, id)) return;
      var c2 = unCard(id);
      if (c2.c === 4) for (var k2 = 0; k2 < 4; k2++) acts.push({ a: "play", c: id, k: k2 }); else acts.push({ a: "play", c: id });
    });
    acts.push({ a: "draw" });
    return acts;
  }
  function unApply(x, side, act) {
    var ok = unLegal(x, side).some(function (m) { return m.a === act.a && m.c === act.c && m.k === act.k; });
    if (!ok) return false;
    var h = x.hand[side], opp = 1 - side, i;
    if (act.a === "play") {
      h.splice(h.indexOf(act.c), 1); x.disc.push(act.c); x.drawn = -1;
      var cd = unCard(act.c); x.col = cd.c === 4 ? act.k : cd.c;
      if (!h.length) { x.win = side; return true; }
      if (cd.v === 10 || cd.v === 11) x.turn = side;
      else if (cd.v === 12) { for (i = 0; i < 2; i++) { var a = unDraw(x); if (a >= 0) x.hand[opp].push(a); } x.turn = side; }
      else if (cd.v === 14) { for (i = 0; i < 4; i++) { var b = unDraw(x); if (b >= 0) x.hand[opp].push(b); } x.turn = side; }
      else x.turn = opp;
    } else if (act.a === "draw") {
      var id = unDraw(x);
      if (id < 0) x.turn = opp;
      else { h.push(id); if (unPlayable(x, id)) x.drawn = id; else x.turn = opp; }
    } else { x.drawn = -1; x.turn = opp; }
    return true;
  }
  /* GXL-END */
