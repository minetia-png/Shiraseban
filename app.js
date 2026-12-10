// しらせ番（Issue #127）の画面。決まりは core.js（window.CL_SHI）。
// 設定（API キーを含む）・ノート・会話・ニュースは、この端末のブラウザの IndexedDB（crypto_lab_shirase）にだけ置く。
// AI へはこのブラウザから Anthropic の API へ直接送る。送るのは、チャットで「送る」を押したとき、ニュースの「いま取りに行く」を押したとき、
// と、app を開いたとき・表に戻ったときにニュースの間隔が空いていたとき（⚙️ 設定で止められる）だけ。開いていない間は何もしない。
// IndexedDB・最新か確かめる・iPhone のアイコン・止まった返事の続け方は、プレ値レーダーを元にした（2026-12-08）。
"use strict";
(function () {
  const C = window.CL_SHI;
  const $ = (id) => document.getElementById(id);
  const esc = C.esc;

  // ---- IndexedDB（kv・notes・chat）。開けないときは開いている間だけ覚える ----
  const DB_NAME = "crypto_lab_shirase";
  const STORES = ["kv", "notes", "chat"];
  const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  let dbp = null, memOnly = false;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error("IndexedDB がありません")); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
          for (const s of STORES.slice(1)) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: "id" });
        };
        req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB が開けません（ほかのタブが使っています）"));
        // iPhone の Safari で open の返事が来ないことがある。4 秒で見切る
        setTimeout(() => reject(new Error("IndexedDB の返事がありません")), 4000);
      }).catch((e) => { memOnly = true; throw e; });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    let d;
    try { d = await db(); } catch (e) { return undefined; }
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      // 1 つの書き込みが失敗したときは t.error がまだ null のことがある。null で断ると、知らせが「null」になる
      t.onerror = (ev) => reject(t.error || (ev && ev.target && ev.target.error) || new Error("この端末に書き込めませんでした（IndexedDB）"));
      t.onabort = () => reject(t.error || new Error("この端末への書き込みが取り消されました（IndexedDB）"));
    });
  }
  const keyOf = (store, v, k) => (store === "kv" ? k : v.id);
  async function put(store, v, k) {
    mem[store].set(keyOf(store, v, k), v);
    await tx(store, "readwrite", (s) => (store === "kv" ? s.put(v, k) : s.put(v)));
  }
  async function get(store, k) {
    const v = await tx(store, "readonly", (s) => s.get(k));
    return memOnly ? mem[store].get(k) : v;
  }
  async function del(store, k) {
    mem[store].delete(k);
    await tx(store, "readwrite", (s) => s.delete(k));
  }
  async function all(store) {
    const v = await tx(store, "readonly", (s) => s.getAll());
    return memOnly ? [...mem[store].values()] : v || [];
  }
  async function clearStore(store) {
    mem[store].clear();
    await tx(store, "readwrite", (s) => s.clear());
  }

  // ---- 状態 ----
  // every: ニュースを取りに行く間隔（日。0 は自動で取りに行かない）。topic: ニュースの話題。days: 何日先まで知らせるか。web: チャットでウェブを調べるか
  let settings = { apiKey: "", model: C.DEFAULT_MODEL, every: C.DEFAULT_EVERY, topic: C.DEFAULT_TOPIC, days: C.DEFAULT_DAYS, web: true };
  let spend = { usd: 0, calls: 0 };
  let notes = [];
  let chat = [];            // 会話（古い順）: { id, at, role: user・assistant, text, saved: [{id,title,kind}], updated, done, sources, bad }
  let news = null;          // 前に取れたニュース { at, topic, model, items, note, seen }
  let newsTry = 0;          // 前にニュースを取りに行った時刻（失敗も含む）
  let chatBusy = false, newsBusy = false;
  let day = C.localDate(Date.now());   // おしらせを作った日（日付が変わったら作り直す）
  const ui = { tab: "brief", filter: "open", q: "", edit: null, form: false };

  // ---- AI に送る。返すのは { text, sources, cut } ----
  async function callAi(o) {
    let messages = o.messages.slice();
    let text = "", sources = [], done = [], cut = false;   // done: 止まるまでに返ってきた中身（続きを頼むときに、そのまま付けて返す）
    // 検索が長いと、サーバーが途中で止めて（pause_turn）続きを待つ。止まった返事をそのまま付けて 3 回まで続きを頼む
    for (let round = 0; round < 4; round++) {
      const r = C.buildRequest(settings, Object.assign({}, o, { messages }));
      let res;
      try {
        res = await fetch(r.url, { method: "POST", headers: r.headers, body: JSON.stringify(r.body), credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
      } catch (e) {
        throw new Error("AI に届きませんでした。ネットにつながっていないか、このページを配ったサイトの決まり（CSP）が Anthropic への通信を許していません: " + e.message);
      }
      const v = await res.json().catch(() => ({}));
      if (res.ok && v.usage) {
        spend = { usd: spend.usd + C.costOf(r.body.model, v.usage), calls: spend.calls + 1 };
        await put("kv", spend, "spend").catch(() => {});   // 使った額を残せなくても、届いた返事は捨てない
      }
      if (!res.ok) throw new Error("AI の返事がエラーでした（" + res.status + "）: " + ((v.error && v.error.message) || "（説明なし）") + (r.body.tools ? "（ウェブ検索に対応していないモデルか、組織の設定で検索が止められていると送れません）" : ""));
      const rep = C.readReply(v);
      text += rep.text;
      for (const s of rep.sources) if (!sources.some((x) => x.url === s.url) && sources.length < 12) sources.push(s);
      if (rep.cut) { cut = true; break; }
      if (!rep.paused) break;
      if (round === 3) throw new Error("AI が調べものの途中で止まりました。もう一度送ってください");
      done = done.concat(Array.isArray(v.content) ? v.content : []);
      messages = o.messages.concat([{ role: "assistant", content: done }]);
    }
    if (!text.trim()) throw new Error("AI の返事に文がありませんでした");
    return { text, sources, cut };
  }

  /** AI の返事・ニュース・読み込みで変わったノートを、この端末に置く。before は前の並び、next は新しい並び、ids は足した・直したノートの id。 */
  async function keepNotes(before, next, ids) {
    notes = next;
    for (const id of ids) { const n = notes.find((x) => x.id === id); if (n) await put("notes", n); }
    for (const n of before) if (!notes.some((x) => x.id === n.id)) await del("notes", n.id);   // 上限で落ちた古いノート
    updateBadge();
  }
  async function saveOps(ops, from) {
    const before = notes;
    const r = C.applyOps(notes, ops, { at: Date.now(), model: settings.model, from });
    await keepNotes(before, r.notes, r.saved.concat(r.updated, r.done));
    return r;
  }

  // ---- タブ ----
  function show(tab) {
    ui.tab = tab;
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
    $("briefView").hidden = tab !== "brief";
    $("chatView").hidden = tab !== "chat";
    $("notesView").hidden = tab !== "notes";
    $("settingsView").hidden = tab !== "settings";
    render();
    if (tab === "chat") scrollChat(); else $("main").scrollTop = 0;
  }
  function render() {
    if (ui.tab === "brief") renderBrief();
    if (ui.tab === "chat") renderChat();
    if (ui.tab === "notes") renderNotes();
    if (ui.tab === "settings") renderSettings();
  }
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.tab));

  function chipsHtml(list, on, attr) {
    return list.map((c) => '<button type="button" class="chip' + (String(c[0]) === String(on) ? " on" : "") + '" ' + attr + '="' + esc(c[0]) + '" aria-pressed="' + (String(c[0]) === String(on)) + '">' + esc(c[1]) + "</button>").join("");
  }
  function sourcesHtml(sources) {
    if (!sources || !sources.length) return "";
    return '<details class="sources"><summary>🔎 調べたページ（' + sources.length + "）</summary><ul>" +
      sources.map((s) => '<li><a href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + esc(s.title) + "</a></li>").join("") + "</ul></details>";
  }
  const brief = () => C.briefing(notes, day, settings.days);
  /** タブの数字と、ホーム画面のアイコンの数字（使える端末だけ）。 */
  function updateBadge() {
    const n = brief().count;
    $("briefBadge").hidden = !n;
    $("briefBadge").textContent = n > 99 ? "99+" : String(n);
    $("briefBadge").closest("button").setAttribute("aria-label", "おしらせ" + (n ? "（" + n + " 件）" : ""));
    try {
      if (n && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {});
      else if (!n && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    } catch (e) { /* 使えない端末 */ }
  }

  // ---- ノートのカード（おしらせとノートで同じ形）----
  function leftClass(left) { return left === null || left === undefined ? "" : left < 0 ? " over" : left <= 3 ? " near" : ""; }
  function noteHtml(n) {
    const left = n.date ? C.daysLeft(n.date, day) : null;
    const dated = n.kind !== "info" && !n.done;
    const h = ['<li class="noteCard k-' + esc(n.kind) + (n.done ? " isDone" : "") + '">'];
    h.push('<div class="noteTop"><span class="kind">' + esc(C.kindIcon(n.kind) + " " + C.kindName(n.kind)) + "</span>" +
      (n.date ? '<span class="when">' + esc(C.dateLabel(n.date) + (n.time ? " " + n.time : "")) + "</span>" : dated ? '<span class="when">日付なし</span>' : "") +
      (dated && left !== null ? '<span class="left' + leftClass(left) + '">' + esc(C.leftText(left)) + "</span>" : "") +
      (n.done ? '<span class="left">済んだ</span>' : "") + "</div>");
    h.push("<h3>" + esc(n.title) + "</h3>");
    if (n.summary) h.push('<p class="sum">' + esc(n.summary) + "</p>");
    if (n.fields && n.fields.length) h.push('<dl class="fields">' + n.fields.map((f) => "<dt>" + esc(f.label) + "</dt><dd>" + esc(f.value) + "</dd>").join("") + "</dl>");
    if (n.url) h.push('<p class="link"><a href="' + esc(n.url) + '" target="_blank" rel="noopener noreferrer">↗ ページを開く</a></p>');
    if (n.tags && n.tags.length) h.push('<p class="tags">' + n.tags.map((t) => "<span>#" + esc(t) + "</span>").join("") + "</p>");
    h.push('<div class="row noteBtns">' +
      (n.kind !== "info" || n.done ? '<button type="button" data-act="done" data-note="' + esc(n.id) + '">' + (n.done ? "↩ 戻す" : "✅ 済んだ") + "</button>" : "") +
      '<button type="button" data-act="edit" data-note="' + esc(n.id) + '">✏️ 直す</button>' +
      '<button type="button" class="danger" data-act="del" data-note="' + esc(n.id) + '" aria-label="このノートを消す">🗑️</button></div>');
    h.push("</li>");
    return h.join("");
  }
  /** ノートのカードのボタン（済んだ・直す・消す）。おしらせとノートの両方から呼ぶ。 */
  async function noteAct(e) {
    const b = e.target.closest("[data-note]");
    if (!b) return;
    const i = notes.findIndex((x) => x.id === b.dataset.note);
    if (i < 0) return;
    const n = notes[i];
    if (b.dataset.act === "done") {
      notes[i] = Object.assign({}, n, { done: !n.done, updatedAt: Date.now() });
      await put("notes", notes[i]);
    } else if (b.dataset.act === "del") {
      if (!confirm("「" + n.title + "」を消しますか？")) return;
      notes = notes.filter((x) => x.id !== n.id);
      await del("notes", n.id);
      if (ui.edit === n.id) { ui.edit = null; ui.form = false; }
    } else if (b.dataset.act === "edit") {
      ui.edit = n.id;
      ui.form = true;
      show("notes");
      fillForm(n);
      $("noteForm").scrollIntoView({ block: "start" });
      $("fTitle").focus();
      return;
    }
    updateBadge();
    render();
  }

  // ---- おしらせ ----
  function renderBrief() {
    const b = brief();
    $("briefDay").textContent = "今日は " + C.dateLabel(day) + "。";
    const sec = (title, rows) => (rows.length ? "<h2>" + esc(title) + "（" + rows.length + '）</h2><ul class="noteList">' + rows.map((r) => noteHtml(r.note)).join("") + "</ul>" : "");
    $("briefBody").innerHTML = b.count
      ? sec("⏰ 過ぎたもの", b.overdue) + sec("📌 今日", b.today) + sec("🗓️ " + C.validDays(settings.days) + " 日以内", b.soon) + sec("📝 日付のない予定・締切", b.undated)
      : '<p class="quiet">いま知らせることはありません。</p>';
    renderNews();
  }
  $("briefBody").addEventListener("click", noteAct);

  function renderNews() {
    const every = C.validEvery(settings.every);
    $("newsGo").disabled = newsBusy || !settings.apiKey;
    $("newsHead").textContent = "📰 AI ニュース" + (news && news.items.length ? "（" + news.items.length + " 本）" : "");
    if (!news || !news.items.length) {
      $("newsBody").innerHTML = '<p class="note">' + (settings.apiKey ? (newsBusy ? "" : "まだ取っていません。")
        : "🔑 ⚙️ 設定で Claude の API キーを入れると、開いたときにニュース 3 本を取りに行きます。") + "</p>";
    } else {
      $("newsBody").innerHTML = '<ol class="newsList">' + news.items.map((x, i) =>
        '<li><h3><a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc(x.title) + "</a></h3>" +
        (x.summary ? '<p class="sum">' + esc(x.summary) + "</p>" : "") +
        '<p class="note">' + [x.source, x.date].filter(Boolean).map(esc).join("・") + "</p>" +
        '<button type="button" data-keep="' + i + '">🗂️ ノートに残す</button></li>').join("") + "</ol>" +
        (news.note ? '<p class="note">🤖 ' + esc(news.note) + "</p>" : "") +
        '<p class="note">' + esc(C.localTime(news.at)) + " に取りました" + (news.model ? "（🤖 " + esc(news.model) + "）" : "") + "。" +
        (every ? "次は、" + (every === 1 ? "日付が変わってから" : "取った日から " + every + " 日たってから") + "開いたときに取りに行きます。" : "自動では取りに行きません（⚙️ 設定）。") + "</p>";
    }
  }
  /** ニュースを取りに行く。auto は、開いたときの自動（失敗しても大きく知らせない）。 */
  async function fetchNews(auto) {
    if (newsBusy || !settings.apiKey) return;
    newsBusy = true;
    $("newsErr").textContent = "";
    const t0 = Date.now();
    const tick = setInterval(() => { $("newsMsg").textContent = "📰 ニュースを取りに行っています… " + Math.round((Date.now() - t0) / 1000) + " 秒（1 分ほどかかることがあります）"; }, 500);
    if (ui.tab === "brief") renderNews();
    newsTry = Date.now();
    await put("kv", newsTry, "newsTry").catch(() => {});
    try {
      const rep = await callAi({ system: C.NEWS_SYSTEM, maxTokens: C.MAX_TOKENS_NEWS, tools: C.newsTools(),
        messages: [{ role: "user", content: C.newsText(settings.topic, C.localDate(Date.now()), news ? news.seen : []) }] });
      if (rep.cut) throw new Error("AI の返事が長すぎて途中で切れました");
      const got = C.parseNews(rep.text);
      news = { at: Date.now(), topic: C.validTopic(settings.topic), model: settings.model, items: got.items, note: got.note, seen: C.seenTitles(news ? news.seen : [], got.items) };
      await put("kv", news, "news").catch(() => {});
      $("newsMsg").textContent = "✅ ニュース " + got.items.length + " 本を取りました";
    } catch (e) {
      $("newsMsg").textContent = "";
      $("newsErr").textContent = "ニュースを取れませんでした" + (auto ? "（1 時間は自動でやり直しません。「🔄 いま取りに行く」で試せます）" : "") + ": " + ((e && e.message) || e);
    } finally {
      clearInterval(tick);
      newsBusy = false;
      if (ui.tab === "brief") renderNews();
    }
  }
  $("newsGo").addEventListener("click", () => {
    if (news && news.items.length && !confirm("AI にウェブで調べてもらい、ニュースを取り直します（そのぶん使った額が増えます）。よいですか？")) return;
    fetchNews(false);
  });
  $("newsBody").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-keep]");
    const x = b && news && news.items[+b.dataset.keep];
    if (!x) return;
    const r = await saveOps({ notes: [C.newsToNote(x)] }, "news");
    $("newsMsg").textContent = r.saved.length ? "🗂️ ノート（📝 メモ）に残しました" : "🗂️ もうノートにあります（中身を新しくしました）";
  });

  // ---- チャット ----
  function scrollChat() { const m = $("main"); m.scrollTop = m.scrollHeight; }
  function chipList(label, list) {
    if (!list || !list.length) return "";
    return '<p class="kept">' + esc(label) + list.map((s) => '<button type="button" class="link" data-open="' + esc(s.id) + '">' + esc(C.kindIcon(s.kind) + " " + s.title) + "</button>").join("") + "</p>";
  }
  function renderChat() {
    $("keyHint").hidden = !!settings.apiKey;
    $("chatGo").disabled = chatBusy;
    $("useWeb").checked = settings.web !== false;
    $("chatClear").hidden = !chat.length;
    $("chatLog").innerHTML = chat.length ? chat.map((m) => {
      if (m.role === "user") return '<div class="msg me"><p>' + esc(m.text) + "</p></div>";
      return '<div class="msg ai"><p>' + esc(m.text) + "</p>" +
        chipList("🗂️ 残した: ", m.saved) + chipList("✏️ 直した: ", m.updated) + chipList("✅ 済みにした: ", m.done) +
        (m.bad ? '<p class="note">⚠️ 返事の中のノートの形が読めなかったので、残していません。もう一度「残して」と頼んでください。</p>' : "") +
        sourcesHtml(m.sources) + "</div>";
    }).join("") : '<div class="msg ai"><p>こんにちは。しらせ番です。調べたいこと・覚えておきたい締切・する予定のことを話してください。ノートに残して、近くなったら 🔔 おしらせで知らせます。</p></div>';
  }
  const brief3 = (ids) => ids.map((id) => notes.find((n) => n.id === id)).filter(Boolean).map((n) => ({ id: n.id, title: n.title, kind: n.kind }));
  async function keepChat(m) {
    chat.push(m);
    try {
      await put("chat", m);
      while (chat.length > C.MAX_CHAT) await del("chat", chat.shift().id);
    } catch (e) { /* 会話だけ残せなかった */ }
  }
  async function sendChat() {
    if (chatBusy) return;
    $("chatErr").textContent = "";
    const text = $("chatIn").value.trim();
    if (!text) { $("chatErr").textContent = "話しかける文を書いてください"; return; }
    if (!settings.apiKey) { $("chatErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
    const hist = C.historyMessages(chat);
    chatBusy = true;
    const mine = { id: C.newId(), at: Date.now(), role: "user", text: text.slice(0, C.MAX_INPUT) };
    await keepChat(mine);
    $("chatIn").value = "";
    renderChat();
    scrollChat();
    const t0 = Date.now();
    const tick = setInterval(() => { $("chatMsg").textContent = "💬 考えています… " + Math.round((Date.now() - t0) / 1000) + " 秒" + (settings.web !== false ? "（ウェブで調べると 1 分ほどかかることがあります）" : ""); }, 500);
    try {
      const rep = await callAi({ system: C.CHAT_SYSTEM, maxTokens: C.MAX_TOKENS_CHAT, tools: settings.web !== false ? C.chatTools() : [],
        messages: hist.concat([{ role: "user", content: C.chatUserText(text, notes, C.localDate(Date.now())) }]) });
      const got = C.parseChat(rep.text);
      const r = await saveOps({ notes: got.notes, done: got.done }, "chat");
      await keepChat({ id: C.newId(), at: Date.now(), role: "assistant", text: got.text + (rep.cut ? "\n（返事が長くて、途中で切れました）" : ""),
        saved: brief3(r.saved), updated: brief3(r.updated), done: brief3(r.done), sources: rep.sources, bad: got.bad });
      $("chatMsg").textContent = "";
    } catch (e) {
      $("chatMsg").textContent = "";
      $("chatErr").textContent = "送れませんでした: " + ((e && e.message) || e);
      // 返事の無かった話は会話から外し、もう一度送れるように欄へ戻す
      chat = chat.filter((m) => m !== mine);
      await del("chat", mine.id).catch(() => {});
      if (!$("chatIn").value) $("chatIn").value = text;
    } finally {
      clearInterval(tick);
      chatBusy = false;
      if (ui.tab === "chat") { renderChat(); scrollChat(); }
    }
  }
  $("chatGo").addEventListener("click", sendChat);
  // PC では Ctrl（⌘）＋ Enter で送る。Enter だけは改行（日本語の変換の確定とぶつからないように）
  $("chatIn").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); sendChat(); } });
  $("useWeb").addEventListener("change", async () => { settings.web = $("useWeb").checked; await saveSettings().catch(() => {}); });
  $("chatClear").addEventListener("click", async () => {
    if (chatBusy || !confirm("会話（" + chat.length + " 個）を、この端末から消しますか？（ノートは残ります）")) return;
    chat = [];
    await clearStore("chat").catch(() => {});
    renderChat();
  });
  $("chatLog").addEventListener("click", (e) => {
    const b = e.target.closest("[data-open]");
    if (!b) return;
    const n = notes.find((x) => x.id === b.dataset.open);
    if (!n) { $("chatMsg").textContent = "そのノートは、もう消されています"; return; }
    ui.filter = n.done ? "done" : "open";
    ui.q = "";
    $("noteQ").value = "";
    show("notes");
    const card = $("noteList").querySelector('[data-note="' + CSS.escape(n.id) + '"]');
    if (card) card.closest("li").scrollIntoView({ block: "center" });
  });

  // ---- ノート ----
  function renderNotes() {
    $("kindChips").innerHTML = chipsHtml(C.FILTERS.map(([id, label]) => [id, label + "（" + C.filterNotes(notes, id).length + "）"]), ui.filter, "data-filter");
    const list = C.sortNotes(C.searchNotes(C.filterNotes(notes, ui.filter), ui.q));
    $("notesSum").textContent = notes.length ? "" : "まだノートがありません。💬 チャットで話すか、「＋ 手で追加」で追加すると、ここに並びます。";
    $("noteList").innerHTML = list.map(noteHtml).join("") || (notes.length ? '<li class="note">ここに入るノートはありません</li>' : "");
    $("noteForm").hidden = !ui.form;
  }
  $("kindChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    ui.filter = b.dataset.filter;
    renderNotes();
  });
  $("noteQ").addEventListener("input", () => { ui.q = $("noteQ").value; renderNotes(); });
  $("noteList").addEventListener("click", noteAct);
  function fillForm(n) {
    $("fKind").innerHTML = C.KINDS.map((k) => '<option value="' + k[0] + '">' + esc(k[2] + " " + k[1]) + "</option>").join("");
    $("formHead").textContent = n ? "✏️ ノートを直す" : "＋ ノートを追加";
    $("fKind").value = n ? n.kind : "todo";
    $("fTitle").value = n ? n.title : "";
    $("fDate").value = n ? n.date : "";
    $("fTime").value = n ? n.time : "";
    $("fSummary").value = n ? n.summary : "";
    $("fUrl").value = n ? n.url : "";
    $("fTags").value = n ? n.tags.join("、") : "";
    $("formErr").textContent = "";
    $("noteForm").hidden = false;
  }
  $("noteAdd").addEventListener("click", () => {
    ui.edit = null;
    ui.form = true;
    fillForm(null);
    $("fTitle").focus();
  });
  $("fCancel").addEventListener("click", () => { ui.edit = null; ui.form = false; $("noteForm").hidden = true; });
  $("fSave").addEventListener("click", async () => {
    const old = ui.edit ? notes.find((x) => x.id === ui.edit) : null;
    const url = $("fUrl").value.trim();
    if (url && !C.safeUrl(url)) { $("formErr").textContent = "URL は http:// か https:// で始めてください"; return; }
    const n = C.normNote({ kind: $("fKind").value, title: $("fTitle").value, date: $("fDate").value, time: $("fTime").value, summary: $("fSummary").value, url,
      tags: $("fTags").value.split(/[、,，\s]+/).filter(Boolean), fields: old ? old.fields : [] });
    if (!n) { $("formErr").textContent = "題を書いてください"; return; }
    const now = Date.now();
    const one = old ? Object.assign({}, old, n, { updatedAt: now }) : Object.assign(n, { id: C.newId(), done: false, at: now, updatedAt: now, model: "", from: "hand" });
    if (old) notes = notes.map((x) => (x.id === old.id ? one : x)); else notes = notes.concat([one]);
    await put("notes", one);
    ui.edit = null;
    ui.form = false;
    if (one.done) ui.filter = "done"; else if (ui.filter === "done" || (ui.filter !== "open" && ui.filter !== one.kind)) ui.filter = "open";
    updateBadge();
    renderNotes();
    $("notesMsg").textContent = old ? "✏️ 直しました" : "🗂️ 残しました";
  });

  // ファイルにする。共有できる端末（iPhone など）は共有の画面を出し、できなければダウンロード
  async function saveFile(text, name, type, msg) {
    try {
      const file = new File([text], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); msg.textContent = "📤 共有の画面を出しました"; return; }
        catch (e) { if (e && e.name === "AbortError") { msg.textContent = "やめました"; return; } }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      msg.textContent = "📥 " + name + " を保存しました";
    } catch (e) {
      msg.textContent = "書き出せませんでした: " + ((e && e.message) || e);
    }
  }

  // ---- 設定 ----
  function renderSettings() {
    $("apiKey").value = settings.apiKey ? "••••••••" + settings.apiKey.slice(-4) : "";
    const known = C.MODELS.some((m) => m[0] === settings.model);
    $("model").innerHTML = C.MODELS.map((m) => '<option value="' + m[0] + '">' + esc(m[1]) + "</option>").join("") + '<option value="__other">その他（名前を書く）</option>';
    $("model").value = known ? settings.model : "__other";
    $("modelOther").hidden = known;
    if (!known) $("modelOther").value = settings.model;
    $("daysPick").innerHTML = C.NOTICE_DAYS.map((d) => '<option value="' + d + '">' + d + " 日先まで" + (d === C.DEFAULT_DAYS ? "（既定）" : "") + "</option>").join("");
    $("daysPick").value = String(C.validDays(settings.days));
    $("everyPick").innerHTML = C.NEWS_EVERY.map((x) => '<option value="' + x[0] + '">' + esc(x[1]) + "</option>").join("");
    $("everyPick").value = String(C.validEvery(settings.every));
    $("topic").value = C.validTopic(settings.topic);
    $("spendNow").textContent = C.usd(spend.usd) + "（" + spend.calls + " 回。返事に付く使ったトークン数と検索の回数から、この端末で数えた概算。本当の請求は Anthropic の Console で）";
    $("dataNow").textContent = "ノート " + notes.length + " 個（" + C.MAX_NOTES + " 個まで。超えると、済んだ古いものから落とします）・会話 " + chat.length + " 個（" + C.MAX_CHAT + " 個まで）";
    $("outJson").disabled = !notes.length;
    $("clearNotes").disabled = !notes.length;
    $("verNow").textContent = C.shortVersion(C.APP_VERSION);
  }
  async function saveSettings() { await put("kv", settings, "settings"); }
  $("saveKey").addEventListener("click", async () => {
    const v = $("apiKey").value.trim();
    if (v.startsWith("••••")) return;
    if (!C.validKey(v)) { alert("API キーの形が違います"); return; }
    settings.apiKey = v;
    await saveSettings();
    renderSettings();
  });
  $("clearKey").addEventListener("click", async () => {
    if (!confirm("API キーをこの端末から消しますか？")) return;
    settings.apiKey = "";
    await saveSettings();
    renderSettings();
  });
  $("apiKey").addEventListener("focus", () => { if ($("apiKey").value.startsWith("••••")) $("apiKey").value = ""; });
  $("model").addEventListener("change", async () => {
    const v = $("model").value;
    $("modelOther").hidden = v !== "__other";
    if (v !== "__other") { settings.model = v; await saveSettings(); }
    else $("modelOther").focus();
  });
  $("modelOther").addEventListener("change", async () => {
    const v = $("modelOther").value.trim();
    if (!C.validModel(v)) { alert("モデルの名前は、英数字と - . _ だけです"); return; }
    settings.model = v;
    await saveSettings();
  });
  $("daysPick").addEventListener("change", async () => { settings.days = C.validDays($("daysPick").value); await saveSettings(); updateBadge(); });
  $("everyPick").addEventListener("change", async () => { settings.every = C.validEvery($("everyPick").value); await saveSettings(); });
  $("topic").addEventListener("change", async () => { settings.topic = C.validTopic($("topic").value); $("topic").value = settings.topic; await saveSettings(); });
  $("outJson").addEventListener("click", () => saveFile(C.notesJson(notes), C.fileName("shirase_notes_" + C.localDate(Date.now()), "json"), "application/json", $("dataMsg")));
  $("inFile").addEventListener("change", async () => {
    const f = $("inFile").files && $("inFile").files[0];
    $("inFile").value = "";
    if (!f) return;
    if (f.size > C.IMPORT_MAX) { $("dataMsg").textContent = "⚠️ ファイルが大きすぎます（5 MB まで）"; return; }
    try {
      const m = C.mergeImport(notes, C.parseImport(await f.text()));
      await keepNotes(notes, m.notes, m.changed);
      $("dataMsg").textContent = "📥 読み込みました（追加した " + m.added + "・新しい中身に置き換えた " + m.updated + "）";
    } catch (e) {
      $("dataMsg").textContent = "⚠️ 読み込めませんでした: " + ((e && e.message) || e);
    }
    renderSettings();
  });
  $("clearNotes").addEventListener("click", async () => {
    if (!confirm("ノート（" + notes.length + " 個）を、この端末から全部消します。API キーと会話は残ります。よいですか？")) return;
    notes = [];
    await clearStore("notes");
    updateBadge();
    renderSettings();
  });
  $("resetAll").addEventListener("click", async () => {
    if (!confirm("API キー・ノート・会話・ニュースを、この端末から全部消します。よいですか？")) return;
    for (const s of STORES) mem[s].clear();
    try { (await db()).close(); } catch (e) { /* 開けていなければそのまま */ }
    await new Promise((resolve) => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    location.reload();
  });

  // ---- 最新か確かめる（プレ値レーダーと同じ形）----
  const PAGE_FILES = ["./", "index.html", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];
  $("checkVer").addEventListener("click", async () => {
    const msg = $("verMsg");
    if (location.protocol === "file:") { msg.textContent = "📁 ファイルから開いているので確かめられません"; return; }
    $("checkVer").disabled = true;
    msg.textContent = "🔄 確かめています…";
    try {
      const res = await fetch("sw.js?fresh=" + Date.now(), { cache: "no-store", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = C.parseSwVersion(await res.text());
      if (!latest) throw new Error("バージョンを読めませんでした");
      if (latest === C.APP_VERSION) { msg.textContent = "✅ 最新です（" + C.shortVersion(latest) + "）"; return; }
      msg.textContent = "🆕 " + C.shortVersion(latest) + " があります。更新しています…";
      await Promise.all(PAGE_FILES.map((u) => fetch(u, { cache: "reload", credentials: "omit" }).catch(() => null)));
      const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
      if (reg) await new Promise((resolve) => { navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }); setTimeout(resolve, 5000); reg.update().catch(resolve); });
      location.reload();
    } catch (e) {
      msg.textContent = "⚠️ 確かめられませんでした（" + ((e && e.message) || e) + "）";
    } finally {
      $("checkVer").disabled = false;
    }
  });

  // ---- iPhone のホーム画面のアイコン（icon.svg を 180px の PNG に描いて差し替える） ----
  function touchIcon() {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 180;
        const g = cv.getContext("2d");
        g.fillStyle = "#6741d9";
        g.fillRect(0, 0, 180, 180);
        g.drawImage(img, -12, -12, 204, 204);   // 角の丸い地の外の余白を切って、四角いっぱいにする（角は iPhone が丸める）
        $("touchIcon").href = cv.toDataURL("image/png");
      } catch (e) { /* 描けなければ SVG のまま */ }
    };
    img.src = "icon.svg";
  }

  // ---- 新しい版を自分で見つける（プレ値レーダーと同じ形）----
  // 開いたとき・表に戻ったときに自分の sw.js を見に行き（同じ住所だけ）、新しい Service Worker に入れ替わったら「更新」のボタンを出す。
  function showUpdateBar() {
    if (document.getElementById("updateBar")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "updateBar";
    b.className = "updateBar";
    b.textContent = "🆕 新しいバージョンがあります。押すと更新します";
    b.addEventListener("click", () => location.reload());
    document.body.appendChild(b);
  }
  function watchUpdate() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    const sw = navigator.serviceWorker;
    let had = !!sw.controller;   // はじめて入れたときの入れ替わりでは知らせない
    sw.addEventListener("controllerchange", () => { if (had) showUpdateBar(); had = true; });
    sw.register("sw.js").then((reg) => {
      const look = () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", look);
      window.addEventListener("pageshow", look);
    }).catch(() => {});
  }

  // ---- 開いたとき・表に戻ったとき: おしらせを作り直し、ニュースの間隔が空いていれば取りに行く。何も無ければ何もしない ----
  const newsDueNow = () => !!settings.apiKey && !newsBusy && C.newsDue(news ? news.at : 0, Date.now(), settings.every, newsTry);
  function wake() {
    if (document.visibilityState !== "visible") return;
    const today = C.localDate(Date.now());
    if (today !== day) { day = today; updateBadge(); render(); }
    if (newsDueNow()) fetchNews(true);
  }

  // ---- はじめ ----
  async function start() {
    watchUpdate();
    touchIcon();
    const s = await get("kv", "settings").catch(() => null);
    if (s && typeof s === "object") settings = { apiKey: typeof s.apiKey === "string" ? s.apiKey : "", model: C.validModel(s.model) ? s.model : C.DEFAULT_MODEL,
      every: C.validEvery(s.every), topic: C.validTopic(s.topic), days: C.validDays(s.days), web: s.web !== false };
    const sp = await get("kv", "spend").catch(() => null);
    if (sp && typeof sp === "object") spend = { usd: +sp.usd || 0, calls: +sp.calls || 0 };
    notes = ((await all("notes").catch(() => [])) || []).map(C.loadNote).filter(Boolean);
    chat = ((await all("chat").catch(() => [])) || []).filter((m) => m && typeof m.id === "string" && typeof m.text === "string" && (m.role === "user" || m.role === "assistant")).sort((a, b) => (a.at || 0) - (b.at || 0));
    news = C.loadNews(await get("kv", "news").catch(() => null));
    newsTry = +(await get("kv", "newsTry").catch(() => 0)) || 0;
    day = C.localDate(Date.now());
    updateBadge();
    const due = newsDueNow();
    // 知らせること（近い締切・今日の予定・過ぎたもの・取りに行くニュース）があれば おしらせ を、無ければ何も出さずに チャット を開く
    show(brief().count || due ? "brief" : "chat");
    if (due) fetchNews(true);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
  }
  start().catch((err) => { document.body.textContent = "起動できませんでした: " + err; });
})();
