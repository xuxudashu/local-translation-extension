/* 本地翻译 v1.1：用 Chrome 内置的 Translator API 逐段翻译网页。
   - 模型下载一次后常驻，之后完全离线、单段几十毫秒
   - v1.1：自动识别源语言；长段自动切块；缓存 LRU；连发/动态内容更稳；避免自己触发自己
*/
(() => {
  if (window.__LT_INSTALLED__) return;
  window.__LT_INSTALLED__ = true;

  const CACHE_KEY = 'lt_cache_v2';
  const SRC_KEY = 'lt_src_lang';
  const TGT_KEY = 'lt_tgt_lang';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'VIDEO', 'AUDIO']);
  const BLOCK_SELECTOR = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,dd,dt,figcaption,td,th,summary';
  const OWN_SELECTOR = '.lt-block,#lt-tip,#lt-fab,#lt-panel';

  let active = false;
  let translator = null;
  let translatorLang = '';
  let runId = 0;
  let observer = null;
  let srcLang = localStorage.getItem(SRC_KEY) || 'en';
  let tgtLang = localStorage.getItem(TGT_KEY) || 'zh';
  const marks = new Set();

  // ---------- 缓存（LRU：命中就挪到最后） ----------
  function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function loadCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { return {}; }
  }
  function saveCache(c) {
    try {
      const keys = Object.keys(c);
      if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete c[k];
      localStorage.setItem(CACHE_KEY, JSON.stringify(c));
    } catch { /* 配额满了就算了 */ }
  }
  const cache = loadCache();
  function cacheGet(k) {
    const v = cache[k];
    if (v) { delete cache[k]; cache[k] = v; }
    return v;
  }
  function cacheSet(k, v) { cache[k] = v; }

  // ---------- UI ----------
  const css = document.createElement('style');
  css.textContent = `
    #lt-fab{position:fixed;right:18px;bottom:18px;z-index:2147483646;width:40px;height:40px;border-radius:50%;
      background:#1a6dff;color:#fff;font:600 15px/40px -apple-system,sans-serif;text-align:center;cursor:pointer;
      box-shadow:0 4px 14px rgba(0,0,0,.28);user-select:none;opacity:.85;transition:opacity .2s,transform .2s}
    #lt-fab:hover{opacity:1;transform:scale(1.06)}
    #lt-fab.lt-on{background:#12a150}
    #lt-panel{position:fixed;right:18px;bottom:68px;z-index:2147483647;background:rgba(28,28,32,.94);color:#fff;
      font:12px/1.6 -apple-system,sans-serif;padding:8px 12px;border-radius:8px;display:none;max-width:280px}
    .lt-block{margin:.45em 0 .9em;padding-left:.65em;border-left:2px solid rgba(40,120,255,.5);color:inherit;opacity:.94;white-space:pre-wrap}
    .lt-block.lt-fail{border-left-color:#d33;opacity:.6}
    #lt-tip{position:fixed;z-index:2147483647;display:none;max-width:min(460px,86vw);max-height:46vh;overflow:auto;
      background:rgba(24,24,28,.96);color:#f4f4f6;font:14px/1.7 -apple-system,"PingFang SC",sans-serif;
      padding:10px 13px;border-radius:9px;box-shadow:0 10px 30px rgba(0,0,0,.36);pointer-events:none;
      white-space:pre-wrap;word-break:break-word}
    #lt-tip .lt-tip-tag{display:block;font-size:10px;color:#7ea8ff;letter-spacing:.08em;margin-bottom:4px}
  `;
  document.documentElement.appendChild(css);

  const fab = document.createElement('div');
  fab.id = 'lt-fab';
  fab.title = '本地翻译（断网可用）· Alt+T 开关';
  fab.textContent = '译';
  const panel = document.createElement('div');
  panel.id = 'lt-panel';
  document.documentElement.append(fab, panel);

  let hideTimer = null;
  function say(msg, sticky = false) {
    panel.textContent = msg;
    panel.style.display = 'block';
    clearTimeout(hideTimer);
    if (!sticky) hideTimer = setTimeout(() => (panel.style.display = 'none'), 2200);
  }

  // ---------- 文本筛选 ----------
  function cjkRatio(s) {
    const t = s.replace(/\s/g, '');
    if (!t) return 0;
    const m = t.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/g);
    return m ? m.length / t.length : 0;
  }
  function usable(el) {
    if (!el || SKIP_TAGS.has(el.tagName)) return false;
    if (el.closest(`${OWN_SELECTOR},pre,code`)) return false;
    if (el.closest('[translate="no"], [contenteditable="true"]')) return false;
    if (el.dataset.ltDone === '1') return false;
    if (!el.getClientRects().length) return false;
    const text = (el.innerText || '').trim();
    if (text.length < 2 || text.length > 6000) return false;
    if (cjkRatio(text) > 0.25) return false;
    if (!/[A-Za-z\u00C0-\u024F\u3040-\u30ff\uac00-\ud7af]/.test(text)) return false;
    return true;
  }
  function collect(root = document.body, opts = {}) {
    const out = [];
    for (const el of root.querySelectorAll(BLOCK_SELECTOR)) if (usable(el)) out.push(el);
    if (opts.skipChrome) { /* 保留接口 */ }
    // 没有语义标签的站点：补充“纯文本 div”
    for (const el of root.querySelectorAll('div')) {
      if (el.childElementCount > 6) continue;
      if (el.querySelector('p,li,div,section,article,h1,h2,h3,h4,h5,h6')) continue;
      if (usable(el)) out.push(el);
    }
    return out;
  }

  // 悬停目标：优先语义块（p/li/...），否则向上找最近的“块级文字容器”
  const NO_TEXT_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'UL', 'OL', 'TABLE', 'TBODY', 'TR']);

  function resolveHoverTarget(start) {
    if (!(start instanceof Element)) return null;
    if (start.closest('#lt-fab,#lt-panel,#lt-tip')) return null;
    const block = start.closest(BLOCK_SELECTOR);
    if (block && usable(block)) return block;

    let el = start;
    for (let depth = 0; el && depth < 10; depth++, el = el.parentElement) {
      if (!el || NO_TEXT_TAGS.has(el.tagName)) return null;
      if (el.closest('pre,code')) return null;
      if (el.childElementCount > 14) return null;
      if (getComputedStyle(el).display.startsWith('inline')) continue; // 行内元素往上找
      const text = (el.innerText || '').trim();
      if (text.length < 12) continue;
      if (text.length > 1200) return null;
      if (el.querySelectorAll('p,li,h1,h2,h3,h4,h5,h6,blockquote,div,section,article').length > 8) return null;
      if (!el.getClientRects().length) return null;
      if (cjkRatio(text) > 0.25) return null;
      if (!/[A-Za-z]/.test(text)) return null;
      return el;
    }
    return null;
  }

  // ---------- 悬停单段翻译 ----------
  const HOVER_KEY = 'lt_hover';
  const HOVER_DELAY = 420;
  let hoverOn = localStorage.getItem(HOVER_KEY) !== '0';
  let hoverTimer = null;
  let hoverEl = null;
  let hoverSeq = 0;
  let tipEl = null;
  let lastSave = 0;

  function tipBox() {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.id = 'lt-tip';
      document.documentElement.appendChild(tipEl);
    }
    return tipEl;
  }

  function hideTip() {
    if (tipEl) tipEl.style.display = 'none';
  }

  function placeTip(anchor) {
    const t = tipBox();
    const r = anchor.getBoundingClientRect();
    t.style.display = 'block';
    t.style.visibility = 'hidden';
    t.style.left = '0px';
    t.style.top = '0px';
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    let left = Math.min(Math.max(12, r.left), window.innerWidth - w - 12);
    let top = r.top - h - 10;
    if (top < 10) top = Math.min(r.bottom + 10, window.innerHeight - h - 10);
    t.style.left = `${Math.round(left)}px`;
    t.style.top = `${Math.round(top)}px`;
    t.style.visibility = 'visible';
  }

  function showTip(text, anchor, loading = false) {
    const t = tipBox();
    t.textContent = text;
    if (!loading) {
      const tag = document.createElement('span');
      tag.className = 'lt-tip-tag';
      tag.textContent = '本地翻译';
      t.prepend(tag);
    }
    placeTip(anchor);
  }

  function resetHover() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
    hoverEl = null;
    hoverSeq++;
    hideTip();
  }

  async function hoverTranslate(el) {
    const text = (el.innerText || '').trim();
    if (!text) return;
    const key = hash(srcLang + '|' + tgtLang + '|' + text);
    const hit = cacheGet(key);
    if (hit) { showTip(hit, el); return; }

    if (!translator || translatorLang !== srcLang) {
      let state = 'unavailable';
      try {
        state = await Translator.availability({ sourceLanguage: srcLang, targetLanguage: tgtLang });
      } catch { /* ignore */ }
      if (state !== 'available') {
        showTip('先在本页任意位置点一下（或点右下角「译」），之后悬停就能翻', el);
        return;
      }
      try {
        translator = await createTranslator();
        translatorLang = srcLang;
      } catch (err) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          translator = await createTranslator();
          translatorLang = srcLang;
        } catch (err2) {
          console.warn('[本地翻译] 悬停翻译初始化失败', err, err2);
          showTip('模型还在准备中，过几秒再悬停一次', el);
          return;
        }
      }
    }

    const seq = hoverSeq;
    try {
      const out = await translateText(text);
      if (seq !== hoverSeq || hoverEl !== el) return; // 鼠标已经移走了
      if (out) {
        cacheSet(key, out);
        if (Date.now() - lastSave > 4000) { lastSave = Date.now(); saveCache(cache); }
        showTip(out, el);
      }
    } catch (err) {
      if (seq === hoverSeq) showTip('这段翻译失败了，换一段试试', el);
    }
  }

  let moveRaf = 0;
  let moveEvent = null;
  function handleMove(e) {
    if (!hoverOn || active) return;
    if (e.buttons) { resetHover(); return; } // 正在拖选文字
    const el = resolveHoverTarget(e.target);
    if (!el) { if (hoverEl) resetHover(); return; }
    if (el === hoverEl) return;
    clearTimeout(hoverTimer);
    hideTip();
    hoverEl = el;
    const seq = ++hoverSeq;
    hoverTimer = setTimeout(() => {
      if (seq !== hoverSeq) return;
      showTip('翻译中…', el, true);
      hoverTranslate(el);
    }, HOVER_DELAY);
  }
  document.addEventListener('mousemove', (e) => {
    moveEvent = e;
    if (moveRaf) return;
    moveRaf = requestAnimationFrame(() => { moveRaf = 0; if (moveEvent) handleMove(moveEvent); });
  }, { passive: true });

  document.addEventListener('mouseleave', resetHover);
  window.addEventListener('scroll', resetHover, { passive: true, capture: true });
  window.addEventListener('resize', resetHover, { passive: true });

  // Alt+H 开关悬停翻译
  window.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'h' || e.key === 'H')) {
      e.preventDefault();
      hoverOn = !hoverOn;
      localStorage.setItem(HOVER_KEY, hoverOn ? '1' : '0');
      resetHover();
      say(hoverOn ? '悬停翻译已开启' : '悬停翻译已关闭');
    }
  });

  // ---------- 翻译 ----------
  function render(el, text, ok = true) {
    const box = document.createElement('div');
    box.className = 'lt-block' + (ok ? '' : ' lt-fail');
    box.textContent = text;
    el.after(box);
    el.dataset.ltDone = '1';
    marks.add(el);
  }

  // 长文本按句子切块，避免单次请求过大失败
  function chunkText(text, max = 900) {
    if (text.length <= max) return [text];
    const parts = text.split(/(?<=[.!?…。！？；;])\s+|\n+/).filter(Boolean);
    const out = [];
    let buf = '';
    for (const p of parts) {
      if (p.length > max) {
        if (buf.trim()) { out.push(buf.trim()); buf = ''; }
        for (let i = 0; i < p.length; i += max) out.push(p.slice(i, i + max));
        continue;
      }
      if ((buf + ' ' + p).trim().length > max && buf.trim()) { out.push(buf.trim()); buf = ''; }
      buf = buf ? buf + ' ' + p : p;
    }
    if (buf.trim()) out.push(buf.trim());
    return out.length ? out : [text];
  }

  async function translateText(text) {
    const out = [];
    for (const c of chunkText(text)) {
      const key = hash(srcLang + '|' + tgtLang + '|' + c);
      let tr = cacheGet(key);
      if (!tr) tr = await translator.translate(c);
      if (tr && tr.trim()) { tr = tr.trim(); cacheSet(key, tr); out.push(tr); }
    }
    return out.join(' ');
  }

  async function translateAll(elements, progress, myRun = runId) {
    let done = 0;
    const total = elements.length;
    const queue = elements.slice();
    async function worker() {
      while (queue.length && myRun === runId) {
        const el = queue.shift();
        const text = (el.innerText || '').trim();
        if (!text || el.dataset.ltDone === '1') { done++; continue; }
        try {
          const out = await translateText(text);
          if (myRun !== runId) return; // 用户已经点了“还原”，别再往页面里插
          if (out) render(el, out);
        } catch (e) {
          if (myRun !== runId) return;
          console.warn('[本地翻译] 段落失败', e);
          render(el, '（这段翻译失败）', false);
        }
        done++;
        progress(done, total);
        if (done % 10 === 0) saveCache(cache);
      }
    }
    await Promise.all([worker(), worker()]);
    saveCache(cache);
  }

  let priming = false;
  // Chrome 要求“用户手势”才能激活本地模型；悬停不算手势。
  function primeTranslator() {
    if (translator || priming) return;
    priming = true;
    createTranslator()
      .then((t) => { translator = t; translatorLang = srcLang; })
      .catch((err) => { console.warn('[本地翻译] 预热失败，等下次点击重试', err); })
      .finally(() => { priming = false; });
  }
  document.addEventListener('pointerdown', primeTranslator, { capture: true });
  document.addEventListener('keydown', primeTranslator, { capture: true });
  document.addEventListener('click', primeTranslator, { capture: true });

  function createTranslator() {
    return Translator.create({
      sourceLanguage: srcLang,
      targetLanguage: tgtLang,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          if (e.total) say(`首次使用：下载本地模型 ${Math.round((e.loaded / e.total) * 100)}%`, true);
        });
      },
    });
  }

  // 首次使用要下载模型：create 可能先抛错，等模型落盘后再建一次
  async function ensureTranslator() {
    if (translator && translatorLang === srcLang) return translator;
    try {
      translator = await createTranslator();
      translatorLang = srcLang;
      return translator;
    } catch (err) {
      console.warn('[本地翻译] 首次创建失败，等待模型下载：', err);
    }
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      let state = 'unknown';
      try { state = await Translator.availability({ sourceLanguage: srcLang, targetLanguage: tgtLang }); } catch {}
      if (state === 'available') {
        try { translator = await createTranslator(); translatorLang = srcLang; return translator; } catch (e) { console.warn(e); }
      }
      say(`正在下载本地模型（${state === 'downloading' ? '下载中' : '准备中'}，${(i + 1) * 2}s）`, true);
    }
    throw new Error('模型还没下载完，请过一会儿再点一次');
  }

  // 自动检测页面主语言（Chrome 的 LanguageDetector）；失败回退到 en 或手动设置
  async function detectLang() {
    const manual = localStorage.getItem(SRC_KEY);
    if (manual) return manual;
    try {
      if (typeof LanguageDetector !== 'undefined') {
        const sample = (document.body.innerText || '').slice(0, 1500);
        if (sample && sample.length > 20) {
          if (LanguageDetector.availability) {
            const a = await LanguageDetector.availability();
            if (a === 'unavailable') throw new Error('detector unavailable');
          }
          const det = await LanguageDetector.create();
          const res = await det.detect(sample);
          if (res && res[0] && res[0].detectedLanguage) return res[0].detectedLanguage.split('-')[0];
        }
      }
    } catch { /* fallthrough */ }
    return srcLang || 'en';
  }

  async function startTranslation() {
    resetHover();
    fab.classList.add('lt-on');
    say('正在准备本地翻译模型…', true);
    try {
      const detected = await detectLang();
      if (detected && detected !== srcLang) { srcLang = detected; translator = null; translatorLang = ''; }
      if (tgtLang === srcLang || (srcLang === 'zh' && !localStorage.getItem(TGT_KEY))) {
        say('这个页面已经是中文了');
        fab.classList.remove('lt-on');
        return;
      }
      await ensureTranslator();
    } catch (err) {
      fab.classList.remove('lt-on');
      say('本地翻译不可用：' + (err?.message || err), true);
      console.error('[本地翻译]', err);
      return;
    }

    const blocks = collect();
    if (!blocks.length) { say('这个页面没有找到可翻译的正文'); fab.classList.remove('lt-on'); return; }
    active = true;
    const myRun = ++runId;
    await translateAll(blocks, (d, t) => say(`翻译中 ${d}/${t}`, true), myRun);
    if (myRun !== runId) return;
    say(`已翻译 ${marks.size} 段（${srcLang}→${tgtLang}）· 再点一次还原`);

    observer = new MutationObserver((records) => {
      if (!active) return;
      // 只关心我们自己插进去的 .lt-block 以外的动态内容，避免自我触发
      let relevant = false;
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType === 1 && (n.classList.contains('lt-block') || n.id === 'lt-panel' || n.id === 'lt-tip')) continue;
          relevant = true;
          break;
        }
        if (relevant) break;
      }
      if (!relevant) return;
      clearTimeout(observer._t);
      observer._t = setTimeout(async () => {
        const more = collect();
        if (more.length) await translateAll(more, (d, t) => say(`补译 ${d}/${t}`, true), runId);
      }, 600);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function stopTranslation() {
    active = false;
    runId++;
    observer?.disconnect();
    observer = null;
    document.querySelectorAll('.lt-block').forEach((n) => n.remove());
    marks.forEach((el) => delete el.dataset.ltDone);
    marks.clear();
    fab.classList.remove('lt-on');
    say('已还原原文');
  }

  fab.addEventListener('click', () => {
    resetHover();
    if (active) stopTranslation();
    else startTranslation();
  });

  // 快捷键：Alt+T
  window.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 't' || e.key === 'T')) {
      e.preventDefault();
      active ? stopTranslation() : startTranslation();
    }
  });
})();
