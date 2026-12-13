/* 旅のしおり オフライン版：しおりの画面（Index.html）より先に読まれて、window.SHIORI_OFF を用意する。
   - しおりのデータは、今までどおり Apps Script のしおりから読み書きする。その住所（鍵）はこのファイルには書かず、
     しおりの「旅の設定」で作ったリンク（#s=…）で受け取って、このスマホにだけ覚えておく
   - 画面のファイルは sw.js が丸ごと保存する。写真・文字・録音の声は「飛行機の準備」で保存する */
(() => {
  'use strict';
  const IMG = 'shiori-img', FONT = 'shiori-font';
  const $ = s => document.querySelector(s);
  const get = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const set = (k, v) => { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } };
  const json = (k, d) => { try { const v = JSON.parse(get(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } };
  const wait = ms => new Promise(r => setTimeout(r, ms));

  /* ───────── 鍵（しおりのリンク） ───────── */
  const ID_RE = /AKfy[A-Za-z0-9_-]{40,120}/;
  const keyFrom = t => { const m = ID_RE.exec(String(t || '')); return m ? m[0] : ''; };
  const q = new URLSearchParams(location.hash.slice(1));
  const given = keyFrom(q.get('s'));
  if (given && given !== get('shioriKey')) {
    // ちがうしおりのリンクで開いたときは、前のしおりの中身をまぜない
    if (get('shioriKey')) ['tripCache', 'tripOutbox', 'tripMe'].forEach(k => localStorage.removeItem(k));
    set('shioriKey', given);
  }
  const key = get('shioriKey') || '';
  // iPhone はホーム画面に追加すると保存場所が別になる。今のページの住所（# のうしろも）で追加されるので、鍵を住所に残しておく
  if (key && !given) try { history.replaceState(null, '', location.pathname + '#s=' + key); } catch (e) { /* 残せなくても動く */ }
  const API = 'https://script.google.com/macros/s/' + key + '/exec';

  const UA = navigator.userAgent;
  const IOS = /iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1);
  const INAPP = /Line\/|Instagram|FBA[NV]|MicroMessenger/i.test(UA);
  const HOME = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);

  /* ───────── サーバーとのやりとり ───────── */
  async function call(req) {
    if (!key) throw { message: 'しおりのリンクがまだ入っていません' };
    if (navigator.onLine === false) throw { message: '電波がありません', net: true };
    const long = req.fn === 'uploadPhoto' || req.fn === 'audioRows' || req.action === 'calcDay' || req.action === 'bulk';
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), long ? 90000 : 30000);
    try {
      const r = await fetch(API, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(req),
        credentials: 'omit', redirect: 'follow', cache: 'no-store', signal: ctl.signal,
      });
      const j = JSON.parse(await r.text());
      if (!j || typeof j !== 'object') throw new Error('bad');
      return j;
    } catch (e) {
      // 機内 Wi-Fi のログイン画面などが返ってきたときも、つながっていないのと同じに扱う
      throw { message: e && e.name === 'AbortError' ? '時間がかかりすぎました' : '通信エラー', net: true };
    } finally { clearTimeout(t); }
  }

  /* ───────── 録音の声（端末の中の倉庫 IndexedDB） ───────── */
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise((ok, ng) => {
      const r = indexedDB.open('shiori-offline', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('audio'); };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => { dbp = null; ng(r.error); };
    });
    return dbp;
  }
  async function audioGet(c, keys) {
    const st = (await db()).transaction('audio').objectStore('audio'), out = {};
    await Promise.all(keys.map(k => new Promise(ok => {
      const r = st.get(c + '|' + k);
      r.onsuccess = () => { if (typeof r.result === 'string') out[k] = r.result; ok(); };
      r.onerror = () => ok();
    })));
    return out;
  }
  async function audioPut(c, rows) {
    const tx = (await db()).transaction('audio', 'readwrite'), st = tx.objectStore('audio');
    rows.forEach(([k, b]) => st.put(b, c + '|' + k));
    return new Promise((ok, ng) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => ng(tx.error || new Error('保存できませんでした')); });
  }
  /** コースの画面から：端末にある声はそれを使い、ないものだけサーバーに聞く */
  async function audio(c, keys, ask) {
    let out = {};
    try { out = await audioGet(c, keys); } catch (e) { out = {}; }
    const miss = keys.filter(k => !out[k]);
    if (!miss.length) return out;
    try {
      const got = await ask(miss) || {};
      const rows = miss.filter(k => got[k]).map(k => [k, got[k]]);
      if (rows.length) audioPut(c, rows).catch(() => {});
      return Object.assign(out, got);
    } catch (e) {
      // 電波がないとき：端末にあった分だけ返す。ない分はスマホの声で読む
      return Object.assign(out, Object.fromEntries(miss.map(k => [k, null])));
    }
  }

  /* ───────── 飛行機の準備 ───────── */
  let H = null, running = false, stop = false;
  const P = json('offPrep', {}); // 前に保存したときの結果
  const ready = () => !!(P.at && P.ok);
  const TEXT = { img: '写真', font: '文字の形', audio: '録音の声' };

  /** 何個かずつ並べて進める。だめだったものは数だけ数える */
  async function each(list, n, fn, tick) {
    let i = 0, done = 0, bad = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (i < list.length && !stop) {
        const x = list[i++];
        try { await fn(x); } catch (e) { bad++; }
        tick(++done, bad);
      }
    }));
    return bad;
  }
  async function keep(cacheName, url, opaque) {
    const c = await caches.open(cacheName);
    if (await c.match(url, { ignoreVary: true })) return;
    for (let n = 0; ; n++) {
      let r = null;
      try { r = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' }); } catch (e) { r = null; }
      if (r && r.ok) { await c.put(url, r); return; }
      // 混んでいると言われたら少し待つ
      if (r && (r.status === 429 || r.status >= 500) && n < 4) { await wait(1500 * (n + 1)); continue; }
      if (r || !opaque) throw new Error(r ? 'HTTP ' + r.status : '通信エラー');
      // ほかのサイトからの保存を許していない写真（送った写真・貼った画像）は、中身の見えない形で保存する
      await c.put(url, await fetch(url, { mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer' }));
      return;
    }
  }
  /** ことば・美術館の6つの画面をうらで開いて、使う写真の住所を集める（記録もこのときに端末へ） */
  async function photoUrls(say) {
    const urls = H.placePhotos(), failed = [];
    for (const c of H.panes) {
      if (stop) break;
      say(H.label(c) + 'の写真を調べています…');
      const had = !!H.frame(c);
      try {
        if (!had) H.build(c);
        let w = null;
        for (let i = 0; i < 120; i++) {
          const f = H.frame(c);
          try { w = f && f.contentWindow && typeof f.contentWindow.offlinePhotos === 'function' ? f.contentWindow : null; } catch (e) { w = null; }
          if (w) break;
          await wait(400);
        }
        if (!w) throw new Error('開けませんでした');
        urls.push(...await w.offlinePhotos());
      } catch (e) { failed.push(H.label(c)); }
      if (!had && !H.showing(c)) H.drop(c);
    }
    return { urls: [...new Set(urls.filter(u => /^https:\/\//.test(u)))], failed };
  }
  /** 文字の形（Google Fonts）は細かく分かれているので、しおりとことばに出てくる字の分だけ集める */
  async function fontUrls() {
    const pages = await Promise.all(['./'].concat(H.panes.map(page)).map(u => fetch(u).then(r => r.text())));
    const css = [...new Set(pages.flatMap(t => t.match(/https:\/\/fonts\.googleapis\.com\/css2[^"']+/g) || []).map(u => u.replace(/&amp;/g, '&')))];
    const used = new Set();
    for (const ch of pages.join('') + (get('tripCache') || '')) used.add(ch.codePointAt(0));
    const out = [];
    for (const u of css) {
      await keep(FONT, u);
      const t = await (await (await caches.open(FONT)).match(u, { ignoreVary: true })).text();
      t.split('@font-face').slice(1).forEach(b => {
        const src = /url\((https:[^)]+)\)/.exec(b), range = /unicode-range:([^;}]+)/.exec(b);
        if (!src) return;
        const hit = !range || range[1].split(',').some(r => {
          const m = /U\+([0-9A-F?]+)(?:-([0-9A-F]+))?/i.exec(r);
          if (!m) return false;
          const a = parseInt(m[1].replace(/\?/g, '0'), 16), z = parseInt(m[2] || m[1].replace(/\?/g, 'F'), 16);
          for (let n = a; n <= z; n++) if (used.has(n)) return true;
          return false;
        });
        if (hit) out.push(src[1]);
      });
    }
    return [...new Set(out)];
  }
  async function audioAll(tick) {
    const plan = [];
    for (const c of ['fr', 'uk']) {
      const r = await H.call('coco', { course: c, fn: 'audioRows', args: [0] });
      if (r.value.rows.length) await audioPut(c, r.value.rows);
      plan.push({ c, next: r.value.next, total: r.value.total });
    }
    const total = plan.reduce((n, x) => n + x.total, 0), jobs = [];
    let done = plan.reduce((n, x) => n + x.next, 0);
    plan.forEach(x => { for (let i = x.next; i < x.total; i += 50) jobs.push([x.c, i, Math.min(50, x.total - i)]); });
    tick(done, total);
    const bad = await each(jobs, 3, async ([c, i, n]) => {
      let r = null;
      for (let k = 0; k < 3 && !r; k++) { try { r = await H.call('coco', { course: c, fn: 'audioRows', args: [i] }); } catch (e) { if (k === 2) throw e; await wait(2000); } }
      await audioPut(c, r.value.rows);
      done += n; tick(done, total);
    }, () => {});
    return { total, bad };
  }
  /** 画面のファイルが全部この端末に入っているか、数えて確かめる */
  async function appSaved() {
    if (!('serviceWorker' in navigator) || !window.caches) return false;
    const list = window.SHIORI_FILES || [];
    for (const f of list) if (!await caches.match(new URL(f, location.href).href)) return false;
    return !!navigator.serviceWorker.controller && list.length > 0;
  }

  async function run() {
    if (running) return;
    if (navigator.onLine === false) { H.toast('電波のあるところで準備してください', 'bad'); return; }
    if (!H.me()) { H.closeSheet(); H.openWho(); H.toast('先に自分の名前を選んでください'); return; }
    running = true; stop = false; P.ok = false;
    const withAudio = $('#op-audio') ? $('#op-audio').checked : false;
    P.want = withAudio;
    const row = (k, t, st) => { const el = $('#op-' + k + '-st'); if (el) { el.textContent = t; el.dataset.s = st || ''; } };
    draw();
    const bad = [];
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      row('app', '確かめています…');
      for (let i = 0; i < 45 && !await appSaved(); i++) await wait(1000);
      P.app = await appSaved();
      row('app', P.app ? '保存しました' : '保存できませんでした', P.app ? 'ok' : 'bad');
      if (!P.app) bad.push('アプリ本体');

      const ph = await photoUrls(t => row('img', t));
      const n1 = await each(ph.urls, 4, u => keep(IMG, u, true), (d, b) => row('img', d + '／' + ph.urls.length + '枚' + (b ? '（' + b + '枚は保存できず）' : '')));
      P.img = { n: ph.urls.length - n1, all: ph.urls.length };
      row('img', P.img.n + '枚を保存しました' + (n1 ? '（' + n1 + '枚は保存できず）' : '') + (ph.failed.length ? '。' + ph.failed.join('・') + 'は調べられませんでした' : ''), n1 || ph.failed.length ? 'bad' : 'ok');
      if (n1 || ph.failed.length) bad.push('写真');

      row('font', '調べています…');
      const fu = await fontUrls();
      const n2 = await each(fu, 8, u => keep(FONT, u), (d, b) => row('font', d + '／' + fu.length));
      P.font = fu.length - n2;
      row('font', n2 ? n2 + '個は保存できませんでした（ふつうの文字で出ます）' : '保存しました', n2 ? 'bad' : 'ok');

      if (withAudio) {
        row('audio', '受け取っています…');
        const a = await audioAll((d, t) => row('audio', d + '／' + t + '件'));
        P.audio = a.bad ? 0 : a.total;
        row('audio', a.bad ? '一部を保存できませんでした。もう一度押すと続きから取ります' : a.total + '件を保存しました', a.bad ? 'bad' : 'ok');
        if (a.bad) bad.push('録音の声');
      }
      H.sync();
    } catch (e) {
      bad.push((e && e.message) || '通信エラー');
    }
    running = false;
    P.at = Date.now(); P.ok = !bad.length && !stop; P.bad = stop ? ['途中でやめました'] : bad;
    set('offPrep', JSON.stringify(P));
    mark(); draw();
  }

  const day = t => { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); };
  function prep() {
    H.openSheet('飛行機の準備', '<div id="op"></div>', body => {
      body.addEventListener('click', e => {
        const b = e.target.closest('[data-op]');
        if (!b) return;
        if (b.dataset.op === 'run') run();
        if (b.dataset.op === 'stop') { stop = true; b.disabled = true; b.textContent = 'やめています…'; }
        if (b.dataset.op === 'send') H.boxFlush().then(draw);
      });
      draw();
    });
  }
  function draw() {
    const box = $('#op');
    if (!box) return;
    const st = (k, name, text, s) => '<div class="op-row"><span>' + name + '</span><b id="op-' + k + '-st" data-s="' + (s || '') + '">' + text + '</b></div>';
    const n = H.boxCount(), old = P.at && Date.now() - P.at > 3 * 864e5;
    const home = IOS && !HOME;
    box.innerHTML =
      (running ? '<p class="op-head">保存しています。終わるまで、この画面のままにしてください。</p>'
        : ready() ? '<p class="op-head" data-s="ok">機内モードで使えます<small>' + day(P.at) + ' に保存' + (old ? '。出発の前日にもう一度押すと、写真が新しくなります' : '') + '</small></p>'
        : '<p class="op-head" data-s="' + (P.at ? 'bad' : '') + '">' + (P.at ? 'まだそろっていません<small>' + H.esc((P.bad || []).join('、')) + '。もう一度押すと続きから保存します</small>' : 'まだ準備していません') + '</p>') +
      (home ? '<div class="op-note"><b>先に、ホーム画面に追加してください</b><p>iPhone では、Safari の共有ボタン →「ホーム画面に追加」をして、できたアイコンから開き直し、そこでこの準備をします（Safari のままだと、保存した中身がアイコンのほうには入りません）。</p></div>' : '') +
      (INAPP ? '<div class="op-note"><b>Safari か Chrome で開いてください</b><p>LINE などの中の画面では、保存した中身が残りません。</p></div>' : '') +
      '<div class="op-list">' +
        st('app', 'アプリ本体', P.app ? '保存ずみ' : '—', P.app ? 'ok' : '') +
        st('img', TEXT.img, P.img ? P.img.n + '枚' : '—', P.img && P.img.n === P.img.all ? 'ok' : '') +
        st('font', TEXT.font, P.font ? '保存ずみ' : '—', P.font ? 'ok' : '') +
        st('audio', TEXT.audio, P.audio ? P.audio + '件' : '—', P.audio ? 'ok' : '') +
      '</div>' +
      (running ? '<button type="button" class="btn" data-op="stop">やめる</button>'
        : '<label class="op-check"><input type="checkbox" id="op-audio"' + (P.want === false ? '' : ' checked') + '><span>フランス語・イギリス英語の録音の声も保存する<small>約10MB。保存しなくても、スマホの声で読みます</small></span></label>' +
          '<button type="button" class="btn primary" data-op="run">' + (P.at ? 'もう一度保存する' : 'まとめて保存する') + '</button>' +
          (P.at ? '' : '<p class="op-size">全部で約65MB、1〜3分ほどかかります。Wi-Fi のあるところで押してください。</p>')) +
      (n ? '<div class="op-note"><b>まだ送っていない変更が ' + n + '件あります</b><p>つながると自動で送ります。</p><button type="button" class="btn" data-op="send">今すぐ送る</button></div>' : '') +
      '<div class="op-tips"><p>準備ができたら、機内モードにして一度開き、確かめておくと安心です。</p><p>背景の地図は、見たことのある範囲だけ出ます。Google マップの「オフラインマップ」でロンドンとパリを保存しておくのがおすすめです。</p><p>動画・場所の検索・移動時間の計算・写真の追加は、電波がいります。</p></div>';
  }
  function mark() {
    const b = $('#opBtn');
    if (b) { b.dataset.s = ready() ? 'ok' : ''; b.setAttribute('aria-label', '飛行機の準備' + (ready() ? '（できています）' : '（まだ）')); }
  }

  const CSS = '#opBtn{position:relative}#opBtn::after{content:"";position:absolute;right:6px;top:6px;width:8px;height:8px;border-radius:50%;background:var(--bad);box-shadow:0 0 0 2px var(--surface)}#opBtn[data-s=ok]::after{background:var(--good,#2e8b57)}' +
    '#op{display:grid;gap:14px;font-size:14px}#op p{margin:0}.op-head{font-size:17px;font-weight:700}.op-head[data-s=ok]{color:var(--blue)}.op-head[data-s=bad]{color:var(--bad)}.op-head small{display:block;font-size:12.5px;font-weight:400;color:var(--muted);margin-top:2px}' +
    '.op-list{border:1px solid var(--line);border-radius:12px;background:var(--surface);overflow:hidden}.op-row{display:flex;gap:12px;justify-content:space-between;padding:11px 14px}.op-row+.op-row{border-top:1px solid var(--line)}.op-row b{font-weight:500;color:var(--muted);text-align:right;min-width:0}.op-row b[data-s=ok]{color:var(--blue)}.op-row b[data-s=bad]{color:var(--bad)}' +
    '.op-note{border:1px solid var(--line);background:var(--surface-2);border-radius:12px;padding:12px 14px;display:grid;gap:6px}.op-note p,.op-tips,.op-size{font-size:13px;color:var(--muted)}.op-tips{display:grid;gap:6px}.op-check{display:flex;gap:10px;align-items:flex-start}.op-check input{width:20px;height:20px;flex:none;margin:1px 0 0}.op-check small{display:block;color:var(--muted);font-size:12.5px}' +
    '.op-first{position:fixed;inset:0;z-index:2000;overflow:auto;background:var(--bg);color:var(--ink);padding:max(48px,env(safe-area-inset-top)) 22px 40px}.op-first>div{max-width:460px;margin:0 auto;display:grid;gap:14px}.op-first h1{font-size:22px;margin:0}.op-first input{font:inherit;font-size:16px;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink);width:100%;box-sizing:border-box}';

  /** 鍵がないとき（リンクの # のうしろが消えた、直接開いたなど）：リンクを貼ってもらう */
  function first() {
    const el = document.createElement('div');
    el.className = 'op-first';
    el.innerHTML = '<div><h1>しおりのリンクを貼ってください</h1><p>旅のメンバーから送られた「オフライン版」のリンクを、ここに貼ると開きます。リンクは、しおりの右上の歯車（旅の設定）の「飛行機でも使う」にあります。</p>' +
      '<input id="opKey" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="しおりのリンク" placeholder="https://…"><button type="button" class="btn primary" id="opGo">開く</button><p id="opMsg" role="alert"></p></div>';
    document.body.appendChild(el);
    const go = () => {
      const k = keyFrom($('#opKey').value);
      if (!k) { $('#opMsg').textContent = 'しおりのリンクではないようです。リンクを全部コピーして貼ってください。'; return; }
      set('shioriKey', k);
      location.replace(location.pathname + '#s=' + k);
      location.reload();
    };
    $('#opGo').addEventListener('click', go);
    $('#opKey').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  }

  function page(c) { return 'pages/' + c + '.html'; }

  window.SHIORI_OFF = {
    call, audio, page, prep,
    loadBox: () => { const b = json('tripOutbox', []); return Array.isArray(b) ? b : []; },
    saveBox: list => set('tripOutbox', JSON.stringify(list)),
    ready(h) {
      H = h;
      const s = document.createElement('style'); s.textContent = CSS; document.head.appendChild(s);
      if (!key) { first(); return; }
      const b = document.createElement('button');
      b.type = 'button'; b.id = 'opBtn'; b.className = 'icon-btn';
      b.innerHTML = '<svg class="ico" viewBox="0 0 24 24"><path transform="rotate(45 12 12)" d="M12 1.8c.9 0 1.5 1.3 1.5 2.8v4.6l8 4.9v2l-8-2.4-.3 4.5 2.3 1.7v1.5L12 20.5l-3.5.9v-1.5l2.3-1.7-.3-4.5-8 2.4v-2l8-4.9V4.6c0-1.5.6-2.8 1.5-2.8z"/></svg>';
      b.addEventListener('click', prep);
      $('.top-actions').insertBefore(b, $('.top-actions').lastElementChild);
      mark();
    },
  };

  /* ───────── 保存係（sw.js） ───────── */
  if ('serviceWorker' in navigator) {
    const had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then(reg => {
      setInterval(() => { if (navigator.onLine !== false) reg.update().catch(() => {}); }, 30 * 60000);
    }, () => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && H) H.toast('新しい版を保存しました。次に開いたときから使われます'); });
  }
  // Android は、アプリとして入れられるように名前とアイコンの札をつける。iPhone では札をつけると住所の # のうしろ（鍵）が消えるので、つけない
  if (!IOS) { const l = document.createElement('link'); l.rel = 'manifest'; l.href = 'manifest.webmanifest'; document.head.appendChild(l); }
})();
