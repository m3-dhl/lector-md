(() => {
  'use strict';
  const host = window.chrome && window.chrome.webview;
  const send = (m) => { if (host) host.postMessage(JSON.stringify(m)); };
  const $ = (id) => document.getElementById(id);
  // Rótulo de un botón (tooltip propio + lector de pantalla), también después del primer paso del ratón.
  function setLabel(b, text) {
    if (b.dataset.tip !== undefined) { b.dataset.tip = text; b.setAttribute('aria-label', text); }
    else b.title = text;
  }
  const root = document.documentElement;
  const view = $('view'), empty = $('empty'), tocList = $('tocList'), tabsBar = $('tabs');

  /** @type {Map<number, {id:number, host:string, name:string, path:string, el:HTMLElement, tabEl:HTMLElement, scroll:number, canBack:boolean}>} */
  const tabs = new Map();
  let active = null;
  let headings = [];

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* sin almacenamiento */ } }
  };

  marked.setOptions({ gfm: true, breaks: false });

  /* ---------------- tema ---------------- */
  const THEMES = ['auto', 'light', 'dark'];
  const THEME_NAME = { auto: 'automático (sistema)', light: 'claro', dark: 'oscuro' };
  const THEME_ICON = {
    auto: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" class="fill"/>',
    light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    dark: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>'
  };
  const mq = matchMedia('(prefers-color-scheme: dark)');
  let theme = THEMES.includes(store.get('theme')) ? store.get('theme') : 'auto';

  function applyTheme() {
    root.dataset.theme = theme;
    const dark = theme === 'dark' || (theme === 'auto' && mq.matches);
    $('hlLight').disabled = dark;
    $('hlDark').disabled = !dark;
    $('icoTheme').innerHTML = THEME_ICON[theme];
    setLabel($('btnTheme'), 'Tema: ' + THEME_NAME[theme]);
    send({ type: 'theme', dark });
  }
  mq.addEventListener('change', applyTheme);
  $('btnTheme').addEventListener('click', () => {
    theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
    store.set('theme', theme);
    applyTheme();
    toast('Tema ' + THEME_NAME[theme]);
  });

  /* ---------------- índice ---------------- */
  const narrow = () => innerWidth < 800;
  const sideOpen = () => document.body.classList.contains('toc-open');
  function setToc(open, remember = true) {
    document.body.classList.toggle('toc-open', open);
    $('btnToc').setAttribute('aria-pressed', String(open));
    if (remember) store.set('toc', open ? '1' : '0');
    if (open) { syncTree(); markActive(); }
  }
  const toggleToc = () => setToc(!sideOpen());
  $('btnToc').addEventListener('click', toggleToc);

  /* ---------------- pestañas del panel: índice / archivos ---------------- */
  let pane = store.get('pane') === 'files' ? 'files' : 'index';
  function setPane(p, remember = true) {
    pane = p;
    $('paneIndex').hidden = p !== 'index';
    $('paneFiles').hidden = p !== 'files';
    $('sideTabIndex').setAttribute('aria-selected', String(p === 'index'));
    $('sideTabFiles').setAttribute('aria-selected', String(p === 'files'));
    if (remember) store.set('pane', p);
    if (p === 'index') markActive();
    syncTree();
  }
  document.querySelectorAll('.side-tabs button').forEach((b) => {
    b.addEventListener('click', () => setPane(b.dataset.pane));
  });

  /* ---------------- árbol de carpetas ---------------- */
  const ICON_DIR = '<svg class="chev" viewBox="0 0 12 12"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>' +
    '<svg class="ico" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  const ICON_FILE = '<svg class="ico" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>';

  const tree = (() => {
    const ul = $('tree');
    const waiting = new Map();
    let root = null, parent = null, reqN = 0, busy = Promise.resolve();
    const norm = (p) => String(p || '').toLowerCase().replace(/\\+$/, '');
    const inside = (p, dir) => { const a = norm(p), b = norm(dir); return a === b || a.startsWith(b + '\\'); };

    function list(path) {
      return new Promise((resolve) => {
        const req = String(++reqN);
        waiting.set(req, resolve);
        send({ type: 'listDir', path, req });
        setTimeout(() => {
          if (waiting.delete(req)) resolve({ path, name: path, error: true, dirs: [], files: [] });
        }, 20000);
      });
    }
    function onDir(m) {
      const r = waiting.get(m.req);
      if (r) { waiting.delete(m.req); r(m); }
    }

    function note(container, text) {
      const li = document.createElement('li');
      li.className = 'note';
      li.textContent = text;
      container.appendChild(li);
    }

    function fill(container, d) {
      container.innerHTML = '';
      if (d.error) { note(container, 'Sin acceso a esta carpeta'); return; }
      if (!d.dirs.length && !d.files.length) { note(container, 'Sin documentos Markdown'); return; }
      for (const dir of d.dirs) {
        const li = document.createElement('li');
        li.className = 'dir';
        li.dataset.path = dir.path;
        li.setAttribute('role', 'treeitem');
        li.setAttribute('aria-expanded', 'false');
        const row = document.createElement('div');
        row.className = 'row';
        row.tabIndex = 0;
        row.title = dir.path;
        row.innerHTML = ICON_DIR + '<span class="label"></span>';
        row.querySelector('.label').textContent = dir.name;
        row.addEventListener('click', () => toggle(li));
        row.addEventListener('dblclick', (e) => { e.preventDefault(); go(dir.path); });
        const sub = document.createElement('ul');
        sub.hidden = true;
        li.append(row, sub);
        container.appendChild(li);
      }
      for (const f of d.files) {
        const li = document.createElement('li');
        li.className = 'file';
        li.dataset.path = f.path;
        li.setAttribute('role', 'treeitem');
        const row = document.createElement('div');
        row.className = 'row';
        row.tabIndex = 0;
        row.title = f.path;
        row.innerHTML = ICON_FILE + '<span class="label"></span>';
        row.querySelector('.label').textContent = f.name;
        row.addEventListener('click', () => send({ type: 'openFile', path: f.path }));
        li.appendChild(row);
        container.appendChild(li);
      }
    }

    async function toggle(li, open) {
      const want = open === undefined ? !li.classList.contains('expanded') : open;
      const sub = li.querySelector(':scope > ul');
      if (want && !li.dataset.loaded) {
        fill(sub, await list(li.dataset.path));
        li.dataset.loaded = '1';
      }
      li.classList.toggle('expanded', want);
      li.setAttribute('aria-expanded', String(want));
      sub.hidden = !want;
      if (want) markOpen();
    }

    async function setRoot(path) {
      let d = await list(path);
      if (d.error && path) d = await list('');
      root = d.path;
      parent = d.parent;
      store.set('treeRoot', root);
      $('treeRoot').textContent = d.name;
      $('treeRoot').title = d.path;
      $('treeUp').disabled = !parent;
      fill(ul, d);
      markOpen();
    }

    // Abre la cadena de carpetas desde la raíz hasta la del documento
    async function expandTo(dir) {
      const segs = dir.replace(/\\+$/, '').slice(root.replace(/\\+$/, '').length).split('\\').filter(Boolean);
      let container = ul, cur = norm(root);
      for (const seg of segs) {
        cur += '\\' + seg.toLowerCase();
        const li = [...container.children].find((x) => x.classList.contains('dir') && norm(x.dataset.path) === cur);
        if (!li) return false; // carpeta oculta o fuera del límite: no se llega bajando
        await toggle(li, true);
        container = li.querySelector(':scope > ul');
      }
      return true;
    }

    function reveal(docPath, docDir, force) {
      busy = busy.then(async () => {
        if (!docDir) return;
        if (force || !root || !inside(docDir, root)) await setRoot(docDir);
        if (!(await expandTo(docDir))) { await setRoot(docDir); }
        markOpen();
        const cur = ul.querySelector('.row.current');
        if (cur) cur.scrollIntoView({ block: 'nearest' });
      }).catch(() => {});
      return busy;
    }

    function go(path) {
      busy = busy.then(() => setRoot(path)).catch(() => {});
      return busy;
    }

    function refresh() {
      busy = busy.then(async () => {
        const open = [...ul.querySelectorAll('li.dir.expanded')].map((li) => li.dataset.path)
          .sort((a, b) => a.length - b.length);
        await setRoot(root || '');
        for (const p of open) {
          const li = [...ul.querySelectorAll('li.dir')].find((x) => norm(x.dataset.path) === norm(p));
          if (li) await toggle(li, true);
        }
        markOpen();
      }).catch(() => {});
      return busy;
    }

    function markOpen() {
      const t = tabs.get(active);
      const cur = t ? norm(t.path) : '';
      const open = new Set([...tabs.values()].map((x) => norm(x.path)));
      ul.querySelectorAll('li.file').forEach((li) => {
        const p = norm(li.dataset.path);
        const row = li.firstElementChild;
        row.classList.toggle('current', p === cur);
        row.classList.toggle('open-doc', open.has(p));
      });
      markRecent();
    }

    return {
      onDir, reveal, go, refresh, markOpen,
      get root() { return root; },
      get parent() { return parent; }
    };
  })();

  /* ---------------- recientes (encima del árbol) ---------------- */
  const recentList = $('recentList');
  let recentOpen = store.get('recentOpen') !== '0';
  function setRecentOpen(open) {
    recentOpen = open;
    $('recentHead').setAttribute('aria-expanded', String(open));
    recentList.hidden = !open;
    store.set('recentOpen', open ? '1' : '0');
  }
  $('recentHead').addEventListener('click', () => setRecentOpen(!recentOpen));
  setRecentOpen(recentOpen);

  let lastRecent = [];
  function onRecent(m) {
    const items = Array.isArray(m.items) ? m.items : [];
    lastRecent = items;
    recentList.replaceChildren();
    for (const it of items) {
      const li = document.createElement('li');
      li.className = 'file';
      li.dataset.path = it.path;
      const row = document.createElement('div');
      row.className = 'row';
      row.tabIndex = 0;
      row.title = it.path;
      row.innerHTML = ICON_FILE + '<span class="label"></span><span class="where"></span>' +
        '<button type="button" class="icon xs forget" title="Quitar de recientes">' +
        '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg></button>';
      row.querySelector('.label').textContent = it.name;
      row.querySelector('.where').textContent = it.dir;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.forget')) { send({ type: 'forgetRecent', path: it.path }); return; }
        send({ type: 'openFile', path: it.path });
      });
      li.appendChild(row);
      recentList.appendChild(li);
    }
    $('recent').hidden = !items.length;
    markRecent();
  }

  function markRecent() {
    const t = tabs.get(active);
    const norm = (p) => String(p || '').toLowerCase();
    const cur = t ? norm(t.path) : '';
    const open = new Set([...tabs.values()].map((x) => norm(x.path)));
    recentList.querySelectorAll('li.file').forEach((li) => {
      const p = norm(li.dataset.path);
      li.firstElementChild.classList.toggle('current', p === cur);
      li.firstElementChild.classList.toggle('open-doc', open.has(p));
    });
  }

  // Enter o espacio sobre una fila enfocada = clic; flechas para moverse entre filas.
  $('paneFiles').addEventListener('keydown', (e) => {
    const row = e.target.closest('.row');
    if (!row || e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rows = [...$('paneFiles').querySelectorAll('.row')].filter((r) => r.offsetParent);
      const i = rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1);
      if (rows[i]) { e.preventDefault(); rows[i].focus(); }
    }
  });

  function syncTree() {
    if (pane !== 'files' || !sideOpen()) return;
    const t = tabs.get(active);
    if (t) tree.reveal(t.path, t.dir, false);
    else if (!tree.root) tree.go(store.get('treeRoot') || '');
  }

  $('treeUp').addEventListener('click', () => { if (tree.parent) tree.go(tree.parent); });
  $('treeRefresh').addEventListener('click', () => tree.refresh());
  $('treeExplore').addEventListener('click', () => { if (tree.root) send({ type: 'explore', path: tree.root }); });
  $('treeLocate').addEventListener('click', () => {
    const t = tabs.get(active);
    if (t) tree.reveal(t.path, t.dir, true);
  });

  function slugify(text, used) {
    const base = text.trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-') || 'seccion';
    let slug = base, n = 1;
    while (used.has(slug)) slug = base + '-' + n++;
    used.add(slug);
    return slug;
  }

  function buildToc(el) {
    headings = el ? [...el.querySelectorAll('h1, h2, h3, h4, h5, h6')] : [];
    tocList.innerHTML = '';
    activeIdx = -1;
    for (const h of headings) {
      const li = document.createElement('li');
      li.className = 'l' + h.tagName[1];
      const a = document.createElement('a');
      a.href = '#' + encodeURIComponent(h.id.slice(ID_PREFIX.length));
      a.textContent = h.textContent;
      a.title = h.textContent;
      li.appendChild(a);
      tocList.appendChild(li);
    }
    $('tocEmpty').hidden = headings.length > 0;
    $('tocEmpty').textContent = el ? 'Este documento no tiene títulos.' : 'No hay ningún documento abierto.';
    markActive();
  }

  // Título activo del índice: búsqueda binaria (O(log n) lecturas de layout) y como mucho una vez por fotograma.
  let activeIdx = -1, scrollQueued = false;
  function markActive() {
    scrollQueued = false;
    if (!headings.length || pane !== 'index' || !sideOpen()) return;
    let lo = 0, hi = headings.length - 1, idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (headings[mid].getBoundingClientRect().top < 100) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (idx === activeIdx) return;
    const items = tocList.children;
    if (items[activeIdx]) items[activeIdx].firstChild.classList.remove('active');
    if (items[idx]) items[idx].firstChild.classList.add('active');
    activeIdx = idx;
  }
  addEventListener('scroll', () => {
    if (!scrollQueued) { scrollQueued = true; requestAnimationFrame(markActive); }
  }, { passive: true });

  const ID_PREFIX = 'u-';
  function scrollToId(id) {
    const t = tabs.get(active);
    if (!t || !id) return;
    if (id.startsWith(ID_PREFIX) && !t.el.querySelector('#' + CSS.escape(ID_PREFIX + id))) id = id.slice(ID_PREFIX.length);
    const el = t.el.querySelector('#' + CSS.escape(ID_PREFIX + id)) || t.el.querySelector('[name="' + CSS.escape(id) + '"]');
    if (el) el.scrollIntoView({ block: 'start' });
  }

  /* ---------------- pestañas ---------------- */
  const X_ICON = '<svg viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6"/></svg>';

  function ensureTab(id) {
    let t = tabs.get(id);
    if (t) return t;
    const el = document.createElement('article');
    el.className = 'md';
    el.hidden = true;
    view.appendChild(el);

    const tabEl = document.createElement('div');
    tabEl.className = 'tab';
    tabEl.setAttribute('role', 'tab');
    tabEl.dataset.id = String(id);
    tabEl.innerHTML = '<span class="name"></span><button class="x" title="Cerrar (Ctrl+W)">' + X_ICON + '</button>';
    tabEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.x')) return;
      activate(id);
      startDrag(e, tabEl);
    });
    tabEl.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(id); } });
    tabEl.querySelector('.x').addEventListener('click', (e) => { e.stopPropagation(); closeTab(id); });
    tabsBar.appendChild(tabEl);

    // source: texto actual (con \n) · saved: lo que hay en disco · eol: fin de línea original
    t = { id, host: '', name: '', path: '', el, tabEl, scroll: 0, canBack: false,
      source: '', saved: '', eol: '\n', editing: false, ta: null, dirty: false, conflict: null, timer: 0, savedAt: 0 };
    tabs.set(id, t);
    return t;
  }

  function activate(id) {
    const t = tabs.get(id);
    if (!t) return;
    if (active !== null && active !== id) {
      const old = tabs.get(active);
      if (old) { old.scroll = scrollY; old.el.hidden = true; old.tabEl.classList.remove('active'); old.tabEl.setAttribute('aria-selected', 'false'); }
    }
    active = id;
    empty.hidden = true;
    t.el.hidden = false;
    t.tabEl.classList.add('active');
    t.tabEl.setAttribute('aria-selected', 'true');
    t.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    buildToc(t.el);
    applyEdit(t);
    scrollTo(0, t.scroll);
    document.title = t.name;
    $('btnBack').hidden = !t.canBack;
    send({ type: 'activate', tab: id });
    tree.markOpen();
    syncTree();
  }

  function closeTab(id, force) {
    const t = tabs.get(id);
    if (!t) return;
    if (t.ta) refreshPreview(t);
    // Con cambios sin guardar, la app pregunta (Guardar / No guardar / Cancelar).
    if (!force && t.dirty) { activate(id); send({ type: 'askClose', tab: id }); return; }
    const order = tabOrder();
    const idx = order.indexOf(id);
    clearTimeout(t.timer);
    if (t.ta) t.ta.remove();
    t.el.remove();
    t.tabEl.remove();
    tabs.delete(id);
    send({ type: 'closeTab', tab: id });
    if (active === id) {
      active = null;
      const next = order[idx + 1] ?? order[idx - 1];
      if (next !== undefined) activate(next); else showEmpty();
    }
    tree.markOpen();
  }

  function showEmpty() {
    active = null;
    empty.hidden = false;
    buildToc(null);
    applyEdit(null);
    $('btnBack').hidden = true;
    document.title = 'Lector MD';
    scrollTo(0, 0);
    send({ type: 'activate', tab: 0 });
  }

  /** Ids de las pestañas en el orden en que se ven. */
  function tabOrder() {
    return [...tabsBar.children].map((el) => Number(el.dataset.id));
  }

  function orderChanged() {
    send({ type: 'order', order: tabOrder().join(',') });
  }

  // Arrastrar una pestaña la recoloca; las demás se apartan en cuanto cruza su mitad.
  function startDrag(e, tabEl) {
    const startX = e.clientX;
    let dragging = false, moved = false;
    const move = (ev) => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 5) return;
        dragging = true;
        tabEl.classList.add('dragging');
        document.body.classList.add('tab-drag');
      }
      tabEl.style.transform = '';
      const x = ev.clientX;
      // Un movimiento rápido puede cruzar varias pestañas de golpe. Siempre se mueve la vecina:
      // sacar del DOM la pestaña arrastrada le quitaría la captura del puntero y cortaría el arrastre.
      for (let prev; (prev = tabEl.previousElementSibling) && x < prev.getBoundingClientRect().left + prev.offsetWidth / 2;) {
        tabsBar.insertBefore(prev, tabEl.nextElementSibling); moved = true;
      }
      for (let next; (next = tabEl.nextElementSibling) && x > next.getBoundingClientRect().left + next.offsetWidth / 2;) {
        tabsBar.insertBefore(next, tabEl); moved = true;
      }
      // La pestaña sigue al puntero (desde su hueco actual) sin salirse de la barra.
      const slot = tabEl.getBoundingClientRect();
      const bar = tabsBar.getBoundingClientRect();
      let dx = originLeft + (x - startX) - slot.left;
      dx = Math.max(bar.left - slot.left, Math.min(bar.right - slot.right, dx));
      tabEl.style.transform = 'translateX(' + dx + 'px)';
    };
    const originLeft = tabEl.getBoundingClientRect().left;
    const end = () => {
      tabEl.removeEventListener('pointermove', move);
      tabEl.removeEventListener('pointerup', end);
      tabEl.removeEventListener('pointercancel', end);
      tabEl.removeEventListener('lostpointercapture', end);
      tabEl.style.transform = '';
      tabEl.classList.remove('dragging');
      document.body.classList.remove('tab-drag');
      if (moved) { tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); orderChanged(); }
    };
    tabEl.setPointerCapture(e.pointerId);
    tabEl.addEventListener('pointermove', move);
    tabEl.addEventListener('pointerup', end);
    tabEl.addEventListener('pointercancel', end);
    tabEl.addEventListener('lostpointercapture', end);
  }

  // Ctrl+Mayús+RePág / AvPág: mueve la pestaña activa una posición.
  function moveActive(step) {
    const t = tabs.get(active);
    if (!t) return;
    const el = t.tabEl;
    if (step < 0 && el.previousElementSibling) tabsBar.insertBefore(el, el.previousElementSibling);
    else if (step > 0 && el.nextElementSibling) tabsBar.insertBefore(el.nextElementSibling, el);
    else return;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    orderChanged();
  }

  function cycle(step) {
    const order = tabOrder();
    if (order.length < 2) return;
    const i = order.indexOf(active);
    activate(order[(i + step + order.length) % order.length]);
  }

  /* ---------------- render ---------------- */
  let highlighter = null;
  function loadHighlighter() {
    if (!highlighter) {
      highlighter = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = 'highlight.min.js';
        s.onload = resolve;
        s.onerror = resolve;
        document.head.appendChild(s);
      });
    }
    return highlighter;
  }

  // Lista blanca: solo lo que produce Markdown (y el HTML básico habitual en README).
  const PURIFY = {
    ALLOWED_TAGS: ['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del',
      'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i',
      'img', 'input', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub',
      'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'var'],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'width', 'height', 'align', 'colspan', 'rowspan', 'id', 'name',
      'class', 'start', 'type', 'checked', 'disabled', 'open', 'lang', 'dir'],
    ALLOW_DATA_ATTR: false
  };
  const PURIFY_FRAGMENT = Object.assign({ RETURN_DOM_FRAGMENT: true }, PURIFY);
  const allowedRemote = new Set(); // documentos cuyas imágenes externas ha aceptado el usuario (esta sesión)

  const ALERTS = { note: 'Nota', tip: 'Consejo', important: 'Importante', warning: 'Advertencia', caution: 'Precaución' };

  function postProcess(el, base, frontMatter, docPath) {
    if (frontMatter) {
      const d = document.createElement('details');
      d.className = 'frontmatter';
      d.innerHTML = '<summary>Metadatos</summary><pre></pre>';
      d.querySelector('pre').textContent = frontMatter;
      el.prepend(d);
    }

    // Avisos estilo GitHub: > [!NOTE]
    el.querySelectorAll('blockquote').forEach((bq) => {
      const p = bq.firstElementChild;
      if (!p || p.tagName !== 'P' || !p.firstChild || p.firstChild.nodeType !== 3) return;
      const m = p.firstChild.nodeValue.match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i);
      if (!m) return;
      const kind = m[1].toLowerCase();
      p.firstChild.nodeValue = p.firstChild.nodeValue.slice(m[0].length);
      if (p.firstChild.nodeValue === '' && p.childNodes[1] && p.childNodes[1].nodeName === 'BR') p.childNodes[1].remove();
      if (!p.textContent.trim() && !p.querySelector('img')) p.remove();
      bq.classList.add('alert', 'alert-' + kind);
      const t = document.createElement('div');
      t.className = 'alert-title';
      t.textContent = ALERTS[kind];
      bq.prepend(t);
    });

    // Solo casillas de tareas, y de solo lectura.
    el.querySelectorAll('input').forEach((i) => {
      if (i.type !== 'checkbox') i.remove(); else i.disabled = true;
    });

    // Imágenes: relativas → carpeta del documento. Solo https; nada de rutas con "\" (evita saltos a \\servidor).
    // Las externas no se cargan hasta que el usuario lo pide (privacidad: avisan al autor de que lo has abierto).
    const remote = [];
    el.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src') || '';
      let url = null;
      try { url = new URL(src, base); } catch { /* ruta inválida */ }
      const local = url && url.protocol === 'https:' && url.hostname.endsWith('.mdlector');
      const ok = url && ((url.protocol === 'https:' && !/%5c|\\/i.test(url.pathname)) ||
        (url.protocol === 'data:' && /^data:image\//i.test(url.href)));
      img.removeAttribute('src');
      if (!ok) return;
      img.loading = 'lazy';
      img.decoding = 'async';
      if (url.protocol === 'https:' && !local && !allowedRemote.has(docPath)) { remote.push([img, url.href]); return; }
      img.src = url.href;
    });
    if (remote.length) {
      const bar = document.createElement('div');
      bar.className = 'remote-note';
      bar.innerHTML = '<span></span><button type="button">Mostrar</button>';
      bar.firstChild.textContent = remote.length === 1
        ? 'Hay 1 imagen externa sin cargar (protege tu privacidad).'
        : 'Hay ' + remote.length + ' imágenes externas sin cargar (protege tu privacidad).';
      bar.lastChild.addEventListener('click', () => {
        allowedRemote.add(docPath);
        remote.forEach(([img, href]) => { img.src = href; });
        bar.remove();
      });
      el.prepend(bar);
    }

    // Resaltado de código (highlight.js se carga solo si hace falta) + botón copiar
    const langBlocks = el.querySelectorAll('pre > code[class*="language-"]');
    if (langBlocks.length) {
      loadHighlighter().then(() => langBlocks.forEach((code) => {
        try { hljs.highlightElement(code); } catch { /* lenguaje desconocido */ }
      }));
    }
    el.querySelectorAll('pre > code').forEach((code) => {
      const btn = document.createElement('button');
      btn.className = 'copy';
      btn.type = 'button';
      btn.textContent = 'Copiar';
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.innerText);
          btn.textContent = 'Copiado';
        } catch { btn.textContent = 'Error'; }
        setTimeout(() => { btn.textContent = 'Copiar'; }, 1400);
      });
      code.parentElement.appendChild(btn);
    });

    // Ids de títulos (para índice y enlaces #ancla)
    // Todos llevan el prefijo "u-": un id del documento nunca coincide con uno de la app (#editor, #toc, #bar…).
    el.querySelectorAll('[id]').forEach((x) => { x.id = ID_PREFIX + x.id; });
    const used = new Set();
    el.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
      if (!h.id) h.id = ID_PREFIX + slugify(h.textContent, used); else used.add(h.id.slice(ID_PREFIX.length));
    });
  }

  const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

  // Se sanea y procesa en un fragmento inerte (nada se descarga) y solo después se inserta en la página.
  // Pestaña nueva sin texto: en lugar de una vista previa vacía, se ofrece abrir un documento.
  function startCard() {
    const card = document.createElement('div');
    card.className = 'start-card'; // sin h1…h6: no debe salir en el índice
    card.innerHTML = '<div class="start-title">Documento nuevo</div>' +
      '<p>Escribe en el editor o abre un documento que ya exista.</p>' +
      '<button type="button" class="primary">Abrir archivo… <kbd>Ctrl</kbd>+<kbd>O</kbd></button>' +
      '<div class="start-recent" hidden><div class="start-sub">Recientes</div><ul></ul></div>';
    card.querySelector('button').addEventListener('click', () => send({ type: 'open' }));
    const items = lastRecent.slice(0, 5);
    const ul = card.querySelector('ul');
    for (const it of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = it.path;
      btn.innerHTML = ICON_FILE + '<span class="label"></span><span class="where"></span>';
      btn.querySelector('.label').textContent = it.name;
      btn.querySelector('.where').textContent = it.dir;
      btn.addEventListener('click', () => send({ type: 'openFile', path: it.path }));
      li.appendChild(btn);
      ul.appendChild(li);
    }
    card.querySelector('.start-recent').hidden = !items.length;
    return card;
  }

  // Pestaña cuyo archivo ya no existe (se ha borrado o movido): nombre en rojo y aviso en la información.
  function setMissing(t, missing) {
    t.missing = !!missing;
    t.tabEl.classList.toggle('missing', t.missing);
    t.tabEl.title = t.path + (t.missing ? '\nYa no existe en el disco' : '');
  }

  // Sesión restaurada con un archivo que ya no está: no hay texto que mostrar.
  function missingCard(t) {
    const card = document.createElement('div');
    card.className = 'start-card'; // sin h1…h6: no debe salir en el índice
    card.innerHTML = '<div class="start-title">El archivo ya no existe</div><p class="missing-path"></p>' +
      '<p>Se ha borrado o movido desde la última vez. Si vuelve a aparecer en esa ruta, se abrirá aquí.</p>';
    card.querySelector('p').textContent = t.path;
    return card;
  }

  function paint(t, text) {
    if (t.untitled && !text.trim()) { t.el.replaceChildren(startCard()); return; }
    if (t.missing && !text) { t.el.replaceChildren(missingCard(t)); return; }
    let frontMatter = '';
    const fm = text.match(FRONT_MATTER);
    if (fm) { frontMatter = fm[1]; text = text.slice(fm[0].length); }
    const frag = DOMPurify.sanitize(marked.parse(text), PURIFY_FRAGMENT);
    postProcess(frag, t.base, frontMatter, t.path);
    t.el.replaceChildren(frag);
  }

  function render(msg) {
    const t = ensureTab(msg.tab);
    const isActive = active === t.id;
    const raw = String(msg.text || '').replace(/^﻿/, '');
    const text = raw.replace(/\r\n?/g, '\n');
    const navigated = !!t.path && t.path !== msg.path;
    t.base = msg.base;
    t.dir = msg.dir;
    t.canBack = !!msg.canBack;
    if (!navigated && t.missing !== !!msg.missing) setMissing(t, msg.missing);

    if (!navigated && t.dirty) {
      // Lo que estás escribiendo nunca se pisa: si el disco trae otra cosa, se avisa.
      t.conflict = text !== t.saved ? text : null;
      if (t.conflict === null) send({ type: 'acceptDisk', tab: t.id }); // el disco coincide con tu base
      if (msg.activate) activate(t.id); else if (isActive) updateConflict();
      return;
    }
    // Eco del propio guardado (o el archivo no cambió mientras editas): nada que hacer.
    if (!navigated && t.path === msg.path && (t.editing || Date.now() - t.savedAt < 3000) && text === t.source && t.el.firstChild) {
      if (msg.activate) activate(t.id);
      return;
    }

    const ratio = msg.keepScroll && isActive ? scrollY / Math.max(1, root.scrollHeight - innerHeight) : null;
    t.name = msg.name;
    t.path = msg.path;
    t.tabEl.querySelector('.name').textContent = msg.name;
    setMissing(t, msg.missing);
    if (msg.untitled) {
      // Pestaña nueva en blanco: directamente a escribir.
      t.untitled = true;
      t.editing = true;
    } else if (t.untitled) {
      t.untitled = false;
      if (!msg.keepScroll) t.editing = false; // se abrió un archivo en ella (no es su primer guardado)
    }
    if (raw) t.eol = /\r\n/.test(raw) ? '\r\n' : '\n';
    t.saved = t.source = text;
    t.conflict = null;
    if (t.editing && !t.ta) createEditor(t);
    if (t.ta) {
      t.ta.placeholder = t.untitled ? 'Escribe en Markdown… o abre un archivo existente con Ctrl+O' : '';
      t.ta.setAttribute('aria-label', 'Texto Markdown de ' + t.name);
      if (t.ta.value !== text) setEditorText(t, text);
    }
    paint(t, text);
    if (!msg.keepScroll || navigated) t.scroll = 0;

    if (msg.activate || isActive) {
      activate(t.id);
      if (ratio !== null) {
        scrollTo(0, ratio * Math.max(1, root.scrollHeight - innerHeight));
        if (!msg.activate) toast('Actualizado');
      } else if (msg.hash) {
        requestAnimationFrame(() => scrollToId(msg.hash));
      }
    }
  }

  /* ---------------- editor ---------------- */
  // Texto a la izquierda y vista previa en vivo a la derecha. Caja de texto nativa: deshacer, buscar y
  // corrector vienen de serie. La página solo envía el texto; la app decide dónde se escribe.
  const editorBox = $('editor');

  function setDirty(t, d, force) {
    if (t.dirty === d && !force) return;
    t.dirty = d;
    t.tabEl.classList.toggle('dirty', d);
    if (t.id === active) $('btnSave').hidden = !d;
    send({ type: 'dirty', tab: t.id, dirty: d });
  }

  function setEditorText(t, text) {
    const ta = t.ta, s = ta.selectionStart, e = ta.selectionEnd, top = ta.scrollTop;
    ta.value = text;
    ta.setSelectionRange(Math.min(s, text.length), Math.min(e, text.length));
    ta.scrollTop = top;
  }

  function createEditor(t) {
    const ta = document.createElement('textarea');
    ta.spellcheck = true;
    ta.lang = 'es';
    ta.hidden = true;
    ta.setAttribute('aria-label', 'Texto Markdown de ' + t.name);
    ta.value = t.source;
    ta.addEventListener('input', () => {
      setDirty(t, true);
      // La vista previa se rehace tras una pausa (más larga cuanto mayor el documento).
      clearTimeout(t.timer);
      t.timer = setTimeout(() => refreshPreview(t),
        Math.max(Math.min(800, 120 + t.source.length / 4000), 2 * (t.paintMs || 0)));
    });
    ta.addEventListener('keydown', (e) => onEditorKey(e, ta));
    ta.addEventListener('scroll', () => syncScroll(t), { passive: true });
    editorBox.appendChild(ta);
    t.ta = ta;
  }

  function refreshPreview(t) {
    clearTimeout(t.timer);
    if (!t.ta || t.ta.value === t.source) { if (t.ta) setDirty(t, t.source !== t.saved); return; }
    t.source = t.ta.value;
    setDirty(t, t.source !== t.saved); // deshacer hasta lo guardado quita la marca
    const y = scrollY;
    const t0 = performance.now();
    paint(t, t.source);
    if (t.id === active) { buildToc(t.el); scrollTo(0, y); }
    t.paintMs = Math.min(5000, performance.now() - t0);
  }

  function syncScroll(t) {
    if (t.id !== active || !t.editing) return;
    const ta = t.ta, max = ta.scrollHeight - ta.clientHeight;
    scrollTo(0, (max > 0 ? ta.scrollTop / max : 0) * Math.max(0, root.scrollHeight - innerHeight));
  }

  function applyEdit(t) {
    const on = !!(t && t.editing);
    document.body.classList.toggle('editing', on);
    for (const x of tabs.values()) if (x.ta) x.ta.hidden = !(on && x === t);
    const b = $('btnEdit');
    b.hidden = !t;
    b.setAttribute('aria-pressed', String(on));
    setLabel(b, on ? 'Terminar de editar (Ctrl+E)' : 'Editar (Ctrl+E)');
    $('btnSave').hidden = !(t && t.dirty);
    updateConflict();
    if (on) t.ta.focus({ preventScroll: true });
  }

  function toggleEdit() {
    const t = tabs.get(active);
    if (!t) return;
    if (!t.ta) createEditor(t);
    if (t.editing) refreshPreview(t);
    t.editing = !t.editing;
    applyEdit(t);
    if (t.editing) syncScroll(t);
  }

  function updateConflict() {
    const t = tabs.get(active);
    $('conflict').hidden = !(t && t.conflict !== null);
  }
  $('conflictLoad').addEventListener('click', () => {
    const t = tabs.get(active);
    if (!t || t.conflict === null) return;
    t.saved = t.source = t.conflict;
    t.conflict = null;
    send({ type: 'acceptDisk', tab: t.id });
    if (t.ta) setEditorText(t, t.source);
    setDirty(t, false);
    paint(t, t.source);
    buildToc(t.el);
    updateConflict();
  });
  $('conflictKeep').addEventListener('click', () => {
    const t = tabs.get(active);
    if (!t || t.conflict === null) return;
    t.saved = t.conflict; // lo del disco pasa a ser la referencia; al guardar, se sobrescribe con lo tuyo
    t.conflict = null;
    send({ type: 'acceptDisk', tab: t.id });
    setDirty(t, t.source !== t.saved);
    updateConflict();
  });

  function save(t, then, saveAs) {
    if (!t) return;
    if (t.ta) refreshPreview(t);
    if (!t.dirty && !then && !saveAs && !t.untitled && !t.missing) { toast('Sin cambios que guardar'); return; }
    t.pendingSave = t.source;
    send({ type: 'save', tab: t.id, text: t.eol === '\n' ? t.source : t.source.replace(/\n/g, t.eol),
      then: then || '', saveAs: !!saveAs });
  }
  const newDoc = () => send({ type: 'newDoc' });

  function onSaved(m) {
    const t = tabs.get(m.tab);
    if (!t) return;
    if (m.ok) {
      t.saved = t.pendingSave;
      t.savedAt = Date.now();
      t.conflict = null;
      // Si se siguió escribiendo durante el guardado, la marca se mantiene (y la app lo sabe).
      setDirty(t, (t.ta ? t.ta.value : t.source) !== t.saved, true);
      if (t.id === active) updateConflict();
      toast('Guardado');
    } else if (!m.cancelled) {
      toast('No se pudo guardar: ' + (m.error || 'error desconocido'));
    }
  }

  function saveAll() {
    let n = 0;
    for (const t of tabs.values()) {
      if (t.ta) refreshPreview(t);
      if (t.dirty) { save(t, 'quit'); n++; }
    }
    if (!n) send({ type: 'close' });
  }

  // --- ayudas de escritura (todas pasan por insertText: Ctrl+Z las deshace) ---
  function insert(ta, text) {
    ta.focus();
    if (!document.execCommand('insertText', false, text)) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }

  function wrap(ta, mark) {
    const s = ta.selectionStart, e = ta.selectionEnd, sel = ta.value.slice(s, e);
    if (sel.length >= 2 * mark.length && sel.startsWith(mark) && sel.endsWith(mark)) {
      insert(ta, sel.slice(mark.length, sel.length - mark.length));
      ta.setSelectionRange(s, e - 2 * mark.length);
      return;
    }
    const body = sel || 'texto';
    insert(ta, mark + body + mark);
    ta.setSelectionRange(s + mark.length, s + mark.length + body.length);
  }

  function link(ta) {
    const s = ta.selectionStart, label = ta.value.slice(s, ta.selectionEnd) || 'texto';
    insert(ta, '[' + label + '](url)');
    const u = s + label.length + 3;
    ta.setSelectionRange(u, u + 3);
  }

  const LIST_ITEM = /^(\s*)([-*+]|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?/;

  function indent(ta, out) {
    const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    let le = v.indexOf('\n', e > s && v[e - 1] === '\n' ? e - 1 : e);
    if (le < 0) le = v.length;
    const block = v.slice(ls, le);
    if (!out && s === e && !LIST_ITEM.test(block)) { insert(ta, '  '); return; }
    const lines = block.split('\n');
    const next = lines.map((l) => (out ? l.replace(/^( {1,2}|\t)/, '') : '  ' + l));
    const joined = next.join('\n');
    if (joined === block) return;
    ta.setSelectionRange(ls, le);
    insert(ta, joined);
    if (s === e) {
      const p = Math.max(ls, s + next[0].length - lines[0].length);
      ta.setSelectionRange(p, p);
    } else ta.setSelectionRange(ls, ls + joined.length);
  }

  // Intro dentro de una lista: continúa con la siguiente viñeta; en una viñeta vacía, termina la lista.
  function newline(ta) {
    const v = ta.value, s = ta.selectionStart;
    if (s !== ta.selectionEnd) return false;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const line = v.slice(ls, s);
    const m = line.match(LIST_ITEM);
    if (!m) return false;
    const eol = v.indexOf('\n', s);
    if (line.length === m[0].length && !v.slice(s, eol < 0 ? v.length : eol).trim()) {
      ta.setSelectionRange(ls, s);
      document.execCommand('delete');
      return true;
    }
    const bullet = m[3] ? (Number(m[3]) + 1) + m[4] : m[2];
    insert(ta, '\n' + m[1] + bullet + m[5] + (m[6] ? '[ ] ' : ''));
    return true;
  }

  function onEditorKey(e, ta) {
    const k = e.key.toLowerCase(), ctrl = e.ctrlKey && !e.shiftKey && !e.altKey;
    let done = true;
    if (ctrl && k === 'b') wrap(ta, '**');
    else if (ctrl && k === 'i') wrap(ta, '*');
    else if (ctrl && k === 'k') link(ta);
    else if (k === 'tab' && !e.ctrlKey && !e.altKey) indent(ta, e.shiftKey);
    else if (k === 'enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.isComposing) done = newline(ta);
    else done = false;
    if (done) { e.preventDefault(); e.stopPropagation(); }
  }

  function goBack() {
    const t = tabs.get(active);
    if (!t) return;
    if (t.dirty) { toast('Guarda los cambios antes de volver atrás'); return; }
    send({ type: 'back', tab: t.id });
  }

  /* ---------------- enlaces ---------------- */
  function onLink(e, newTab) {
    const a = e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href');
    if (href.startsWith('#')) {
      if (newTab) return;
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* ancla mal codificada: tal cual */ }
      scrollToId(id);
      if (a.closest('#toc') && narrow()) setToc(false);
      return;
    }
    const t = tabs.get(active);
    if (!t) return;
    let abs;
    try { abs = new URL(href, t.base).href; } catch { return; }
    send({ type: 'link', tab: t.id, href: abs, newTab });
  }
  document.addEventListener('click', (e) => onLink(e, e.ctrlKey));
  document.addEventListener('auxclick', (e) => { if (e.button === 1) onLink(e, true); });
  document.addEventListener('mousedown', (e) => { if (e.button === 1 && e.target.closest('a[href]')) e.preventDefault(); });
  document.addEventListener('mouseup', (e) => {
    if (e.button === 3 && active !== null) { e.preventDefault(); goBack(); }
  });

  /* ---------------- teclado ---------------- */
  addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === 'o') { e.preventDefault(); send({ type: 'open' }); }
    else if (e.ctrlKey && k === 'b') { e.preventDefault(); toggleToc(); }
    else if (k === 'f5' || (e.ctrlKey && k === 'r')) { e.preventDefault(); if (active !== null) send({ type: 'reload', tab: active }); }
    else if (e.altKey && k === 'arrowleft') { e.preventDefault(); goBack(); }
    else if (e.ctrlKey && !e.shiftKey && k === 'e') { e.preventDefault(); toggleEdit(); }
    else if (e.ctrlKey && k === 's') { e.preventDefault(); save(tabs.get(active), '', e.shiftKey); }
    else if (e.ctrlKey && !e.shiftKey && (k === 'n' || k === 't')) { e.preventDefault(); newDoc(); }
    else if (e.ctrlKey && (k === 'w' || k === 'f4')) { e.preventDefault(); if (active !== null) closeTab(active); else send({ type: 'close' }); }
    else if (e.ctrlKey && k === 'tab') { e.preventDefault(); cycle(e.shiftKey ? -1 : 1); }
    else if (e.ctrlKey && e.shiftKey && k === 'pagedown') { e.preventDefault(); moveActive(1); }
    else if (e.ctrlKey && e.shiftKey && k === 'pageup') { e.preventDefault(); moveActive(-1); }
    else if (e.ctrlKey && k === 'pagedown') { e.preventDefault(); cycle(1); }
    else if (e.ctrlKey && k === 'pageup') { e.preventDefault(); cycle(-1); }
    else if (e.ctrlKey && !e.shiftKey && /^[1-9]$/.test(k)) {
      e.preventDefault();
      const order = tabOrder();
      const target = k === '9' ? order[order.length - 1] : order[Number(k) - 1];
      if (target !== undefined) activate(target);
    }
    else if (e.ctrlKey && e.shiftKey && k === 'e') { e.preventDefault(); if (active !== null) send({ type: 'folder', tab: active }); }
    else if (k === 'escape' && narrow() && document.body.classList.contains('toc-open')) setToc(false);
  });

  /* ---------------- varios ---------------- */
  $('btnNew').addEventListener('click', newDoc);
  $('btnOpenBig').addEventListener('click', () => send({ type: 'open' }));
  $('btnNewBig').addEventListener('click', newDoc);
  $('btnBack').addEventListener('click', goBack);
  $('btnEdit').addEventListener('click', toggleEdit);
  $('btnSave').addEventListener('click', () => save(tabs.get(active)));
  $('bar').addEventListener('dblclick', (e) => { if (e.target === $('bar') || e.target === tabsBar) newDoc(); });

  let dragDepth = 0;
  addEventListener('dragenter', () => { dragDepth++; document.body.classList.add('dragging'); });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  addEventListener('drop', () => { dragDepth = 0; document.body.classList.remove('dragging'); });

  /* ---------------- rótulos de los botones ---------------- */
  // Propios en vez de los nativos (que tardan o no salen): aparecen rápido y siempre igual.
  const tip = document.createElement('div');
  tip.id = 'tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.appendChild(tip);
  let tipTimer;
  function hideTip() { clearTimeout(tipTimer); tip.hidden = true; }
  function showTip(b) {
    if (!b.isConnected || !b.matches(':hover')) return;
    tip.textContent = b.dataset.tip;
    tip.hidden = false;
    const r = b.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    const x = Math.max(6, Math.min(innerWidth - w - 6, r.left + r.width / 2 - w / 2));
    const y = r.bottom + 6 + h > innerHeight - 6 ? r.top - h - 6 : r.bottom + 6;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  }
  document.addEventListener('pointerover', (e) => {
    const b = e.target.closest('button[title], button[data-tip]');
    if (!b || b.contains(e.relatedTarget)) return;
    if (b.title) { b.dataset.tip = b.title; b.setAttribute('aria-label', b.title); b.removeAttribute('title'); }
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => showTip(b), 350);
  });
  document.addEventListener('pointerout', (e) => {
    const b = e.target.closest('button[data-tip]');
    if (b && !b.contains(e.relatedTarget)) hideTip();
  });
  ['pointerdown', 'keydown', 'scroll', 'blur'].forEach((ev) => addEventListener(ev, hideTip, true));

  let toastTimer;
  const toastEl = $('toast'); // referencia fija: un documento podría traer otro id="toast"
  function toast(text) {
    const el = toastEl;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 1300);
  }

  if (host) {
    host.addEventListener('message', (e) => {
      const m = e.data;
      if (m && m.type === 'doc') render(m);
      else if (m && m.type === 'dir') tree.onDir(m);
      else if (m && m.type === 'recent') onRecent(m);
      else if (m && m.type === 'saved') onSaved(m);
      else if (m && m.type === 'saveTab') save(tabs.get(m.tab), m.then);
      else if (m && m.type === 'saveAll') saveAll();
      else if (m && m.type === 'closeTabNow') closeTab(m.tab, true);
      else if (m && m.type === 'missing' && tabs.has(m.tab)) setMissing(tabs.get(m.tab), m.missing);
    });
  }
  applyTheme();
  buildToc(null);
  setPane(pane, false);
  setToc(!narrow() && store.get('toc') !== '0', false);
  send({ type: 'ready' });
})();

