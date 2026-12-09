// GitHub Actions에서 5분마다 실행: 시세와 뉴스를 가져와 data.json 으로 저장합니다.
// 가져올 목록은 index.html 의 CONFIG 를 그대로 읽어 쓰므로, 종목/매체를 바꾸면 자동으로 따라갑니다.
import fs from "node:fs";

const html = fs.readFileSync("index.html", "utf8");

// --- index.html 에서 설정과 해석 함수 꺼내오기 ---
const cm = html.match(/var CONFIG = (\{[\s\S]*?\n  \});/);
if (!cm) { throw new Error("index.html 에서 CONFIG 를 찾지 못했습니다"); }
const CONFIG = new Function("return " + cm[1])();

const libStart = html.indexOf("  // 야후 파이낸스 응답 해석");
const libEnd = html.indexOf("  function updateStocks() {");
const gm = html.match(/ {2}function googleFeed\(domain, term\) \{[\s\S]*?\n {2}\}/);
if (libStart < 0 || libEnd < 0 || !gm) { throw new Error("index.html 구조를 읽지 못했습니다"); }
const lib = new Function(html.slice(libStart, libEnd) + "\n" + gm[0] + "\nreturn { specUrl: specUrl, specParse: specParse, googleFeed: googleFeed };")();

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

async function getText(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept": "*/*", "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8" },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) { throw new Error("HTTP " + res.status); }
  return await res.text();
}

// --- RSS 해석 (브라우저의 DOMParser 대신 간단한 정규식) ---
function decode(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
}
function tag(block, name) {
  const m = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">"));
  if (!m) { return ""; }
  let v = m[1].trim();
  const c = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (c) { v = c[1]; }
  return decode(v.trim());
}
function parseRss(xml, limit) {
  const out = [], re = /<item[\s>][\s\S]*?<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < limit) {
    const title = tag(m[0], "title"), link = tag(m[0], "link");
    if (title && link) { out.push({ title: title, link: link }); }
  }
  return out;
}

// --- 이전 결과(실패한 항목은 이전 값 유지) ---
let prev = { stocks: {}, feeds: {} };
if (CONFIG.dataUrl) {
  try { prev = JSON.parse(await getText(CONFIG.dataUrl + "?t=" + Date.now())); } catch (e) { console.log("이전 data.json 없음(처음 실행이면 정상)"); }
}
prev.stocks = prev.stocks || {}; prev.feeds = prev.feeds || {};

const data = { updated: new Date().toISOString(), stocks: {}, feeds: {} };

// --- 증시 ---
const rows = [];
CONFIG.stockPages.forEach(function (pg) { pg.rows.forEach(function (r) { if (r.src !== "fixed") { rows.push(r); } }); });

await Promise.all(rows.map(async function (r) {
  const key = r.key || r.sym;
  const list = r.srcs || [{ t: r.src, sym: r.sym }];
  for (let i = 0; i < list.length; i++) {
    const sp = list[i], url = lib.specUrl(sp);
    try {
      const d = lib.specParse(sp, await getText(url));
      if (d && typeof d.price === "number" && !isNaN(d.price)) {
        data.stocks[key] = { price: d.price, prev: d.prev, src: sp.t + "#" + (i + 1) };
        console.log("증시 OK  " + r.name + " <- " + sp.t + "#" + (i + 1));
        return;
      }
      console.log("증시 해석실패 " + r.name + " (" + sp.t + "#" + (i + 1) + ")");
    } catch (e) {
      console.log("증시 실패 " + r.name + " (" + sp.t + "#" + (i + 1) + "): " + e.message);
    }
  }
  if (prev.stocks[key]) { data.stocks[key] = prev.stocks[key]; console.log("증시 이전값 유지 " + r.name); }
}));

// --- 뉴스 ---
const jobs = [];
CONFIG.newsSources.forEach(function (o) {
  [["politics", "정치", 10], ["economy", "경제", 10], ["all", "", 100]].forEach(function (c) {
    jobs.push({ o: o, key: c[0], term: c[1], limit: c[2] });
  });
});

await Promise.all(jobs.map(async function (j) {
  const urls = [j.o.feeds[j.key], lib.googleFeed(j.o.domain, j.term)];
  for (let i = 0; i < urls.length; i++) {
    try {
      const items = parseRss(await getText(urls[i]), j.limit);
      if (items.length) {
        data.feeds[urls[i]] = items;
        console.log("뉴스 OK  " + j.o.name + "/" + j.key + " " + items.length + "건 <- " + (i === 0 ? "자체 RSS" : "구글뉴스"));
        return;
      }
      console.log("뉴스 비어 있음 " + j.o.name + "/" + j.key + " (" + (i === 0 ? "자체 RSS" : "구글뉴스") + ")");
    } catch (e) {
      console.log("뉴스 실패 " + j.o.name + "/" + j.key + " (" + (i === 0 ? "자체 RSS" : "구글뉴스") + "): " + e.message);
    }
  }
  urls.forEach(function (u) { if (prev.feeds[u] && !data.feeds[u]) { data.feeds[u] = prev.feeds[u]; console.log("뉴스 이전값 유지 " + j.o.name + "/" + j.key); } });
}));

fs.writeFileSync("data.json", JSON.stringify(data));
console.log("저장 완료: 증시 " + Object.keys(data.stocks).length + "개, 피드 " + Object.keys(data.feeds).length + "개");
