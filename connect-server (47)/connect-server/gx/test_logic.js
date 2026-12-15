const fs=require("fs"), vm=require("vm");
const src=fs.readFileSync(__dirname+"/logic.js","utf8");
const ctx={Math,console}; vm.createContext(ctx); vm.runInContext(src+"\n;this.E={chNew,chFromFen,chLegal,chMake,chStep,chInCheck,chkNew,chkLegal,chkApply,chkJumpsFrom,duNew,duLegal,duApply,unNew,unLegal,unApply,unCard,gxShuffle,gxRng};",ctx);
const E=ctx.E; let fail=0; const ok=(n,c)=>{ if(!c){fail++;} console.log((c?"ok   ":"FAIL ")+n); };
// --- шахматы: perft
function perft(x,d){ if(d===0) return 1; const L=E.chLegal(x); if(d===1) return L.length; let n=0; for(const m of L) n+=perft(E.chMake(x,m),d-1); return n; }
const S=E.chNew();
ok("chess start perft1=20",perft(S,1)===20); ok("perft2=400",perft(S,2)===400); ok("perft3=8902",perft(S,3)===8902); ok("perft4=197281",perft(S,4)===197281);
const K=E.chFromFen("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1");
ok("kiwipete 48",perft(K,1)===48); ok("kiwipete 2039",perft(K,2)===2039); ok("kiwipete 97862",perft(K,3)===97862);
const P3=E.chFromFen("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1");
ok("pos3 14",perft(P3,1)===14); ok("pos3 191",perft(P3,2)===191); ok("pos3 2812",perft(P3,3)===2812); ok("pos3 43238",perft(P3,4)===43238);
const P4=E.chFromFen("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1");
ok("pos4 6",perft(P4,1)===6); ok("pos4 264",perft(P4,2)===264); ok("pos4 9467",perft(P4,3)===9467);
const P5=E.chFromFen("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8");
ok("pos5 44",perft(P5,1)===44); ok("pos5 1486",perft(P5,2)===1486); ok("pos5 62379",perft(P5,3)===62379);
// мат дурака
let x=S; for(const [f,t] of [[53,45],[12,28],[54,38],[3,39]]){ x=E.chStep(x,f,t); if(!x) break; }
ok("fool's mate detected (black wins)", x && x.win===1);
// неправильный ход отвергается
ok("illegal move rejected", E.chStep(S,52,20)===null && E.chStep(S,52,36)!==null);
// --- шашки
let c=E.chkNew(); ok("checkers: 7 opening moves", E.chkLegal(c,0).length===7);
c=E.chkNew(); c.b=c.b.map(()=>""); c.b[5*8+2]="w"; c.b[4*8+3]="b"; c.b[1*8+6]="b"; // белая на 42, чёрная на 35, бить обязательно
let L=E.chkLegal(c,0); ok("mandatory capture", L.length===1 && L[0].cap===35 && L[0].t===28);
c=E.chkNew(); c.b=c.b.map(()=>""); c.b[7*8+0]="W"; c.b[4*8+3]="b"; c.b[2*8+5]="b"; c.b[0*8+7]="b";
L=E.chkLegal(c,0); ok("flying king captures at distance", L.some(m=>m.cap===35));
// мультивзятие: белая бьёт две подряд
c=E.chkNew(); c.b=c.b.map(()=>""); c.b[7*8+0]="w"; c.b[6*8+1]="b"; c.b[4*8+3]="b"; c.b[0*8+7]="b";
ok("first jump", E.chkApply(c,0,56,42)); ok("must continue with same piece (cont)", c.cont===42 && c.turn===0);
ok("only continuing piece may move", E.chkLegal(c,0).every(m=>m.f===42)); ok("second jump", E.chkApply(c,0,42,28) && c.b[49]==="" && c.b[35]===""); 
// проигрыш без шашек
c=E.chkNew(); c.b=c.b.map(()=>""); c.b[5*8+2]="w"; c.b[4*8+3]="b"; ok("jump", E.chkApply(c,0,42,28)); ok("black has no pieces => white wins", c.win===0);
// превращение
c=E.chkNew(); c.b=c.b.map(()=>""); c.b[1*8+2]="w"; c.b[7*8+0]="b"; ok("promote", E.chkApply(c,0,10,3)&&c.b[3]==="W");
// случайные партии
function rnd(seed){ return E.gxRng(seed); }
let games=0, ended=0, maxLen=0;
for(let s=1;s<=60;s++){ const r=rnd(s); let x=E.chkNew(), n=0; while(x.win===null && n<2000){ const L=E.chkLegal(x,x.turn); if(!L.length){ break;} const m=L[Math.floor(r()*L.length)]; if(!E.chkApply(x,x.turn,m.f,m.t)){ fail++; console.log("FAIL chk apply"); break;} n++; } games++; if(x.win!==null) ended++; maxLen=Math.max(maxLen,n); }
ok("checkers random games terminate ("+ended+"/"+games+", max "+maxLen+" steps)", ended===games);
ended=0; maxLen=0;
for(let s=1;s<=40;s++){ const r=rnd(100+s); let x=E.chNew(), n=0; while(x.win===null && n<600){ const L=E.chLegal(x); const m=L[Math.floor(r()*L.length)]; x=E.chStep(x,m.f,m.t,m.p); if(!x){fail++;console.log("FAIL chess step");break;} n++; } if(x&&x.win!==null) ended++; maxLen=Math.max(maxLen,n); }
ok("chess random games terminate ("+ended+"/40, max "+maxLen+" plies)", ended===40);
// --- дурак
ended=0; let bad=0, wins=[0,0,0];
for(let s=1;s<=300;s++){ const r=rnd(500+s); let x=E.duNew(s*7919), n=0;
  const total=()=>x.deck.length+x.hand[0].length+x.hand[1].length+x.table.reduce((a,p)=>a+1+(p.d!==null?1:0),0);
  let gone=0;
  while(x.win===null && n<3000){ const who=x.taking?x.att:(x.table.some(p=>p.d===null)?1-x.att:x.att); const L=E.duLegal(x,who); if(!L.length){bad++;break;} const a=L[Math.floor(r()*L.length)]; if(!E.duApply(x,who,a)){bad++;break;} n++; if(x.table.length===0 && !x.taking){} }
  if(x.win!==null){ ended++; wins[x.win==="d"?2:x.win]++; } }
ok("durak random games finish without errors ("+ended+"/300, wins "+wins+", bad "+bad+")", ended===300 && bad===0);
// сохранение карт: 36
{ const x=E.duNew(42); const all=[...x.deck,...x.hand[0],...x.hand[1]]; ok("durak 36 unique cards", new Set(all).size===36 && all.length===36); ok("durak 6 cards each", x.hand[0].length===6&&x.hand[1].length===6); }
// --- UNO
ended=0; bad=0; wins=[0,0];
for(let s=1;s<=300;s++){ const r=rnd(900+s); let x=E.unNew(s*104729), n=0;
  while(x.win===null && n<20000){ const L=E.unLegal(x,x.turn); if(!L.length){bad++;break;} const pl=L.filter(a=>a.a==="play"); const a=(pl.length&&r()<0.85)?pl[Math.floor(r()*pl.length)]:L[Math.floor(r()*L.length)]; if(!E.unApply(x,x.turn,a)){bad++;break;} n++;
    const tot=x.deck.length+x.disc.length+x.hand[0].length+x.hand[1].length; if(tot!==108){bad++;break;} }
  if(x.win!==null){ended++; wins[x.win]++;} }
ok("uno random games finish, cards conserved ("+ended+"/300, wins "+wins+", bad "+bad+")", ended===300 && bad===0);
{ const x=E.unNew(5); ok("uno start card is a number", E.unCard(x.disc[0]).v<=9 && x.hand[0].length===7); const cnt={}; for(let i=0;i<108;i++){const k=JSON.stringify(E.unCard(i)); cnt[k]=(cnt[k]||0)+1;} ok("uno deck composition", cnt['{"c":0,"v":0}']===1 && cnt['{"c":1,"v":7}']===2 && cnt['{"c":2,"v":12}']===2 && cnt['{"c":4,"v":13}']===4 && cnt['{"c":4,"v":14}']===4 && Object.keys(cnt).length===4*13+2); }
console.log(fail?("FAILED: "+fail):"ALL OK"); process.exit(fail?1:0);
