// しらせ番（Issue #127）の Service Worker。プレ値レーダーの sw.js を元にした（2026-12-08）。
// 外側のファイルを取っておき、配ったサイトにつながらなくても起動できるようにする（おしらせとノートは端末の中だけで出る。チャットとニュースは AI に送るので、つながっているときだけ）。
// 取っておくのは同じ住所の下の FILES だけ。Anthropic の API への送信（ほかの住所）には手を出さない。
// 裏では何もしない（開いていない間に取りに行く・知らせを出すことはしない）。
// FILES や中身を変えたら VERSION を上げる（core.js の APP_VERSION も同じ文字に）。
"use strict";
const VERSION = "crypto_lab_shirase-v1";   // core.js の APP_VERSION と同じにする
const FILES = ["./", "index.html", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];

self.addEventListener("install", (e) => {
  // 取り置きに入れるファイルは、HTTP の取り置きを通さずにネットから取る（古い中身のまま新しい版の取り置きができるのを防ぐ）
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("crypto_lab_shirase-") && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.searchParams.has("fresh")) return;   // 「最新か確かめる」の読み出しは取り置きを通さない
  e.respondWith(
    caches.open(VERSION).then((c) =>
      c.match(req, { ignoreSearch: true }).then((hit) => {
        const fresh = fetch(req)
          .then((res) => { if (res.ok) c.put(req, res.clone()); return res; })
          .catch(() => hit || c.match("index.html"));
        if (hit) { e.waitUntil(fresh.catch(() => {})); return hit; }
        return fresh;
      })
    )
  );
});
