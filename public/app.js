const MAX_PHOTOS = 6;
const MAX_UPLOAD = 1_800_000; // must match LIMITS.maxUploadBytes on the server
const MAX_AMOUNT = 999_999_999;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const KIND_TEXT = {
  gop: { title: 'Góp tiền', editTitle: 'Sửa lần góp', note: 'Ghi chú (không bắt buộc)', notePh: 'Góp quỹ tháng 12', person: 'Ai góp', personPh: 'Tên người góp', photo: 'Ảnh chuyển khoản' },
  chi: { title: 'Ghi khoản chi', editTitle: 'Sửa khoản chi', note: 'Ăn gì, ở đâu', notePh: 'Lẩu Thái quán Cô Ba', person: 'Ai trả (không bắt buộc)', personPh: 'Người đi trả tiền', photo: 'Ảnh hóa đơn' },
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Builds DOM nodes; text is always set via textContent so user data is never parsed as HTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') Object.assign(el.style, v); // CSSOM, allowed under the strict CSP
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const numberFmt = new Intl.NumberFormat('vi-VN');
const fmt = (n) => (n < 0 ? '−' : '') + numberFmt.format(Math.abs(n));
const money = (n) => `${fmt(n)} đ`;
const pad = (n) => String(n).padStart(2, '0');
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthLabel = (ym) => `Tháng ${Number(ym.slice(5, 7))}/${ym.slice(0, 4)}`;

// ---------- API ----------
class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(path, { method = 'GET', json, blob, headers = {} } = {}) {
  const init = { method, headers: { 'X-Requested-With': 'quy-an-uong', ...headers }, credentials: 'same-origin' };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (blob) {
    init.body = blob;
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'Không kết nối được máy chủ hoặc phiên đăng nhập đã hết. Tải lại trang rồi thử lại.');
  }
  if (res.status === 204) return null;
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Yêu cầu thất bại (mã ${res.status}).`, data);
  return data;
}

function toast(message, { error = false } = {}) {
  const box = $('#toast');
  box.replaceChildren(h('div', { class: `toast-msg${error ? ' is-error' : ''}`, text: message }));
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => box.replaceChildren(), error ? 6000 : 3000);
}

// ---------- State & loading ----------
const state = { month: '', kind: '', q: '', person: '', names: [], token: 0, admin: false, loginEnabled: false };

async function load() {
  const token = ++state.token;
  const p = new URLSearchParams({ limit: '500' });
  if (state.month) p.set('month', state.month);
  if (state.kind) p.set('kind', state.kind);
  if (state.q) p.set('q', state.q);
  if (state.person) p.set('person', state.person);
  try {
    const data = await api(`/api/entries?${p}`);
    if (token !== state.token) return;
    state.names = data.names;
    renderKitty(data);
    renderPeople(data.people);
    renderList(data);
  } catch (err) {
    if (token === state.token) toast(err.message, { error: true });
  }
}

// ---------- Admin session ----------
function renderAuth() {
  $('#adminActions').hidden = !state.admin;
  const btn = $('#authBtn');
  btn.hidden = !state.loginEnabled;
  btn.textContent = state.admin ? 'Đăng xuất admin' : 'Admin đăng nhập';
}

async function loadSession() {
  try {
    const s = await api('/api/session');
    Object.assign(state, { admin: s.admin, loginEnabled: s.loginEnabled });
  } catch {
    state.admin = false;
  }
  renderAuth();
}

function openLogin() {
  const f = $('#loginForm');
  f.reset();
  $('#lError').hidden = true;
  $('#login').showModal();
  f.username.focus();
}

async function submitLogin(e) {
  e.preventDefault();
  const f = $('#loginForm');
  const btn = $('#lSubmit');
  if (btn.disabled) return;
  if (!f.username.value.trim() || !f.password.value) {
    $('#lError').textContent = 'Nhập tên đăng nhập và mật khẩu.';
    $('#lError').hidden = false;
    return;
  }
  btn.disabled = true;
  try {
    const s = await api('/api/login', { method: 'POST', json: { username: f.username.value.trim(), password: f.password.value } });
    Object.assign(state, { admin: s.admin, loginEnabled: s.loginEnabled });
    renderAuth();
    $('#login').close();
    toast('Đã đăng nhập admin.');
  } catch (err) {
    f.password.value = '';
    $('#lError').textContent = err.message;
    $('#lError').hidden = false;
    f.password.focus();
  } finally {
    btn.disabled = false;
  }
}

async function logout() {
  try {
    await api('/api/logout', { method: 'POST' });
  } catch (err) {
    toast(err.message, { error: true });
  }
  await loadSession();
  toast('Đã đăng xuất.');
}

function setupAuth() {
  $('#authBtn').addEventListener('click', () => (state.admin ? logout() : openLogin()));
  $('#loginForm').addEventListener('submit', submitLogin);
  $('#lClose').addEventListener('click', () => $('#login').close());
}

/** A write was refused because the session ended: refresh the UI and say so. */
async function handleAuthError(err) {
  if (err.status !== 401) return false;
  await loadSession();
  if ($('#entry').open) closeEntry(true);
  toast(err.message, { error: true });
  return true;
}

function renderKitty(data) {
  const bal = $('#balance');
  bal.textContent = fmt(data.balance);
  bal.parentElement.classList.toggle('is-negative', data.balance < 0);
  $('#balanceLabel').textContent = data.balance < 0 ? 'Quỹ đang âm' : 'Quỹ còn';
  const { gop, chi } = data.period;
  $('#sumGop').textContent = money(gop);
  $('#sumChi').textContent = money(chi);
  const meter = $('#meter');
  const share = gop > 0 ? Math.min(1, chi / gop) : chi > 0 ? 1 : 0;
  meter.classList.toggle('is-empty', gop === 0 && chi === 0);
  $('.meter-fill', meter).style.width = `${share * 100}%`;
  const scope = state.month ? monthLabel(state.month).toLowerCase() : 'từ trước đến nay';
  meter.setAttribute('aria-label', gop > 0 ? `Đã chi ${Math.round((chi / gop) * 100)}% số tiền góp ${scope}` : `Chưa có tiền góp ${scope}`);
}

function renderPeople(people) {
  const list = $('#people');
  const givers = people.filter((p) => p.gop > 0);
  $('#peopleTitle').textContent = state.month ? `Ai góp bao nhiêu, ${monthLabel(state.month).toLowerCase()}` : 'Ai góp bao nhiêu';
  if (!givers.length) {
    list.replaceChildren(h('li', { class: 'people-empty', text: 'Chưa ai góp tiền trong thời gian này.' }));
    return;
  }
  const max = Math.max(...givers.map((p) => p.gop));
  list.replaceChildren(...givers.map((p) => {
    const active = state.person.toLocaleLowerCase('vi') === p.name.toLocaleLowerCase('vi');
    return h('li', {}, h('button', {
      type: 'button',
      class: 'person',
      'aria-pressed': String(active),
      'aria-label': `${p.name} đã góp ${money(p.gop)}. Chọn để xem các khoản của ${p.name}`,
      onclick: () => setPerson(active ? '' : p.name),
    },
    h('span', { class: 'person-name', text: p.name }),
    h('span', { class: 'person-bar', style: { width: `${(p.gop / max) * 100}%` } }),
    h('span', { class: 'person-amt', text: money(p.gop) })));
  }));
}

const CAMERA = () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M2 5.5A1.5 1.5 0 0 1 3.5 4h1.3l1-1.5h4.4l1 1.5h1.3A1.5 1.5 0 0 1 14 5.5v6A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5zM8 11a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.3');
  svg.append(path);
  return svg;
};

function entryTitle(e) {
  if (e.note) return e.note;
  return e.kind === 'gop' ? `${e.person} góp quỹ` : 'Chi tiêu';
}

function renderList(data) {
  const groups = new Map();
  for (const e of data.items) {
    const key = e.date.slice(0, 7);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const blocks = [];
  for (const [ym, items] of groups) {
    const spent = items.filter((e) => e.kind === 'chi').reduce((a, e) => a + e.amount, 0);
    blocks.push(h('div', { class: 'month-head' },
      h('span', { text: monthLabel(ym) }),
      h('span', { text: spent ? `Chi ${money(spent)}` : '' })));
    blocks.push(h('div', { class: 'rows' }, items.map((e) => {
      const sub = [];
      if (e.kind === 'gop') sub.push(e.note ? `${e.person} góp quỹ` : 'Góp quỹ');
      else if (e.person) sub.push(`${e.person} trả`);
      const label = `${entryTitle(e)}, ${e.kind === 'gop' ? 'góp' : 'chi'} ${money(e.amount)}, ngày ${e.date.slice(8)}/${e.date.slice(5, 7)}${e.photos.length ? `, ${e.photos.length} ảnh` : ''}`;
      return h('button', { type: 'button', class: 'row', 'aria-label': label, onclick: () => openEntry({ id: e.id }) },
        h('span', { class: 'day', 'aria-hidden': 'true' },
          h('b', { text: e.date.slice(8) }),
          h('small', { text: `Th${Number(e.date.slice(5, 7))}` })),
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title', text: entryTitle(e) }),
          sub.length || e.photos.length
            ? h('span', { class: 'row-sub' }, sub.join(''), e.photos.length ? [CAMERA(), String(e.photos.length)] : null)
            : null),
        h('span', { class: 'row-end' },
          h('span', { class: `row-amt is-${e.kind}`, text: `${e.kind === 'gop' ? '+' : '−'}${fmt(e.amount)}` }),
          e.photos.length ? h('img', { class: 'row-thumb', src: `/api/photos/${e.photos[0].id}`, alt: '', loading: 'lazy' }) : null));
    })));
  }
  if (data.total > data.items.length) blocks.push(h('p', { class: 'more', text: `Đang hiện ${data.items.length}/${data.total} khoản mới nhất. Tìm hoặc chọn tháng để thu hẹp.` }));
  $('#list').replaceChildren(...blocks);

  const filtered = state.q || state.kind || state.person;
  $('#empty').hidden = data.items.length > 0;
  $('.empty-title').textContent = filtered ? 'Không có khoản nào khớp.' : 'Chưa có khoản nào.';
  $('#emptyHint').textContent = filtered
    ? 'Thử từ khóa khác hoặc chọn "Tất cả".'
    : 'Bắt đầu bằng việc ghi lại lần góp tiền đầu tiên của cả nhóm.';
}

// ---------- Filters ----------
function setPerson(name) {
  state.person = name;
  const box = $('#personFilter');
  box.hidden = !name;
  if (name) {
    box.replaceChildren(`Đang xem các khoản của ${name}.`, h('button', { type: 'button', text: 'Xem tất cả', onclick: () => setPerson('') }));
  }
  load();
}

function setupFilters() {
  const select = $('#month');
  const now = new Date();
  const options = [h('option', { value: '', text: 'Từ trước đến nay' })];
  for (let i = 0; i < 12; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    options.push(h('option', { value: ym, text: monthLabel(ym) }));
  }
  select.replaceChildren(...options);
  select.addEventListener('change', () => { state.month = select.value; load(); });

  const form = $('#filters');
  let timer;
  form.q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.q = form.q.value.trim(); load(); }, 250);
  });
  form.addEventListener('submit', (e) => e.preventDefault());
  $$('[data-kind]').forEach((b) => b.addEventListener('click', () => {
    state.kind = b.dataset.kind;
    $$('[data-kind]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    load();
  }));
}

// ---------- Photos ----------
/** Re-encodes to JPEG (max 2000px, smaller if needed to fit): applies EXIF rotation and strips EXIF data such as GPS location. */
async function prepareImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(`"${file.name}" không phải ảnh JPG, PNG hoặc WebP.`);
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error(`Không đọc được ảnh "${file.name}". Chụp lại rồi thử lại.`);
  }
  try {
    for (const side of [2000, 1600, 1200]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const q of [0.85, 0.7, 0.55]) {
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', q));
        if (blob && blob.size <= MAX_UPLOAD) return { blob, name: `${file.name.replace(/\.[^.]+$/, '') || 'hoa-don'}.jpg` };
      }
    }
  } finally {
    bitmap.close?.();
  }
  throw new Error(`Ảnh "${file.name}" quá lớn. Chụp lại với độ phân giải thấp hơn.`);
}

// ---------- Entry sheet ----------
const sheet = { entry: null, kind: 'gop', pendingAdd: [], pendingRemove: new Set(), initial: '', busy: false };
const form = () => $('#entryForm');

function readAmount() {
  const digits = form().amount.value.replace(/\D/g, '').slice(0, 9);
  return digits ? Number(digits) : 0;
}
function snapshot() {
  const f = form();
  return JSON.stringify([sheet.kind, f.date.value, readAmount(), f.note.value.trim(), f.person.value.trim()]);
}
function isDirty() {
  return sheet.pendingAdd.length > 0 || sheet.pendingRemove.size > 0 || snapshot() !== sheet.initial;
}

function applyKind(kind) {
  sheet.kind = kind;
  const t = KIND_TEXT[kind];
  const f = form();
  $('#entry').classList.toggle('is-chi', kind === 'chi');
  $('#eTitle').textContent = !state.admin ? (kind === 'gop' ? 'Chi tiết lần góp' : 'Chi tiết khoản chi') : sheet.entry ? t.editTitle : t.title;
  $('#eNoteLabel').textContent = t.note;
  f.note.placeholder = t.notePh;
  $('#ePersonLabel').textContent = t.person;
  f.person.placeholder = t.personPh;
  $('#ePhotoLabel').textContent = t.photo;
  $$('input[name="kind"]', f).forEach((r) => { r.checked = r.value === kind; });
}

function showError(message, actions = []) {
  $('#eError').replaceChildren(message, ...actions);
  $('#eError').hidden = false;
}
function clearError() {
  $('#eError').hidden = true;
  $$('#entryForm [aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
}

const existingPhotos = () => (sheet.entry ? sheet.entry.photos : []);
const photoCount = () => existingPhotos().length - sheet.pendingRemove.size + sheet.pendingAdd.length;

function renderThumbs() {
  const items = existingPhotos().map((p, i) => {
    const removing = sheet.pendingRemove.has(p.id);
    return h('li', { class: `thumb${removing ? ' is-removing' : ''}` },
      h('button', { type: 'button', class: 'thumb-open', 'aria-label': `Xem ảnh ${p.name}`, onclick: () => openViewer(i) },
        h('img', { src: `/api/photos/${p.id}`, alt: '' })),
      removing ? h('span', { class: 'thumb-state', text: 'Sẽ bỏ khi lưu' }) : null,
      !state.admin ? null : h('button', {
        type: 'button', class: 'thumb-remove',
        'aria-label': removing ? `Giữ lại ảnh ${p.name}` : `Bỏ ảnh ${p.name}`,
        text: removing ? '↺' : '×',
        onclick: () => { removing ? sheet.pendingRemove.delete(p.id) : sheet.pendingRemove.add(p.id); renderThumbs(); },
      }));
  });
  const offset = existingPhotos().length;
  sheet.pendingAdd.forEach((p, i) => {
    items.push(h('li', { class: 'thumb is-pending' },
      h('button', { type: 'button', class: 'thumb-open', 'aria-label': `Xem ảnh ${p.name}`, onclick: () => openViewer(offset + i) },
        h('img', { src: p.url, alt: '' })),
      h('span', { class: 'thumb-state', text: 'Chưa lưu' }),
      h('button', {
        type: 'button', class: 'thumb-remove', 'aria-label': `Bỏ ảnh ${p.name}`, text: '×',
        onclick: () => { URL.revokeObjectURL(p.url); sheet.pendingAdd.splice(i, 1); renderThumbs(); },
      })));
  });
  $('#eThumbs').replaceChildren(...items);
  $('#eDrop').hidden = !state.admin || photoCount() >= MAX_PHOTOS;
}

async function addFiles(files) {
  clearError();
  const list = [...files];
  const room = MAX_PHOTOS - photoCount();
  if (list.length > room) {
    showError(`Mỗi khoản kèm tối đa ${MAX_PHOTOS} ảnh. Chỉ thêm được ${room} ảnh nữa.`);
    list.length = Math.max(0, room);
  }
  for (const file of list) {
    try {
      const { blob, name } = await prepareImage(file);
      sheet.pendingAdd.push({ blob, name, url: URL.createObjectURL(blob) });
    } catch (err) {
      showError(err.message);
    }
  }
  renderThumbs();
}

function resetPending() {
  sheet.pendingAdd.forEach((p) => URL.revokeObjectURL(p.url));
  sheet.pendingAdd = [];
  sheet.pendingRemove = new Set();
}

function fillSheet() {
  const e = sheet.entry;
  const f = form();
  applyKind(e ? e.kind : sheet.kind);
  f.amount.value = e ? fmt(e.amount) : '';
  f.note.value = e?.note || '';
  f.person.value = e?.person || '';
  f.date.value = e ? e.date : todayIso();
  $('#names').replaceChildren(...state.names.map((n) => h('option', { value: n })));
  const readOnly = !state.admin;
  $('#entry').classList.toggle('is-readonly', readOnly);
  $$('input:not([type="file"])', f).forEach((el) => { el.disabled = readOnly; });
  $('#eSave').hidden = readOnly;
  $('#eDelete').hidden = readOnly || !e;
  renderThumbs();
  clearError();
  sheet.initial = snapshot();
}

async function openEntry({ id, kind }) {
  resetPending();
  if (id) {
    try {
      sheet.entry = await api(`/api/entries/${id}`);
    } catch (err) {
      toast(err.message, { error: true });
      load();
      return;
    }
  } else {
    sheet.entry = null;
    sheet.kind = kind;
  }
  fillSheet();
  const dlg = $('#entry');
  if (!dlg.open) dlg.showModal();
  (state.admin ? form().amount : $('#eClose')).focus();
}

function closeEntry(force = false) {
  if (!force && state.admin && isDirty() && !confirm('Có thay đổi chưa lưu. Đóng và bỏ các thay đổi này?')) return;
  resetPending();
  $('#entry').close();
}

function validate() {
  const f = form();
  const problems = [];
  const mark = (el, msg) => { el.setAttribute('aria-invalid', 'true'); problems.push([el, msg]); };
  const amount = readAmount();
  if (!amount || amount > MAX_AMOUNT) mark(f.amount, 'Nhập số tiền.');
  if (sheet.kind === 'chi' && !f.note.value.trim()) mark(f.note, 'Ghi lại ăn gì, ở đâu.');
  if (sheet.kind === 'gop' && !f.person.value.trim()) mark(f.person, 'Ghi tên người góp.');
  if (!f.date.value) mark(f.date, 'Chọn ngày.');
  return problems;
}

async function save(e) {
  e.preventDefault();
  if (sheet.busy || !state.admin) return;
  clearError();
  const problems = validate();
  if (problems.length) {
    showError(problems.map((p) => p[1]).join(' '));
    problems[0][0].focus();
    return;
  }
  const f = form();
  const fields = { kind: sheet.kind, date: f.date.value, amount: readAmount(), note: f.note.value.trim(), person: f.person.value.trim() };
  sheet.busy = true;
  const btn = $('#eSave');
  btn.disabled = true;
  btn.textContent = 'Đang lưu…';
  try {
    if (!sheet.entry) {
      sheet.entry = await api('/api/entries', { method: 'POST', json: fields });
    } else if (snapshot() !== sheet.initial) {
      sheet.entry = await api(`/api/entries/${sheet.entry.id}`, { method: 'PUT', json: { ...fields, version: sheet.entry.version } });
    }
    while (sheet.pendingAdd.length) {
      const p = sheet.pendingAdd[0];
      btn.textContent = 'Đang tải ảnh…';
      sheet.entry = await api(`/api/entries/${sheet.entry.id}/photos`, {
        method: 'POST', blob: p.blob, headers: { 'Content-Type': p.blob.type, 'X-File-Name': encodeURIComponent(p.name) },
      });
      URL.revokeObjectURL(p.url);
      sheet.pendingAdd.shift();
    }
    for (const pid of [...sheet.pendingRemove]) {
      sheet.entry = await api(`/api/entries/${sheet.entry.id}/photos/${pid}`, { method: 'DELETE' });
      sheet.pendingRemove.delete(pid);
    }
    closeEntry(true);
    toast('Đã lưu.');
    load();
  } catch (err) {
    if (await handleAuthError(err)) return;
    if (sheet.entry) {
      $('#eDelete').hidden = false;
      sheet.initial = snapshot();
      renderThumbs();
    }
    if (err.status === 409 && err.data?.current) {
      showError(err.message, [h('button', { type: 'button', text: 'Tải bản mới nhất', onclick: () => { sheet.entry = err.data.current; resetPending(); fillSheet(); } })]);
    } else {
      showError(err.message);
    }
    load();
  } finally {
    sheet.busy = false;
    btn.disabled = false;
    btn.textContent = 'Lưu';
  }
}

async function removeEntry() {
  const e = sheet.entry;
  const photos = e.photos.length ? ` và ${e.photos.length} ảnh kèm theo` : '';
  if (!confirm(`Xóa "${entryTitle(e)}" (${money(e.amount)})${photos}? Không khôi phục được.`)) return;
  try {
    await api(`/api/entries/${e.id}?version=${e.version}`, { method: 'DELETE' });
    closeEntry(true);
    toast('Đã xóa.');
    load();
  } catch (err) {
    if (await handleAuthError(err)) return;
    if (err.status === 409 && err.data?.current) {
      showError(err.message, [h('button', { type: 'button', text: 'Tải bản mới nhất', onclick: () => { sheet.entry = err.data.current; resetPending(); fillSheet(); } })]);
    } else {
      showError(err.message);
    }
  }
}

function setupSheet() {
  $$('[data-new]').forEach((b) => b.addEventListener('click', () => openEntry({ kind: b.dataset.new })));
  const f = form();
  f.addEventListener('submit', save);
  f.amount.addEventListener('input', () => {
    const n = readAmount();
    f.amount.value = n ? fmt(n) : '';
  });
  $$('input[name="kind"]', f).forEach((r) => r.addEventListener('change', () => applyKind(r.value)));
  f.addEventListener('input', (e) => e.target.removeAttribute('aria-invalid'));
  $('#eClose').addEventListener('click', () => closeEntry());
  $('#eDelete').addEventListener('click', removeEntry);
  $('#entry').addEventListener('cancel', (e) => { e.preventDefault(); closeEntry(); });

  const file = $('#eFile');
  file.addEventListener('change', () => { addFiles(file.files); file.value = ''; });
  const drop = $('#eDrop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('is-over');
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });
}

// ---------- Viewer ----------
const viewer = { items: [], index: 0 };
function showViewerItem() {
  const it = viewer.items[viewer.index];
  $('#viewerImg').src = it.src;
  $('#viewerImg').alt = `Ảnh: ${it.name}`;
  $('#viewerCaption').textContent = `${it.name} (${viewer.index + 1}/${viewer.items.length})`;
  $('#viewerOpen').href = it.src;
  $('#viewerPrev').disabled = viewer.index === 0;
  $('#viewerNext').disabled = viewer.index === viewer.items.length - 1;
}
function openViewer(index) {
  viewer.items = [
    ...existingPhotos().map((p) => ({ src: `/api/photos/${p.id}`, name: p.name })),
    ...sheet.pendingAdd.map((p) => ({ src: p.url, name: `${p.name} (chưa lưu)` })),
  ];
  viewer.index = index;
  showViewerItem();
  $('#viewer').showModal();
  $('#viewerClose').focus();
}
function setupViewer() {
  const step = (d) => {
    const next = viewer.index + d;
    if (next >= 0 && next < viewer.items.length) { viewer.index = next; showViewerItem(); }
  };
  $('#viewerPrev').addEventListener('click', () => step(-1));
  $('#viewerNext').addEventListener('click', () => step(1));
  $('#viewerClose').addEventListener('click', () => $('#viewer').close());
  $('#viewer').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  });
}

setupFilters();
setupSheet();
setupViewer();
setupAuth();
loadSession();
load();
