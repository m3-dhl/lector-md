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

  /** @type {Map<number, {id:number, host:string, name:string, path:string, el:HTMLElement, tabEl:HTMLElement, scroll:number, back:object[], fwd:object[]}>} */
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
  // Biblioteca: buscador arriba, Lugares (fijados + Documentos/Escritorio), Recientes y la carpeta activa.
  const ICON_DIR = '<svg class="chev" viewBox="0 0 12 12"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>' +
    '<svg class="ico" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  const ICON_FOLDER = '<svg class="ico" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  const ICON_STAR = '<svg class="ico" viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg>';
  const ICON_FILE = '<svg class="ico" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>';
  const ICON_ENTER = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  const ICON_SEP = '<svg viewBox="0 0 12 12"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';
  const ICON_X = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
  const normPath = (p) => String(p || '').toLowerCase().replace(/\\+$/, '');
  const baseName = (p) => { const s = String(p || '').replace(/\\+$/, ''); return s.slice(s.lastIndexOf('\\') + 1) || s; };

  // Fecha corta y tranquila: hora si es de hoy, "ayer", "hace 3 d", "12 nov", "nov 2024".
  function when(ms) {
    if (!ms) return '';
    const d = new Date(ms), now = new Date(), day = 864e5;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ms >= today) return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    if (ms >= today - day) return 'ayer';
    const days = Math.ceil((today - ms) / day);
    if (days < 7) return 'hace ' + days + ' d';
    return d.toLocaleDateString('es-ES', d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'short' } : { month: 'short', year: 'numeric' });
  }

  // Petición a la app con respuesta por número (listDir, index).
  const waiting = new Map();
  let reqN = 0;
  function ask(type, path, fallback, ms) {
    return new Promise((resolve) => {
      const req = String(++reqN);
      waiting.set(req, resolve);
      send({ type, path, req });
      setTimeout(() => { if (waiting.delete(req)) resolve(fallback); }, ms);
    });
  }
  const streams = new Map(); // respuestas por tandas (índice del buscador)
  function onReply(m) {
    const s = streams.get(m.req);
    if (s) { s(m); return; }
    const r = waiting.get(m.req);
    if (r) { waiting.delete(m.req); r(m); }
  }

  function makeRow(iconHtml, label, title) {
    const row = document.createElement('div');
    row.className = 'row';
    row.tabIndex = 0;
    if (title) row.title = title;
    row.innerHTML = iconHtml + '<span class="label"></span>';
    row.querySelector('.label').textContent = label;
    return row;
  }

  const tree = (() => {
    const ul = $('tree');
    let root = null, parent = null, busy = Promise.resolve();
    const inside = (p, dir) => { const a = normPath(p), b = normPath(dir); return a === b || a.startsWith(b + '\\'); };
    const list = (path) => ask('listDir', path, { path, name: path, error: true, dirs: [], files: [] }, 20000);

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
        const row = makeRow(ICON_DIR, dir.name, dir.path);
        const enter = document.createElement('button');
        enter.type = 'button';
        enter.className = 'icon xs enter';
        enter.title = 'Entrar en «' + dir.name + '» (o doble clic en la carpeta)';
        enter.innerHTML = ICON_ENTER;
        row.appendChild(enter);
        row.addEventListener('click', (e) => { if (e.target.closest('.enter')) go(dir.path); else toggle(li); });
        row.addEventListener('dblclick', (e) => { e.preventDefault(); go(dir.path); });
        const sub = document.createElement('ul');
        sub.setAttribute('role', 'group');
        sub.hidden = true;
        li.append(row, sub);
        container.appendChild(li);
      }
      for (const f of d.files) {
        const li = document.createElement('li');
        li.className = 'file';
        li.dataset.path = f.path;
        li.setAttribute('role', 'treeitem');
        const stamp = f.mtime ? new Date(f.mtime).toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short' }) : '';
        const row = makeRow(ICON_FILE, f.name, f.path + (stamp ? '\nModificado: ' + stamp : ''));
        if (f.mtime) {
          const w = document.createElement('span');
          w.className = 'where';
          w.textContent = when(f.mtime);
          row.appendChild(w);
        }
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

    // Migas: cada tramo de la ruta lleva a esa carpeta; el último es la carpeta mostrada.
    function crumbs(path) {
      const box = $('crumbs');
      box.replaceChildren();
      const p = String(path || '');
      let head, rest;
      if (p.startsWith('\\\\')) { const parts = p.slice(2).split('\\'); head = '\\\\' + parts.slice(0, 2).join('\\'); rest = parts.slice(2); }
      else { const parts = p.split('\\'); head = parts[0] + '\\'; rest = parts.slice(1); }
      const segs = [{ name: head.replace(/\\$/, ''), path: head }];
      let acc = head.replace(/\\$/, '');
      for (const s of rest.filter(Boolean)) { acc += '\\' + s; segs.push({ name: s, path: acc }); }
      segs.forEach((s, i) => {
        if (i) { const sep = document.createElement('span'); sep.className = 'sep'; sep.innerHTML = ICON_SEP; sep.setAttribute('aria-hidden', 'true'); box.appendChild(sep); }
        const last = i === segs.length - 1;
        const el = document.createElement(last ? 'span' : 'button');
        el.className = last ? 'crumb current' : 'crumb';
        el.textContent = s.name;
        if (last) el.setAttribute('aria-current', 'location');
        else { el.type = 'button'; el.title = 'Ir a ' + s.path; el.addEventListener('click', () => go(s.path)); }
        box.appendChild(el);
      });
      box.title = p;
      requestAnimationFrame(() => { box.scrollLeft = box.scrollWidth; box.classList.toggle('clipped', box.scrollWidth > box.clientWidth); });
    }

    async function setRoot(path) {
      let d = await list(path);
      if (d.error && path) d = await list('');
      root = d.path;
      parent = d.parent;
      store.set('treeRoot', root);
      crumbs(root);
      const up = $('treeUp');
      up.disabled = !parent;
      setLabel(up, parent ? 'Subir a «' + baseName(parent) + '»' : 'Ya estás en la raíz de la unidad');
      fill(ul, d);
      markOpen();
      places.mark();
      finder.rootChanged();
    }

    // Abre la cadena de carpetas desde la raíz hasta la del documento
    async function expandTo(dir) {
      const segs = dir.replace(/\\+$/, '').slice(root.replace(/\\+$/, '').length).split('\\').filter(Boolean);
      let container = ul, cur = normPath(root);
      for (const seg of segs) {
        cur += '\\' + seg.toLowerCase();
        const li = [...container.children].find((x) => x.classList.contains('dir') && normPath(x.dataset.path) === cur);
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
      finder.invalidate();
      busy = busy.then(async () => {
        const open = [...ul.querySelectorAll('li.dir.expanded')].map((li) => li.dataset.path)
          .sort((a, b) => a.length - b.length);
        await setRoot(root || '');
        for (const p of open) {
          const li = [...ul.querySelectorAll('li.dir')].find((x) => normPath(x.dataset.path) === normPath(p));
          if (li) await toggle(li, true);
        }
        markOpen();
      }).catch(() => {});
      return busy;
    }

    function markOpen() {
      const t = tabs.get(active);
      const cur = t ? normPath(t.path) : '';
      const open = new Set([...tabs.values()].map((x) => normPath(x.path)));
      ul.querySelectorAll('li.file').forEach((li) => {
        const p = normPath(li.dataset.path);
        const row = li.firstElementChild;
        row.classList.toggle('current', p === cur);
        row.classList.toggle('open-doc', open.has(p));
      });
      markRecent();
    }

    return {
      reveal, go, refresh, markOpen, toggle,
      get root() { return root; },
      get parent() { return parent; }
    };
  })();

  /* ---------------- secciones plegables ---------------- */
  function foldable(headId, listId, key, extra) {
    let open = store.get(key) !== '0';
    const set = (v) => {
      open = v;
      $(headId).setAttribute('aria-expanded', String(v));
      $(listId).hidden = !v;
      if (extra) $(extra).classList.toggle('folded', !v);
      store.set(key, v ? '1' : '0');
    };
    $(headId).addEventListener('click', () => set(!open));
    set(open);
  }

  /* ---------------- lugares ---------------- */
  const places = (() => {
    const ul = $('placesList');
    let fixed = [];
    const load = () => { try { const v = JSON.parse(store.get('places') || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; } };
    let pinned = load();
    const isPinned = (p) => pinned.some((x) => normPath(x) === normPath(p));

    function render() {
      ul.replaceChildren();
      const add = (path, name, pin) => {
        const li = document.createElement('li');
        li.className = 'place' + (pin ? ' pinned' : '');
        li.dataset.path = path;
        const row = makeRow(pin ? ICON_STAR : ICON_FOLDER, name, path);
        if (pin) {
          const x = document.createElement('button');
          x.type = 'button';
          x.className = 'icon xs forget';
          x.title = 'Quitar de Lugares';
          x.innerHTML = ICON_X;
          row.appendChild(x);
        }
        row.addEventListener('click', (e) => {
          if (e.target.closest('.forget')) { toggle(path); return; }
          tree.go(path);
        });
        li.appendChild(row);
        ul.appendChild(li);
      };
      for (const p of pinned) add(p, baseName(p), true);
      for (const f of fixed) if (!isPinned(f.path)) add(f.path, f.name, false);
      mark();
    }

    function mark() {
      const r = normPath(tree.root);
      ul.querySelectorAll('li.place').forEach((li) => li.firstElementChild.classList.toggle('current', normPath(li.dataset.path) === r));
      const on = !!tree.root && isPinned(tree.root);
      const b = $('treePin');
      b.setAttribute('aria-pressed', String(on));
      setLabel(b, on ? 'Quitar esta carpeta de Lugares' : 'Fijar esta carpeta en Lugares');
    }

    function toggle(path) {
      if (!path) return;
      if (isPinned(path)) pinned = pinned.filter((x) => normPath(x) !== normPath(path));
      else pinned.push(String(path).replace(/\\+$/, '') || path);
      store.set('places', JSON.stringify(pinned));
      render();
      toast(isPinned(path) ? 'Fijada en Lugares' : 'Quitada de Lugares');
    }

    function onPlaces(m) { fixed = Array.isArray(m.items) ? m.items : []; render(); }
    // Carpeta elegida en el diálogo de Windows: se fija (si no lo estaba) y se muestra.
    function onPicked(m) {
      if (!m.path) return;
      if (!isPinned(m.path) && !fixed.some((f) => normPath(f.path) === normPath(m.path))) toggle(m.path);
      tree.go(m.path);
    }
    render();
    return { onPlaces, onPicked, toggle, mark };
  })();
  foldable('placesHead', 'placesList', 'placesOpen');
  $('treePin').addEventListener('click', () => places.toggle(tree.root));
  $('placeAdd').addEventListener('click', () => send({ type: 'pickFolder', path: tree.root || '' }));
  $('treeUp').addEventListener('click', () => { if (tree.parent) tree.go(tree.parent); });

  /* ---------------- recientes ---------------- */
  const recentList = $('recentList');
  const RECENT_SHORT = 5;
  let recentAll = false;
  foldable('recentHead', 'recentList', 'recentOpen', 'recent');
  $('recentMore').addEventListener('click', () => { recentAll = !recentAll; onRecent({ items: lastRecent }); });

  let lastRecent = [];
  function onRecent(m) {
    const items = Array.isArray(m.items) ? m.items : [];
    lastRecent = items;
    recentList.replaceChildren();
    const shown = recentAll ? items : items.slice(0, RECENT_SHORT);
    for (const it of shown) {
      const li = document.createElement('li');
      li.className = 'file';
      li.dataset.path = it.path;
      const row = makeRow(ICON_FILE, it.name, it.path);
      row.insertAdjacentHTML('beforeend', '<span class="where"></span>' +
        '<button type="button" class="icon xs forget" title="Quitar de recientes">' + ICON_X + '</button>');
      row.querySelector('.where').textContent = it.dir;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.forget')) { send({ type: 'forgetRecent', path: it.path }); return; }
        send({ type: 'openFile', path: it.path });
      });
      li.appendChild(row);
      recentList.appendChild(li);
    }
    const more = $('recentMore');
    more.hidden = items.length <= RECENT_SHORT;
    more.textContent = recentAll ? 'Mostrar menos' : 'Mostrar todos (' + items.length + ')';
    $('recent').hidden = !items.length;
    markRecent();
    finder.refresh();
  }

  function markRecent() {
    const t = tabs.get(active);
    const cur = t ? normPath(t.path) : '';
    const open = new Set([...tabs.values()].map((x) => normPath(x.path)));
    recentList.querySelectorAll('li.file').forEach((li) => {
      const p = normPath(li.dataset.path);
      li.firstElementChild.classList.toggle('current', p === cur);
      li.firstElementChild.classList.toggle('open-doc', open.has(p));
    });
  }

  /* ---------------- buscador ---------------- */
  // La app manda una vez la lista de documentos bajo la carpeta activa; filtrar al escribir es local e instantáneo.
  // Coincidencia aproximada, como el "abrir rápido" de los editores: las letras en orden, premiando el nombre,
  // los inicios de palabra, los tramos seguidos y los documentos recientes.
  const finder = (() => {
    const input = $('findInput'), list = $('findList'), results = $('findResults'), browse = $('browse');
    const MAX = 80, FRESH = 20000;
    let index = null, sel = -1, items = [];

    let force = false;
    function invalidate() { if (index) streams.delete(index.req); index = null; force = true; }

    // Pide la lista de documentos de la carpeta activa; llega por tandas y cada una vuelve a filtrar.
    function load() {
      const r = tree.root;
      if (!r) return;
      if (index && normPath(index.asked) === normPath(r) && (!index.done || Date.now() - index.at < FRESH)) return;
      if (index) streams.delete(index.req);
      const req = String(++reqN);
      index = { req, asked: r, root: r, files: [], truncated: false, done: false, failed: false, at: Date.now() };
      const mine = index;
      streams.set(req, (m) => {
        if (index !== mine) { streams.delete(req); return; }
        if (m.root) mine.root = m.root;
        for (const rel of m.files || []) {
          const i = rel.lastIndexOf('\\');
          const name = rel.slice(i + 1), dir = i >= 0 ? rel.slice(0, i) : '';
          const ln = name.toLowerCase();
          mine.files.push({ rel, name, dir, ln, stem: ln.replace(/\.[^.]+$/, ''), lp: rel.toLowerCase() });
        }
        mine.truncated = !!m.truncated;
        if (m.done) { mine.done = true; mine.failed = !!m.error && !mine.files.length; mine.at = Date.now(); streams.delete(req); }
        schedule();
      });
      send({ type: 'index', path: r, req, force });
      force = false;
    }

    let pending = 0;
    function schedule() { if (!pending) pending = requestAnimationFrame(() => { pending = 0; if (input.value.trim()) refresh(); }); }

    const SEP = /[\\\s_\-.()[\]]/;
    function fuzzy(q, t) {
      let i = 0, s = 0, prev = -2;
      const pos = [];
      for (let j = 0; j < t.length && i < q.length; j++) {
        if (t[j] !== q[i]) continue;
        s += 1 + (j === prev + 1 ? 5 : 0) + (j === 0 || SEP.test(t[j - 1]) ? 8 : 0);
        pos.push(j);
        prev = j;
        i++;
      }
      return i === q.length ? { s, pos } : null;
    }
    const span = (from, len) => Array.from({ length: len }, (_, k) => from + k);

    function rank(query) {
      const q = query.toLowerCase().replace(/\s+/g, '').replace(/\//g, '\\');
      const recent = new Set(lastRecent.map((x) => normPath(x.path)));
      const rootN = normPath(index.root);
      const out = [];
      for (const f of index.files) {
        let m = null;
        const at = f.ln.indexOf(q);
        if (at >= 0) m = { s: 200 + (f.stem === q ? 100 : 0) + (at === 0 ? 60 : SEP.test(f.ln[at - 1]) ? 30 : 0) - f.ln.length * 0.5,
          name: span(at, q.length) };
        else {
          const a = fuzzy(q, f.ln);
          if (a) m = { s: 80 + a.s, name: a.pos };
          else { const b = fuzzy(q, f.lp); if (b) m = { s: b.s, path: b.pos }; }
        }
        if (!m) continue;
        m.s -= f.lp.length * 0.05 + (f.dir ? f.dir.split('\\').length : 0) * 2;
        if (recent.has(rootN + '\\' + f.lp)) m.s += 40;
        m.f = f;
        out.push(m);
      }
      out.sort((x, y) => y.s - x.s || x.f.lp.length - y.f.lp.length);
      return out;
    }

    // Texto con las letras encontradas resaltadas (nodos de texto: nada del nombre se interpreta como HTML).
    function marked(el, text, pos) {
      const set = new Set(pos || []);
      let buf = '', hit = false;
      const flush = () => {
        if (!buf) return;
        if (hit) { const b = document.createElement('b'); b.className = 'hit'; b.textContent = buf; el.appendChild(b); }
        else el.appendChild(document.createTextNode(buf));
        buf = '';
      };
      for (let i = 0; i < text.length; i++) {
        const h = set.has(i);
        if (h !== hit) { flush(); hit = h; }
        buf += text[i];
      }
      flush();
    }

    function select(i) {
      const rows = list.children;
      if (!rows.length) { sel = -1; input.removeAttribute('aria-activedescendant'); return; }
      sel = Math.max(0, Math.min(rows.length - 1, i));
      [...rows].forEach((li, k) => li.firstElementChild.classList.toggle('sel', k === sel));
      rows[sel].scrollIntoView({ block: 'nearest' });
      input.setAttribute('aria-activedescendant', rows[sel].id);
    }

    function open(i) {
      const it = items[i];
      if (!it) return;
      send({ type: 'openFile', path: index.root.replace(/\\+$/, '') + '\\' + it.f.rel });
    }

    function scopeText(text) { $('findScope').textContent = text; }

    function refresh() {
      const q = input.value.trim();
      $('findClear').hidden = !input.value;
      results.hidden = !q;
      browse.hidden = !!q;
      if (!q) { list.replaceChildren(); items = []; sel = -1; return; }
      load();
      const idx = index;
      const where = baseName(tree.root || '') || 'la carpeta';
      if (!idx) { scopeText('Elige una carpeta para buscar'); return; }
      if (idx.failed) { scopeText('No se pudo buscar en ' + where); list.replaceChildren(); items = []; return; }
      const keep = items[sel] ? items[sel].f.rel : null;
      const ranked = rank(q);
      items = ranked.slice(0, MAX);
      list.replaceChildren();
      items.forEach((m, i) => {
        const li = document.createElement('li');
        li.className = 'file';
        li.id = 'find-' + i;
        li.setAttribute('role', 'option');
        const row = document.createElement('div');
        row.className = 'row result';
        row.title = idx.root.replace(/\\+$/, '') + '\\' + m.f.rel;
        row.innerHTML = ICON_FILE + '<span class="text"><span class="label"></span><span class="path"></span></span>';
        const dirLen = m.f.dir.length;
        const namePos = m.name || (m.path || []).filter((p) => p > dirLen).map((p) => p - dirLen - (dirLen ? 1 : 0));
        const dirPos = m.path ? m.path.filter((p) => p < dirLen) : [];
        marked(row.querySelector('.label'), m.f.name, namePos);
        if (m.f.dir) marked(row.querySelector('.path'), m.f.dir.replace(/\\/g, ' › '), dirPos.map((p) => p + 2 * (m.f.dir.slice(0, p).split('\\').length - 1)));
        else row.querySelector('.path').textContent = 'en ' + where;
        row.addEventListener('click', () => open(i));
        row.addEventListener('pointermove', () => { if (sel !== i) select(i); });
        li.appendChild(row);
        list.appendChild(li);
      });
      const n = ranked.length;
      const busy = !idx.done ? ' · buscando…' : idx.truncated ? ' (carpeta muy grande: búsqueda parcial)' : '';
      scopeText((!n ? (idx.done ? 'Ningún documento coincide en ' + where : 'Buscando en ' + where + '…')
        : (n > MAX ? 'Los ' + MAX + ' mejores de ' + n : n === 1 ? '1 documento' : n + ' documentos') + ' en ' + where) + (n ? busy : ''));
      // Al llegar más resultados, la selección se queda en el mismo documento si sigue en la lista.
      const again = keep ? items.findIndex((m) => m.f.rel === keep) : -1;
      select(again >= 0 ? again : 0);
    }

    input.addEventListener('input', refresh);
    input.addEventListener('focus', load);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); select(sel + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); select(sel - 1); }
      else if (e.key === 'PageDown') { e.preventDefault(); select(sel + 8); }
      else if (e.key === 'PageUp') { e.preventDefault(); select(sel - 8); }
      else if (e.key === 'Enter') { e.preventDefault(); open(sel); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (input.value) { input.value = ''; refresh(); } else input.blur();
      }
    });
    $('findClear').addEventListener('click', () => { input.value = ''; refresh(); input.focus(); });

    function focus() {
      setToc(true);
      setPane('files');
      input.focus();
      input.select();
    }
    // Otra carpeta: el índice anterior ya no vale; si hay algo escrito, se repite la búsqueda.
    function rootChanged() { if (input.value.trim()) refresh(); }
    return { focus, refresh: () => { if (input.value.trim()) refresh(); }, invalidate, rootChanged };
  })();

  // Teclado en el árbol y las listas: ↑↓ filas, Inicio/Fin, → abre carpeta o entra, ← la cierra o sube.
  $('paneFiles').addEventListener('keydown', (e) => {
    const row = e.target.closest('.row');
    if (!row || e.target !== row) return;
    const rows = () => [...$('paneFiles').querySelectorAll('.row')].filter((r) => r.offsetParent);
    const li = row.parentElement;
    const isDir = li.classList.contains('dir');
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const all = rows(), i = all.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1);
      if (all[i]) { e.preventDefault(); all[i].focus(); }
    }
    else if (e.key === 'Home' || e.key === 'End') {
      const all = rows();
      e.preventDefault();
      (e.key === 'Home' ? all[0] : all[all.length - 1]).focus();
    }
    else if (e.key === 'ArrowRight' && isDir) {
      e.preventDefault();
      if (!li.classList.contains('expanded')) tree.toggle(li, true);
      else { const first = li.querySelector(':scope > ul > li > .row'); if (first) first.focus(); }
    }
    else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (isDir && li.classList.contains('expanded')) tree.toggle(li, false);
      else { const up = li.parentElement.closest('li.dir'); if (up) up.firstElementChild.focus(); }
    }
    else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && /\S/.test(e.key)) {
      // Empezar a escribir sobre el árbol lleva al buscador.
      e.preventDefault();
      const input = $('findInput');
      input.value = e.key;
      input.focus();
      input.dispatchEvent(new Event('input'));
    }
  });

  function syncTree() {
    if (pane !== 'files' || !sideOpen()) return;
    const t = tabs.get(active);
    if (t && t.path) tree.reveal(t.path, t.dir, false);
    else if (!tree.root) tree.go(store.get('treeRoot') || '');
  }

  $('treeRefresh').addEventListener('click', () => tree.refresh());
  $('treeExplore').addEventListener('click', () => { if (tree.root) send({ type: 'explore', path: tree.root }); });
  $('treeLocate').addEventListener('click', () => {
    const t = tabs.get(active);
    if (t && t.path) tree.reveal(t.path, t.dir, true);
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
  /** Destino de un #ancla en la pestaña activa, o null. */
  function findAnchor(id) {
    const t = tabs.get(active);
    if (!t || !id) return null;
    if (id.startsWith(ID_PREFIX) && !t.el.querySelector('#' + CSS.escape(ID_PREFIX + id))) id = id.slice(ID_PREFIX.length);
    const el = t.el.querySelector('#' + CSS.escape(ID_PREFIX + id)) || t.el.querySelector('[name="' + CSS.escape(id) + '"]');
    return el ? anchorTarget(el) : null;
  }

  function scrollToId(id) {
    const target = findAnchor(id);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    flash(target);
  }

  // Un ancla vacía (<a id="x"></a> en su propia línea) queda en un párrafo sin texto justo antes de lo que
  // señala: el destino de verdad es el bloque siguiente, normalmente un título.
  function anchorTarget(el) {
    if (el.textContent.trim()) return el;
    let block = el;
    while (block.parentElement && !block.parentElement.classList.contains('md') && !block.parentElement.textContent.trim()) block = block.parentElement;
    let next = block.nextElementSibling;
    while (next && !next.textContent.trim() && !next.querySelector('img, svg, table')) next = next.nextElementSibling;
    return next || el;
  }

  // Resalta un momento el destino de un salto para que la vista lo encuentre sola.
  function flash(el) {
    el.classList.remove('flash');
    void el.offsetWidth; // reinicia la animación si se salta dos veces al mismo sitio
    el.classList.add('flash');
    el.addEventListener('animationend', () => el.classList.remove('flash'), { once: true });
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
    t = { id, host: '', name: '', path: '', el, tabEl, scroll: 0, back: [], fwd: [], hash: '', pending: null,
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
    updateNav();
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
    updateNav();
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
    const restore = navigated ? settleNav(t) : null;
    if (navigated) t.hash = msg.hash || '';

    if (msg.activate || isActive) {
      activate(t.id);
      if (ratio !== null) {
        scrollTo(0, ratio * Math.max(1, root.scrollHeight - innerHeight));
        if (!msg.activate) toast('Actualizado');
      } else if (restore) {
        requestAnimationFrame(() => land(t, restore.entry, restore.dir));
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

  /* ---------------- historial ---------------- */
  // Cada pestaña recuerda dónde estabas antes de cada salto (a un #ancla o a otro archivo), como un navegador:
  // atrás te devuelve a ese punto exacto y adelante rehace el salto.
  const HISTORY_MAX = 100;
  const PENDING_MS = 10000; // un "goto" o enlace sin respuesta en este tiempo ya no cuenta

  function here(t) {
    return { path: t.path, scroll: active === t.id ? scrollY : t.scroll, hash: t.hash };
  }

  function pushBack(t, entry) {
    t.back.push(entry);
    if (t.back.length > HISTORY_MAX) t.back.shift();
    t.fwd.length = 0;
  }

  function updateNav() {
    const t = tabs.get(active);
    const back = !!(t && t.back.length), fwd = !!(t && t.fwd.length);
    $('btnBack').hidden = $('btnFwd').hidden = !(back || fwd);
    $('btnBack').disabled = !back;
    $('btnFwd').disabled = !fwd;
  }

  // Llega a una entrada del historial ya pintada: su posición, y al avanzar se vuelve a resaltar el destino.
  function land(t, entry, dir) {
    t.hash = entry.hash;
    scrollTo(0, entry.scroll);
    if (dir > 0 && entry.hash) { const el = findAnchor(entry.hash); if (el) flash(el); }
  }

  /** dir: -1 atrás, +1 adelante. */
  function goHistory(dir) {
    const t = tabs.get(active);
    if (!t) return;
    const from = dir < 0 ? t.back : t.fwd;
    const entry = from[from.length - 1];
    if (!entry) return;
    if (entry.path !== t.path) {
      if (t.dirty) { toast('Guarda los cambios antes de cambiar de documento'); return; }
      t.pending = { dir, entry, cur: here(t), at: Date.now() };
      send({ type: 'goto', tab: t.id, path: entry.path });
      return; // el historial se mueve cuando llega el documento
    }
    from.pop();
    (dir < 0 ? t.fwd : t.back).push(here(t));
    land(t, entry, dir);
    updateNav();
  }

  // El documento de la pestaña cambió de archivo: si lo pidió un enlace o atrás/adelante, se apunta en el
  // historial y se devuelve a dónde hay que llegar, {entry, dir} (null si es un salto nuevo o no se pidió).
  function settleNav(t) {
    const p = t.pending;
    t.pending = null;
    if (!p || Date.now() - p.at > PENDING_MS) return null;
    if (!p.dir) { pushBack(t, p.cur); return null; }
    (p.dir < 0 ? t.back : t.fwd).pop();
    (p.dir < 0 ? t.fwd : t.back).push(p.cur);
    return { entry: p.entry, dir: p.dir };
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
      const t = tabs.get(active);
      if (t && findAnchor(id)) { pushBack(t, here(t)); t.hash = id; updateNav(); }
      scrollToId(id);
      if (a.closest('#toc') && narrow()) setToc(false);
      return;
    }
    const t = tabs.get(active);
    if (!t) return;
    let abs;
    try { abs = new URL(href, t.base).href; } catch { return; }
    if (!newTab) t.pending = { dir: 0, cur: here(t), at: Date.now() };
    send({ type: 'link', tab: t.id, href: abs, newTab });
  }
  document.addEventListener('click', (e) => onLink(e, e.ctrlKey));
  document.addEventListener('auxclick', (e) => { if (e.button === 1) onLink(e, true); });
  document.addEventListener('mousedown', (e) => { if (e.button === 1 && e.target.closest('a[href]')) e.preventDefault(); });
  document.addEventListener('mouseup', (e) => {
    if (e.button === 3 && active !== null) { e.preventDefault(); goHistory(-1); }
    else if (e.button === 4 && active !== null) { e.preventDefault(); goHistory(1); }
  });

  /* ---------------- teclado ---------------- */
  addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (e.ctrlKey && e.shiftKey && k === 'o') { e.preventDefault(); finder.focus(); }
    else if (e.ctrlKey && k === 'o') { e.preventDefault(); send({ type: 'open' }); }
    else if (e.ctrlKey && k === 'b') { e.preventDefault(); toggleToc(); }
    else if (k === 'f5' || (e.ctrlKey && k === 'r')) { e.preventDefault(); if (active !== null) send({ type: 'reload', tab: active }); }
    else if ((e.altKey && k === 'arrowleft') || k === 'browserback') { e.preventDefault(); goHistory(-1); }
    else if ((e.altKey && k === 'arrowright') || k === 'browserforward') { e.preventDefault(); goHistory(1); }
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
  $('btnBack').addEventListener('click', () => goHistory(-1));
  $('btnFwd').addEventListener('click', () => goHistory(1));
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
      else if (m && (m.type === 'dir' || m.type === 'index')) onReply(m);
      else if (m && m.type === 'places') places.onPlaces(m);
      else if (m && m.type === 'pickedFolder') places.onPicked(m);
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

