/* Ex Libris — client app.
   Reads books.json. In edit mode it writes changes straight back to the GitHub repo
   via the contents API, so there is no server. The token lives only in this browser's
   localStorage and is never committed. */

const REPO = 'pikemalltech/ex-libris';
const FILE = 'books.json';
const API  = `https://api.github.com/repos/${REPO}/contents/${FILE}`;

const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const STAR = '★★★★★';

// Two independent facts: whether I own it, and where I am with it. Filters combine.
const SHELVES = [
  ['all',      'Everything'],
  ['owned',    'Owned'],
  ['wishlist', 'Want to buy'],
  ['to-read',  'To read'],
  ['reading',  'Reading'],
  ['read',     'Read'],
];
const READING = [['', '—'], ['to-read', 'To read'], ['reading', 'Reading'], ['read', 'Read']];
const READING_LABEL = Object.fromEntries(READING);
const IS_STATE = ['to-read', 'reading', 'read'];
const FORMATS = ['Hardcover', 'Paperback', 'Ebook', 'Audiobook'];
const fmtBoxes = (id, have = []) => `<span class="fmts" id="${id}">${FORMATS.map(f =>
  `<label class="fmt"><input type="checkbox" value="${f}"${have.includes(f) ? ' checked' : ''}> ${f}</label>`
).join('')}</span>`;
const fmtPicked = id => $$(`#${id} input:checked`).map(x => x.value);

/* Upgrades the old single-status records (and anything a cached page writes). */
function norm(b) {
  if (b.status === 'wishlist') { b.owned = false; b.status = 'to-read'; }
  else if (b.status === 'unread') { b.status = 'to-read'; }
  else if (b.status === 'owned') { b.owned = true; delete b.status; }
  if (b.owned === undefined) b.owned = true;
  return b;
}
const onShelf = (b, k) =>
  k === 'owned' ? b.owned :
  k === 'wishlist' ? !b.owned && b.status === 'to-read' :
  b.status === k;
const picked = new Set();
let sortBefore = 'author';

let DATA = { books: [] }, shown = 0, view = [], sha = null;
let PRICES = { books: {} };          // prices.json, refreshed daily by a GitHub Action

/* ---------- ebook prices (Want to buy only) ---------- */
const money = n => Number(n) === 0 ? 'Free' : '$' + Number(n).toFixed(2);
const store = p => p.store || 'Google Play';
const priceOf = b => onShelf(b, 'wishlist') ? PRICES.books?.[b.id] : null;
const kindleURL = b => 'https://www.amazon.com/s?i=digital-text&k=' +
  encodeURIComponent([b.title, b.author].filter(Boolean).join(' '));
function priceLine(b) {
  const p = priceOf(b); if (!p) return '';
  return `<p class="price">${money(p.price)}${p.off ? ` <s>${money(p.list)}</s> <b>−${p.off}%</b>` : ''}</p>`;
}
const PAGE = 60;
const token = () => localStorage.getItem('exlibris_token');
const authed = () => !!token();

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hue = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const today = () => new Date().toISOString().slice(0, 10);

/* ---------- base64 that survives accented titles and 200KB payloads ---------- */
function toB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '', CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}
const fromB64 = b64 =>
  new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0)));

/* ---------- covers ---------- */
function placeholder(b) {
  const h = hue(b.title || '?');
  return `<div class="ph" style="--c1:hsl(${h} 34% 42%);--c2:hsl(${(h + 38) % 360} 30% 27%)">
            <span>${esc(b.title)}</span></div>`;
}
function coverHTML(b) {
  const ph = placeholder(b);
  // A cover chosen by hand wins over the Open Library guess.
  const src = b.cover ? (justUploaded[b.cover] || b.cover)
    : b.isbn ? `https://covers.openlibrary.org/b/isbn/${b.isbn}-M.jpg?default=false` : '';
  if (!src) return ph;
  return ph + `<img loading="lazy" alt="" onerror="this.remove()" src="${esc(src)}">`;
}
/* Pages takes a minute to serve a new file, so show the local copy until reload. */
const justUploaded = {};

/* Shrinks a photo to cover size so the repo stays small. */
function shrink(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 600 / img.height, 450 / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not an image this browser can read.')); };
    img.src = url;
  });
}

async function uploadCover(b, dataURL) {
  const name = b.id.normalize('NFKD').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')
    .toLowerCase().slice(0, 60) || 'book';
  const path = `covers/${name}-${Date.now()}.jpg`;   // new name each time beats caching
  await gh('PUT', { message: `Cover for ${b.title}`, content: dataURL.split(',')[1], branch: 'main' },
    `https://api.github.com/repos/${REPO}/contents/${path}`);
  justUploaded[path] = dataURL;
  return path;
}
/* Star display that handles halves: grey stars with a gold copy clipped to the rating. */
const fmtRating = r => String(+r);
const starRow = r => `<span class="stars" style="--r:${+r || 0}" role="img"
  aria-label="${fmtRating(r)} of 5 stars"></span>`;
const stars = r => r ? `<div class="stars-row">${starRow(r)}</div>` : '';

/* ---------- GitHub write path ---------- */
async function gh(method, body, url = API) {
  const res = await fetch(url + (method === 'GET' ? `?ref=main&t=${Date.now()}` : ''), {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const t = await res.text();
    const err = new Error(`GitHub ${res.status}: ${t.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function recount(payload) {
  const c = { total: payload.books.length };
  const th = {};
  for (const b of payload.books) {
    norm(b);
    for (const [k] of SHELVES) if (k !== 'all' && onShelf(b, k)) c[k] = (c[k] || 0) + 1;
    const t = b.theme || 'Unsorted';
    th[t] = (th[t] || 0) + 1;
  }
  payload.counts = c;
  payload.themes = Object.fromEntries(Object.entries(th).sort((a, b) => b[1] - a[1]));
  payload.generated = today();
  return payload;
}

/* Applies `mutate` to the freshest copy of books.json and commits it.
   Retries on 409, which happens when the vault publishes while an edit is in flight. */
async function commit(mutate, message) {
  status('Saving…');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const file = await gh('GET');
      const payload = JSON.parse(fromB64(file.content));
      const result = mutate(payload);
      if (result === false) { status(''); return; }
      recount(payload);
      await gh('PUT', {
        message,
        content: toB64(JSON.stringify(payload)),
        sha: file.sha,
        branch: 'main',
      });
      DATA = payload;
      sha = null;
      render();
      paintCounts();
      status('Saved ✓', 2200);
      return;
    } catch (e) {
      if (e.status === 409 && attempt < 2) continue;     // someone else wrote; re-read
      console.error(e);
      status(e.status === 401 || e.status === 403
        ? 'Token rejected — check it has Contents: read & write on this repo.'
        : 'Save failed: ' + e.message, 6000);
      return;
    }
  }
}

let statusTimer;
function status(msg, clearAfter) {
  $('#status').textContent = msg;
  clearTimeout(statusTimer);
  if (clearAfter) statusTimer = setTimeout(() => ($('#status').textContent = ''), clearAfter);
}

/* ---------- rendering ---------- */
function card(b) {
  const badge = { read: 'READ', reading: 'READING', 'to-read': b.owned ? 'TO READ' : 'WANT' }[b.status] || '';
  return `<button class="card" data-id="${esc(b.id)}">
    <div class="cover">${coverHTML(b)}${badge ? `<span class="badge">${badge}</span>` : ''}</div>
    <h3>${esc(b.title)}</h3>
    <p>${esc(b.author || '—')}</p>${stars(b.rating)}${priceLine(b)}
  </button>`;
}

function matches(b, q) {
  if (![...picked].every(k => onShelf(b, k))) return false;
  const t = $('#theme').value;
  if (t && b.theme !== t) return false;
  const fm = $('#fmt').value;
  if (fm && !(b.formats || []).includes(fm)) return false;
  if (!q) return true;
  return `${b.title} ${b.subtitle || ''} ${b.author || ''} ${b.series || ''}`
    .toLowerCase().includes(q);
}

function sortBooks(list) {
  const last = b => (b.author || 'zzz').split(' ').pop().toLowerCase();
  return list.sort({
    author: (a, b) => last(a).localeCompare(last(b)) || a.title.localeCompare(b.title),
    title:  (a, b) => a.title.localeCompare(b.title),
    year:   (a, b) => (+b.year || 0) - (+a.year || 0) || a.title.localeCompare(b.title),
    rating: (a, b) => (b.rating || 0) - (a.rating || 0) || a.title.localeCompare(b.title),
    read:   (a, b) => String(b.date_read || '').localeCompare(String(a.date_read || '')) ||
                      a.title.localeCompare(b.title),
    added:  (a, b) => String(b.id).localeCompare(String(a.id)),
    // Biggest discount first, then cheapest; books with no ebook price go last.
    deal:   (a, b) => {
      const pa = priceOf(a), pb = priceOf(b);
      if (!pa || !pb) return (pb ? 1 : 0) - (pa ? 1 : 0) || a.title.localeCompare(b.title);
      return pb.off - pa.off || pa.price - pb.price || a.title.localeCompare(b.title);
    },
  }[$('#sort').value]);
}

function render(reset = true) {
  if (reset) {
    const q = $('#q').value.trim().toLowerCase();
    view = sortBooks(DATA.books.filter(b => matches(b, q)));
    shown = 0;
    $('#grid').innerHTML = '';
    $('#count').textContent = `${view.length} ${view.length === 1 ? 'book' : 'books'}`;
    if (!view.length) {
      $('#grid').innerHTML = '<p class="empty">Nothing on this shelf matches.</p>';
      return;
    }
  }
  const slice = view.slice(shown, shown + PAGE);
  $('#grid').insertAdjacentHTML('beforeend', slice.map(card).join(''));
  shown += slice.length;
}

function paintCounts() {
  const c = DATA.counts || {};
  $('#tagline').innerHTML =
    `<b>${c.total || 0}</b> books · <b>${c.read || 0}</b> read · <b>${c.owned || 0}</b> owned · ` +
    `<b>${c.wishlist || 0}</b> wanted`;
  $('#gen').textContent = 'Updated ' + (DATA.generated || '');
  $('#shelves').innerHTML = SHELVES
    .filter(([k]) => k === 'all' || c[k])
    .map(([k, label]) => `<button class="shelf" data-s="${k}" aria-pressed="${k === 'all' ? !picked.size : picked.has(k)}">
        ${label}<span class="n">${k === 'all' ? (c.total || 0) : c[k]}</span></button>`).join('');

  const themes = DATA.themes || {};
  const cur = $('#theme').value;
  $('#theme').innerHTML = '<option value="">All subjects</option>' +
    Object.keys(themes).map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
  $('#theme').value = cur;

  const bar = (label, n, max) =>
    `<div class="bar"><span class="t">${label}</span>
       <span class="track"><span class="fill" style="width:${max ? n / max * 100 : 0}%"></span></span>
       <span class="v">${n}</span></div>`;
  const tmax = Math.max(1, ...Object.values(themes));
  $('#themebars').innerHTML = Object.entries(themes).map(([t, n]) => bar(esc(t), n, tmax)).join('');
  const rated = DATA.books.filter(b => b.rating);
  const dist = [...new Set(rated.map(b => +b.rating))].sort((a, b) => b - a)
    .map(r => [r, rated.filter(b => +b.rating === r).length]);
  const rmax = Math.max(1, ...dist.map(x => x[1]));
  $('#ratebars').innerHTML = dist.map(([r, n]) => bar(starRow(r), n, rmax)).join('');
  const avg = rated.length ? (rated.reduce((s, b) => s + +b.rating, 0) / rated.length).toFixed(2) : '—';
  $('#ratenote').textContent =
    `${rated.length} of ${c.total || 0} books are rated (average ${avg}). Most of the library ` +
    `carries no rating — that means it was never recorded, not that the book went unread.`;
}

/* ---------- book detail / edit ---------- */
let editing = null;

function buyBox(b) {
  if (!onShelf(b, 'wishlist')) return '';
  const p = priceOf(b);
  const deal = p ? `<p class="buy-price">${money(p.price)}${p.off
      ? ` <s>${money(p.list)}</s> <b>−${p.off}% off</b>` : ''}</p>
    <p class="buy-note">Ebook price on ${esc(store(p))}, checked ${esc(p.seen)}.` +
      (p.off ? ` Down from ${money(p.list)}, the ${p.store === 'Apple Books' ? 'highest price seen here' : 'list price'}.` : '') +
      (p.low && p.low.price < p.price ? ` Lowest seen: ${money(p.low.price)} (${esc(p.low.date)}).` : '') +
      ` Kindle is usually the same; Amazon's may differ.</p>`
    : '<p class="buy-note">No ebook price found on Apple Books or Google Play.</p>';
  return `<div class="buy">${deal}
    <p class="buy-links"><a href="${esc(kindleURL(b))}" target="_blank" rel="noopener">Find the Kindle edition ↗</a>${
      p && p.link ? ` · <a href="${esc(p.link)}" target="_blank" rel="noopener">${esc(store(p))} ↗</a>` : ''}</p></div>`;
}

function detail(b) {
  editing = b;
  const ro = [
    ['Author', b.author],
    ['Series', b.series ? b.series + (b.series_index ? ` · book ${b.series_index}` : '') : ''],
    ['Published', [b.publisher, b.year].filter(Boolean).join(', ')],
    ['Pages', b.pages],
    ['Subject', b.theme],
    ['ISBN', b.isbn],
  ].filter(r => r[1]);

  const stateOpts = READING
    .map(([k, l]) => `<option value="${k}"${(b.status || '') === k ? ' selected' : ''}>${l}</option>`).join('');

  $('#dlg-in').innerHTML = `
    <div class="d-cover"><div class="cover">${coverHTML(b)}</div></div>
    <div class="d-body">
      <h2>${esc(b.title)}</h2>
      ${b.subtitle ? `<p class="by"><em>${esc(b.subtitle)}</em></p>` : ''}
      <dl>${ro.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      ${buyBox(b)}
      ${authed() ? `
        <div class="edit">
          <label>Owned <input type="checkbox" id="e-owned"${b.owned ? ' checked' : ''}></label>
          <label>Reading <select id="e-status">${stateOpts}</select></label>
          <div class="lrow">Format ${fmtBoxes('e-fmts', b.formats)}</div>
          <div class="lrow">Rating <span class="rate"><span class="stars big" id="e-rate" tabindex="0"
              role="slider" aria-valuemin="0" aria-valuemax="5" aria-label="Rating"
              title="Click the left half of a star for a half star"></span>
            <span id="e-rate-n" class="rate-n"></span>
            <button type="button" class="clear" id="e-rate-clear" title="Clear rating">✕</button></span></div>
          <label>Started <input type="date" id="e-start" value="${esc(b.date_started || '')}"></label>
          <label>Finished <input type="date" id="e-read" value="${esc(b.date_read || '')}"></label>
          <label>Cover <input type="file" id="e-file" accept="image/*"></label>
          <label>or URL <input type="url" id="e-url" placeholder="https://…"
            value="${esc(/^https?:/.test(b.cover || '') ? b.cover : '')}"></label>
          ${b.cover ? '<label></label><button id="e-nocover" type="button">Use the automatic cover</button>' : ''}
          <div class="row">
            <button class="primary" id="e-save">Save</button>
            <button class="danger" id="e-del">Remove</button>
          </div>
        </div>` : `
        <dl class="ro-extra">
          <dt>Owned</dt><dd>${b.owned ? 'Yes' : 'No'}</dd>
          ${(b.formats || []).length ? `<dt>Format</dt><dd>${esc(b.formats.join(', '))}</dd>` : ''}
          ${b.status ? `<dt>Reading</dt><dd>${READING_LABEL[b.status] || esc(b.status)}</dd>` : ''}
          ${b.rating ? `<dt>Rating</dt><dd>${starRow(b.rating)} ${fmtRating(b.rating)}</dd>` : ''}
          ${b.date_started ? `<dt>Started</dt><dd>${esc(b.date_started)}</dd>` : ''}
          ${b.date_read ? `<dt>Finished</dt><dd>${esc(b.date_read)}</dd>` : ''}
        </dl>`}
    </div>`;
  $('#dlg').showModal();

  if (!authed()) return;
  let rating = +b.rating || 0;
  const el = $('#e-rate');
  const paint = r => {
    el.style.setProperty('--r', r);
    el.setAttribute('aria-valuenow', r);
    $('#e-rate-n').textContent = r ? fmtRating(r) : '';
  };
  // Left half of a star = half star; right half = whole star.
  const at = e => {
    const box = el.getBoundingClientRect();
    return Math.min(5, Math.max(0.5, Math.ceil((e.clientX - box.left) / box.width * 10) / 2));
  };
  paint(rating);
  el.addEventListener('mousemove', e => paint(at(e)));
  el.addEventListener('mouseleave', () => paint(rating));
  el.addEventListener('click', e => { rating = at(e); paint(rating); });
  el.addEventListener('keydown', e => {
    const step = { ArrowRight: 0.5, ArrowUp: 0.5, ArrowLeft: -0.5, ArrowDown: -0.5 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    rating = Math.min(5, Math.max(0, rating + step)); paint(rating);
  });
  $('#e-rate-clear').addEventListener('click', () => { rating = 0; paint(0); });
  // Setting a finish date implies the book was read; nudge the shelf to match.
  $('#e-read').addEventListener('change', () => {
    if ($('#e-read').value && $('#e-status').value !== 'read') $('#e-status').value = 'read';
  });
  // The cover is previewed right away but only written on Save.
  let cover = b.cover, photo = null;
  const preview = src => {
    $('#dlg-in .d-cover .cover').innerHTML =
      placeholder(b) + (src ? `<img alt="" onerror="this.remove()" src="${esc(src)}">` : '');
  };
  $('#e-file').addEventListener('change', async () => {
    const file = $('#e-file').files[0]; if (!file) return;
    try { photo = await shrink(file); $('#e-url').value = ''; preview(photo); }
    catch (e) { alert(e.message); }
  });
  $('#e-url').addEventListener('change', () => {
    const u = $('#e-url').value.trim();
    if (u && !u.startsWith('https://')) return alert('The image address needs to start with https://');
    photo = null; $('#e-file').value = '';
    cover = u || b.cover;
    preview(u || (justUploaded[b.cover] || b.cover));
  });
  $('#e-nocover')?.addEventListener('click', () => {
    photo = null; cover = undefined; $('#e-file').value = ''; $('#e-url').value = '';
    preview(b.isbn ? `https://covers.openlibrary.org/b/isbn/${b.isbn}-M.jpg?default=false` : '');
  });
  $('#e-save').addEventListener('click', async () => {
    const patch = {
      owned: $('#e-owned').checked,
      formats: fmtPicked('e-fmts').length ? fmtPicked('e-fmts') : undefined,
      status: $('#e-status').value || undefined,
      rating: rating || undefined,
      date_started: $('#e-start').value || undefined,
      date_read: $('#e-read').value || undefined,
    };
    $('#dlg').close();
    if (photo) {
      status('Uploading cover…');
      try { cover = await uploadCover(b, photo); }
      catch (e) { console.error(e); status('Cover upload failed: ' + e.message, 7000); return; }
    }
    patch.cover = cover || undefined;
    await commit(p => {
      const t = p.books.find(x => x.id === b.id);
      if (!t) return false;
      for (const [k, v] of Object.entries(patch)) v === undefined ? delete t[k] : (t[k] = v);
      return true;
    }, `Update ${b.title}`);
  });
  $('#e-del').addEventListener('click', async () => {
    if (!confirm(`Remove “${b.title}” from the shelf?\n\nThis edits books.json. The note in your vault is not deleted.`)) return;
    $('#dlg').close();
    await commit(p => {
      const i = p.books.findIndex(x => x.id === b.id);
      if (i < 0) return false;
      p.books.splice(i, 1);
      p.removed = [...new Set([...(p.removed || []), b.id])];   // tells the vault sync
      return true;
    }, `Remove ${b.title}`);
  });
}

/* ---------- add a book ---------- */
const slug = s => s.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');

async function olSearch(q) {
  const url = 'https://openlibrary.org/search.json?' + new URLSearchParams({
    q, limit: '12',
    fields: 'title,subtitle,author_name,first_publish_year,isbn,cover_i,number_of_pages_median,publisher',
  });
  const r = await fetch(url);
  if (!r.ok) throw new Error('Open Library search failed');
  return (await r.json()).docs || [];
}

function openAdd() {
  $('#add-fmts-row').innerHTML = fmtBoxes('add-fmts');
  $('#add-results').innerHTML = '';
  $('#add-q').value = '';
  $('#add').showModal();
  $('#add-q').focus();
}

async function runSearch() {
  const q = $('#add-q').value.trim();
  if (!q) return;
  $('#add-results').innerHTML = '<p class="empty">Searching…</p>';
  try {
    const docs = await olSearch(q);
    if (!docs.length) { $('#add-results').innerHTML = '<p class="empty">No matches.</p>'; return; }
    $('#add-results').innerHTML = docs.map((d, i) => `
      <button class="res" data-i="${i}">
        <div class="res-cover">${d.cover_i
          ? `<img loading="lazy" alt="" src="https://covers.openlibrary.org/b/id/${d.cover_i}-S.jpg">`
          : ''}</div>
        <span><b>${esc(d.title)}</b><br><small>${esc((d.author_name || ['Unknown'])[0])}${
          d.first_publish_year ? ' · ' + d.first_publish_year : ''}</small></span>
      </button>`).join('');
    $('#add-results').onclick = async e => {
      const el = e.target.closest('.res'); if (!el) return;
      const d = docs[+el.dataset.i];
      const owned = $('#add-owned').checked;
      const state = $('#add-state').value;
      const isbns = d.isbn || [];
      const book = {
        id: slug(d.title),
        title: d.title,
        author: (d.author_name || [''])[0] || '',
        year: d.first_publish_year ? String(d.first_publish_year) : undefined,
        publisher: (d.publisher || [''])[0] || undefined,
        pages: d.number_of_pages_median || undefined,
        isbn: isbns.find(x => x.length === 13) || isbns[0],
        owned,
        status: state || undefined,
        formats: fmtPicked('add-fmts').length ? fmtPicked('add-fmts') : undefined,
        theme: 'Unsorted',
      };
      if (state === 'reading') book.date_started = today();
      if (state === 'read') book.date_read = today();
      Object.keys(book).forEach(k => book[k] === undefined && delete book[k]);
      $('#add').close();
      await commit(p => {
        if (p.books.some(b => b.id === book.id)) {
          let n = 2;
          while (p.books.some(b => b.id === `${book.id} (${n})`)) n++;
          book.id = `${book.id} (${n})`;
        }
        p.books.push(book);
        p.removed = (p.removed || []).filter(x => x !== book.id);
        return true;
      }, `Add ${book.title}`);
    };
  } catch (err) {
    $('#add-results').innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

/* ---------- auth ---------- */
function paintAuth() {
  $('#authbtn').textContent = authed() ? 'Editing on' : 'Edit';
  $('#authbtn').classList.toggle('on', authed());
  $('#addbtn').hidden = !authed();
}

async function signIn() {
  const t = prompt(
    'Paste a GitHub fine-grained personal access token.\n\n' +
    'It needs only:  Repository access → ' + REPO + '\n' +
    '                Permissions → Contents: Read and write\n\n' +
    'It is stored in this browser only, and never committed.');
  if (!t) return;
  localStorage.setItem('exlibris_token', t.trim());
  try {
    await gh('GET');
    paintAuth();
    status('Editing enabled ✓', 2500);
    await load(true);
  } catch (e) {
    localStorage.removeItem('exlibris_token');
    paintAuth();
    status('That token did not work: ' + e.message, 7000);
  }
}

/* ---------- boot ---------- */
async function load(fresh = false) {
  let payload;
  if (fresh && authed()) {
    payload = JSON.parse(fromB64((await gh('GET')).content));
  } else {
    payload = await (await fetch(`books.json?t=${Date.now()}`)).json();
  }
  try {
    const r = await fetch(`prices.json?t=${Date.now()}`);
    if (r.ok) PRICES = await r.json();
  } catch { /* no prices yet: the shelf still works */ }
  DATA = recount(payload);
  paintCounts();
  render();
}

$('#authbtn').addEventListener('click', () => {
  if (!authed()) return signIn();
  if (confirm('Turn off editing on this device and forget the token?')) {
    localStorage.removeItem('exlibris_token');
    paintAuth();
    status('Editing off', 2000);
  }
});
$('#addbtn').addEventListener('click', openAdd);
$('#add-go').addEventListener('click', runSearch);
$('#add-q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } });
$$('.close').forEach(b => b.addEventListener('click', e => e.target.closest('dialog').close()));
$('#shelves').addEventListener('click', e => {
  const b = e.target.closest('.shelf'); if (!b) return;
  const k = b.dataset.s;
  if (k === 'all') picked.clear();
  else if (picked.has(k)) picked.delete(k);
  else {
    // A book has one reading state, so those three replace each other.
    if (IS_STATE.includes(k)) IS_STATE.forEach(s => picked.delete(s));
    picked.add(k);
  }
  // Want to buy opens on the best deals; leaving it restores the sort you had.
  const sort = $('#sort');
  if (picked.has('wishlist') && sort.value !== 'deal') { sortBefore = sort.value; sort.value = 'deal'; }
  else if (!picked.has('wishlist') && sort.value === 'deal') sort.value = sortBefore;
  $('#deal-opt').hidden = !picked.has('wishlist');
  $$('#shelves .shelf').forEach(x => x.setAttribute('aria-pressed',
    x.dataset.s === 'all' ? !picked.size : picked.has(x.dataset.s)));
  render();
});
$('#grid').addEventListener('click', e => {
  const c = e.target.closest('.card'); if (!c) return;
  const b = DATA.books.find(x => x.id === c.dataset.id);
  if (b) detail(b);
});
let t; $('#q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(render, 120); });
$('#theme').addEventListener('change', () => render());
$('#fmt').addEventListener('change', () => render());
$('#sort').addEventListener('change', () => render());
new IntersectionObserver(es => {
  if (es[0].isIntersecting && shown < view.length) render(false);
}, { rootMargin: '600px' }).observe($('#sentinel'));

paintAuth();
load(authed());
