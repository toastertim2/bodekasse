/* Områdets Bødekasse – selve appen. Al logik om hvem der må hvad ligger i databasen; her vises det bare. */
(() => {
'use strict';

const VERSION = '1.16.0';
const APP_NAME = 'Områdets Bødekasse';
const cfg = window.BK_CONFIG || {};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const appEl = $('#app'), sheetEl = $('#sheet'), toastEl = $('#toast');
const coll = new Intl.Collator('da', { sensitivity: 'base', numeric: true });

let sb = null, session = null, S = null, loading = false, reloadQueued = false, dirty = false, lastLoad = 0;
let P = new Map(), A = new Map(), O = new Map(), CM = new Map(), RX = new Map();
const ui = {
  tab: 'hjem', sub: '', filter: 'alle', limit: 40, saldoArea: 'alle', statPeriod: 'maaned', give: null, giveDone: null,
  auth: 'login', invite: '', signupAreas: null, pwAsked: false, sheetKind: ''
};

/* ---------- Små hjælpere ---------- */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kr = (n) => `${Number(n || 0).toLocaleString('da-DK')} kr.`;
const dfDay = new Intl.DateTimeFormat('da-DK', { day: 'numeric', month: 'short' });
const dfDayYear = new Intl.DateTimeFormat('da-DK', { day: 'numeric', month: 'short', year: 'numeric' });
const dfTime = new Intl.DateTimeFormat('da-DK', { hour: '2-digit', minute: '2-digit' });
const z2 = (n) => String(n).padStart(2, '0');
const localISO = (d = new Date()) => `${d.getFullYear()}-${z2(d.getMonth() + 1)}-${z2(d.getDate())}`;
const dateOnly = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
function fmtDate(s) {
  if (!s) return '';
  const d = dateOnly(s), today = dateOnly(localISO());
  const diff = Math.round((today - d) / 86400000);
  if (diff === 0) return 'i dag';
  if (diff === 1) return 'i går';
  return (d.getFullYear() === today.getFullYear() ? dfDay : dfDayYear).format(d);
}
const fmtWhen = (ts) => ts ? `${fmtDate(localISO(new Date(ts)))} kl. ${dfTime.format(new Date(ts))}` : '';
const sameMinute = (a, b) => a && b && Math.abs(new Date(a) - new Date(b)) < 60000;
const initials = (n) => (n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
/* Profilbilleder: små JPEG-billeder, som telefonen husker (bk.av), så de kun hentes, når de ændres. */
let AVATARS = (() => { try { return JSON.parse(localStorage.getItem('bk.av') || '{}') || {}; } catch { return {}; } })();
const AV_OK = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const avSrc = (id) => { const x = AVATARS[id]; return x && AV_OK.test(x.d) ? x.d : ''; };
const avatar = (id, name, cls = 'av') => { const src = avSrc(id), c = areaColor((P.get(id) || {}).area_id); return `<span class="${cls}${src ? ' pic' : ''}${c ? ` ar-${c}` : ''}">${src ? `<img src="${src}" alt="">` : esc(initials(name || nm(id)))}</span>`; };
const nm = (id) => (P.get(id) || {}).name || 'Ukendt';
const areaName = (id) => (A.get(String(id)) || {}).name || '';
/* Områdernes farver (Tims valg). De findes ud fra navnet, så et område beholder farven, hvis det får et lidt andet navn.
   Et område, der ikke er på listen, får ingen farve. */
const AREA_COLORS = [[/cowboy|asia/i, 'gul'], [/bagland/i, 'roed'], [/pirat|bonde/i, 'blaa']];
const areaColor = (id) => { const n = areaName(id); return (AREA_COLORS.find(([re]) => re.test(n)) || [, ''])[1]; };
const areaDot = (id) => { const c = areaColor(id); return c ? `<i class="ar-dot ar-${c}" aria-hidden="true"></i>` : ''; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const lc = (s) => String(s || '').toLocaleLowerCase('da');
/* Beløb, som folk skriver dem: "50", "50,00", "50,-", "1.000" og "1.000,00 kr.". Kun hele kroner, ellers NaN. */
function amountOf(v) {
  const t = String(v ?? '').toLowerCase().replace(/kr\.?$/, '').replace(/\s/g, '').replace(/kr\.?$/, '');
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:[.,](?:0{1,2}|-))?$/.exec(t);
  return m ? Number(m[1].replace(/\./g, '')) : NaN;
}
const amountHint = (v, empty) => String(v ?? '').trim() ? 'Skriv beløbet i hele kroner, fx 50 eller 1.000.' : empty;
function randomCode(groups, len, alphabet) {
  const a = new Uint32Array(groups * len); crypto.getRandomValues(a);
  const out = [];
  for (let g = 0; g < groups; g++) {
    let s = ''; for (let i = 0; i < len; i++) s += alphabet[a[g * len + i] % alphabet.length];
    out.push(s);
  }
  return out.join('-');
}
const newInviteCode = () => randomCode(2, 4, 'ABCDEFGHJKMNPQRSTUVWXYZ23456789');
const newTempPassword = () => randomCode(3, 4, 'abcdefghjkmnpqrstuvwxyz23456789');
const store = {
  get(k) { try { return localStorage.getItem('bk.' + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('bk.' + k, v); } catch { /* ingen lagring */ } }
};

/* Udseende: Som telefonen (standard), Lys eller Mørk. Gemmes på telefonen. */
const THEMES = [['auto', 'Som telefonen'], ['light', 'Lys'], ['dark', 'Mørk']];
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
applyTheme(store.get('theme'));
function themeSection() {
  const cur = store.get('theme') || 'auto';
  return `<section class="sec"><div class="sec-h"><h2>Udseende</h2></div><div class="chips" role="radiogroup" aria-label="Udseende">${THEMES.map(([k, l]) => `<button class="chip${cur === k ? ' on' : ''}" role="radio" aria-checked="${cur === k}" data-act="theme" data-v="${k}">${l}</button>`).join('')}</div></section>`;
}

const ICON = {
  hjem: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.2 12 4l9 7.2V20a1 1 0 0 1-1 1h-5.5v-6h-5v6H4a1 1 0 0 1-1-1z"/></svg>',
  giv: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 2.5h5a1 1 0 0 1 1 1V8l2 3.5h-11l2-3.5V3.5a1 1 0 0 1 1-1zM4.5 13h15v4h-15zM3 19h18v2.5H3z"/></svg>',
  boeder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M5 2h14v20l-2.33-1.6L14.33 22 12 20.4 9.67 22l-2.34-1.6L5 22zm3 5v2h8V7zm0 4v2h8v-2zm0 4v2h5v-2z"/></svg>',
  saldo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-3.3 0-7 1.7-7 4.5V20h14v-2.5C16 14.7 12.3 13 9 13zm7.6-2.1a3.4 3.4 0 1 0-.8-6.5 5.7 5.7 0 0 1 0 6.3l.8.2zm1.1 2.3c1.4.9 2.3 2.2 2.3 3.8V20h3v-2.5c0-2.2-2.4-3.9-5.3-4.3z"/></svg>',
  styring: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M12 2 4 5.2v6C4 16.3 7.4 20.7 12 22c4.6-1.3 8-5.7 8-10.8v-6zm-1.2 13.6-3.5-3.5 1.4-1.4 2.1 2.1 4.6-4.6 1.4 1.4z"/></svg>'
};

/* ---------- Server ---------- */
class AppError extends Error { constructor(msg, auth) { super(msg); this.auth = !!auth; } }
function friendly(e) {
  const msg = String((e && e.message) || '');
  if (e && e.code === '28000') return new AppError(msg || 'Du er ikke logget ind.', true);
  if (e && e.code === 'P0001') return new AppError(msg);
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) return new AppError('Ingen forbindelse til serveren. Tjek internettet og prøv igen.');
  if (/jwt|token|not authenticated/i.test(msg)) return new AppError('Du er blevet logget ud. Log ind igen.', true);
  return new AppError('Noget gik galt. Prøv igen. (' + (msg || 'ukendt fejl') + ')');
}
async function api(fn, args) {
  let res;
  try { res = await sb.rpc(fn, args || {}); } catch (e) { throw friendly(e); }
  if (res.error) throw friendly(res.error);
  return res.data;
}
function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new AppError('Serveren svarer ikke. Prøv igen om lidt.')), ms); })])
    .finally(() => clearTimeout(t));
}
function index() {
  P = new Map(S.people.map(p => [p.id, p]));
  A = new Map((S.areas || []).map(a => [String(a.id), a]));
  O = new Map((S.objections || []).map(o => [String(o.fine_id), o]));
  const group = (list) => { const m = new Map(); for (const x of list || []) { const k = String(x.fine_id); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
  CM = group(S.comments); RX = group(S.reactions);
  S.people.sort((a, b) => coll.compare(a.name, b.name));
  S.fine_types.sort((a, b) => (a.sort - b.sort) || coll.compare(a.title, b.title));
}
async function load(opts = {}) {
  if (loading) { if (!opts.quiet) reloadQueued = true; return; }
  loading = true;
  try {
    S = await withTimeout(api('app_state'), 20000);
    index();
    trackStamps(); trackDebt();
    lastLoad = Date.now();
    updateBadge();
    if (!ui.give) ui.give = newDraft();
    if (opts.quiet && busyUI()) dirty = true; else render();
    if (S.me.must_change_password && !ui.pwAsked) { ui.pwAsked = true; sheetChangePassword(true); }
    pushCheck();
    if (S.me.is_admin && store.get('export-pending') === '1') markExport();
    syncAvatars();
    liveStart();
  } catch (e) {
    if (e.auth) {
      if (/deaktiveret/i.test(e.message)) renderMessage('Din bruger er deaktiveret', e.message, true);
      else { await sb.auth.signOut().catch(() => {}); session = null; S = null; ui.authMsg = e.message; render(); }
    } else if (!S) renderMessage('Kunne ikke hente bødekassen', e.message, false);
    else if (!opts.quiet) toast(e.message, 'err');
  } finally {
    loading = false;
    if (reloadQueued) { reloadQueued = false; load(); }
  }
}
const busyUI = () => !sheetEl.hidden || (document.activeElement && appEl.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) || unsaved();
/* Er der rettet noget i en formular på siden, som ikke er gemt? (Giv bøde husker selv, hvad man har valgt.) */
const unsaved = () => S && $$('form[data-form]:not([data-form=give]) :is(input, select, textarea)', appEl).some(el =>
  el.type === 'checkbox' ? el.checked !== el.defaultChecked
    : el.tagName === 'SELECT' ? [...el.options].some(o => o.selected !== o.defaultSelected) && !(el.selectedIndex === 0 && ![...el.options].some(o => o.defaultSelected))
      : el.value !== el.defaultValue);

/* ---------- Udledte tal ---------- */
const me = () => S.me;
const mePerson = () => P.get(S.me.id) || {};
const canDecide = (f) => me().can_council && f.status === 'pending';
const canAnnul = (f) => me().can_council && f.status === 'approved' && f.recipient_id !== me().id;
const toDecide = () => S.fines.filter(canDecide);
const toConfirm = () => me().can_cash ? S.payments.filter(x => x.status === 'reported') : [];
const activePeople = () => S.people.filter(p => p.active);
const hasRoles = () => me().can_council || me().can_cash || me().can_elder || me().is_admin;
function fineState(f) {
  if (f.status === 'pending') return { key: 'pending', stamp: 'Afventer', text: '' };
  if (f.status === 'approved') {
    if (objPending(f)) return { key: 'objection', stamp: 'Indsigelse', text: '' };
    const paid = f.paid_amount || 0;
    if (paid >= f.amount) return { key: 'paid', stamp: 'Betalt', text: '' };
    if (paid > 0) return { key: 'partial', stamp: 'Godkendt', text: `${kr(paid)} af ${kr(f.amount)} betalt` };
    return { key: 'approved', stamp: 'Godkendt', text: 'Ikke betalt endnu' };
  }
  if (f.status === 'rejected') return { key: 'rejected', stamp: 'Afvist', text: '' };
  if (f.status === 'withdrawn') return { key: 'withdrawn', stamp: 'Trukket tilbage', text: '' };
  if (isDeleted(f)) return { key: 'deleted', stamp: 'Slettet', text: '' };
  return { key: 'annulled', stamp: 'Annulleret', text: '' };
}
/* Slettet = annulleret af en anden end den, der gav bøden (automatiske bøder har ingen giver). */
const isDeleted = (f) => f.status === 'annulled' && !!f.decided_by && f.decided_by !== f.proposer_id;
/* Slettede bøder, administratoren ikke har set endnu (ikke dem, han selv har slettet). */
const removedNew = () => {
  if (!me().is_admin) return [];
  const seen = me().removed_seen_at ? Date.parse(me().removed_seen_at) : 0;
  return S.fines.filter(f => isDeleted(f) && f.decided_by !== me().id && Date.parse(f.decided_at) > seen);
};
/* Indsigelser: én pr. bøde. Mens den venter, skal bøden ikke betales og tæller ikke i sen betaling. */
const objOf = (f) => O.get(String(f.id));
const objPending = (f) => { const o = objOf(f); return o && o.status === 'pending' && f.status === 'approved' ? o : null; };
const canObject = (f) => f.recipient_id === me().id && f.status === 'approved' && !objOf(f);
const canJudge = (f) => me().can_elder && !!objPending(f) && f.recipient_id !== me().id && f.proposer_id !== me().id;
const toJudge = () => S.fines.filter(canJudge);
/* Ting, man skal tage sig af i Styring (samme tal som på fanen). */
const myTodo = () => toDecide().length + toJudge().length + toConfirm().length + removedNew().length;
/* Egne godkendte bøder, der ikke er dækket af betalinger (også meldte), ældste først.
   Bøder med en indsigelse, der venter, tæller ikke. Samme regel som bk.badge_count på serveren. */
function toPayCount() {
  const p = mePerson(), covered = (p.paid || 0) + (p.reported || 0);
  const t = (f) => Date.parse(f.decided_at || f.created_at) || 0;
  let cum = 0;
  // Bøder med en indsigelse, der venter, tæller slet ikke med (heller ikke i summen), som i myOpen().
  return S.fines.filter(f => f.recipient_id === me().id && f.status === 'approved' && !objPending(f))
    .sort((a, b) => (t(a) - t(b)) || (a.id - b.id))
    .filter(f => (cum += f.amount) > covered).length;
}
/* Tallet på app-ikonet (hjemmeskærmen). Push-beskeder sætter det også, når appen er lukket. */
function updateBadge() {
  if (!('setAppBadge' in navigator)) return;
  const n = S && S.me ? myTodo() + toPayCount() : 0;
  try { (n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {}); } catch (_) { /* ikke understøttet */ }
}
const DOUBLE_MAX = 20000;
/* Det, man selv mangler at betale, minus det man har meldt betalt og bøder med en indsigelse, der venter. */
/* Bøder med en indsigelse, der venter, skylder man ikke (Tims ønske): serveren regner dem
   ikke med i saldoen. Her bruges summen kun til at vise, hvad der er sat på pause. */
function myFrozen() {
  return S.fines.filter(f => f.recipient_id === me().id && objPending(f)).reduce((t, f) => t + f.amount, 0);
}
function myOpen() { const p = mePerson(); return Math.max(0, (p.balance || 0) - (p.reported || 0)); }
const EMOJI = ['😂', '👍', '👎', '🔥', '😮', '🤡', '🤥'];
function calcLine(f) {
  const std = f.base_amount * f.quantity;
  const parts = [];
  if (f.quantity > 1) parts.push(`${f.quantity} × ${kr(f.base_amount)}`);
  const o = objOf(f), lost = o && o.status === 'rejected';
  if ((lost ? o.old_amount : f.amount) !== std) parts.push(`beløb rettet fra ${kr(std)}`);
  if (lost) parts.push('dobbelt efter afvist indsigelse');
  return parts.join(' · ');
}

/* ---------- Routing ---------- */
const TABS = ['hjem', 'giv', 'boeder', 'saldo', 'styring', 'guide'];
function readHash() {
  const h = decodeURIComponent(location.hash.replace(/^#/, ''));
  const [tab, sub] = h.split('-');
  if (tab === 'boede' && sub) { ui.tab = 'boeder'; ui.sub = ''; ui.openFine = sub; return; }
  ui.tab = TABS.includes(tab) ? tab : 'hjem';
  ui.sub = sub || '';
}
function go(tab, sub) {
  const h = sub ? `${tab}-${sub}` : tab;
  if (location.hash !== '#' + h) location.hash = h; else { render(); window.scrollTo(0, 0); }
}
window.addEventListener('hashchange', () => { readHash(); closeSheet(true); render(); window.scrollTo(0, 0); });

/* ---------- Visning ---------- */
function render() {
  dirty = false;
  if (!sb) return;
  showIosGuide();
  if (!session) return renderAuth();
  if (!S) { appEl.innerHTML = `<div class="boot">${LOGO}<p class="boot-title">${APP_NAME}</p><p class="boot-sub">Henter&nbsp;…</p></div>`; return; }
  if (ui.tab === 'styring' && !hasRoles()) ui.tab = 'hjem';
  const views = { hjem: viewHome, giv: viewGive, boeder: viewFines, saldo: viewPeople, styring: viewAdmin, guide: viewGuide };
  const restore = keepView();
  appEl.innerHTML = header() + `<main class="main" id="main">${views[ui.tab]()}</main>` + tabbar();
  restore();
  fixRows();
  fitNumbers(appEl);
  playStamps(appEl);
  if (!ui.openFine) celebrate();
  if (ui.openFine) {   // åbnet fra en notifikation: vis bøden
    const id = ui.openFine; ui.openFine = null;
    history.replaceState(null, '', '#boeder');
    setTimeout(() => { const f = findFine(id); if (f) sheetFine(f); }, 0);
  }
}
/* Når den samme side tegnes igen (fx fordi appen henter nyt i baggrunden), beholdes det, man har
   skrevet i søgefelterne, og hvor langt man har rullet i listerne. */
let shownView = '';
function keepView() {
  const view = `${ui.tab}-${ui.sub}`, same = view === shownView;
  shownView = view;
  if (!same) return () => {};
  const found = $$('input[data-filter]', appEl).filter(i => i.value).map(i => [i.dataset.filter, i.value]);
  const lists = $$('.scroll-box[id]', appEl).filter(b => b.scrollTop).map(b => [b.id, b.scrollTop]);
  const y = window.scrollY;
  return () => {
    for (const [sel, v] of found) { const i = $(`input[data-filter="${sel}"]`, appEl); if (i) { i.value = v; filterRows(i); } }
    for (const [id, top] of lists) { const b = document.getElementById(id); if (b) b.scrollTop = top; }
    if (window.scrollY !== y) window.scrollTo(0, y);
  };
}
/* Søgefelter over en liste: vis kun de rækker, der passer. */
function filterRows(el) {
  const q = lc(el.value).trim(), box = $(el.dataset.filter);
  if (box) $$('[data-s]', box).forEach(r => { r.hidden = !!q && !r.dataset.s.includes(q); });
}
/* Store beløb gøres mindre, til de passer i feltet (ens i hele rækken). */
function fitNumbers(root) {
  $$('.stats', root).forEach(row => {
    const bs = $$('.stat b', row);
    bs.forEach(b => { b.style.fontSize = ''; });
    const over = Math.max(1, ...bs.map(b => b.clientWidth ? b.scrollWidth / b.clientWidth : 1));
    if (over > 1) { const px = Math.max(11, Math.floor(parseFloat(getComputedStyle(bs[0]).fontSize) / over * 2) / 2); bs.forEach(b => { b.style.fontSize = px + 'px'; }); }
  });
}
window.addEventListener('resize', () => { fitNumbers(appEl); fitNumbers(sheetEl); });
/* Rækker med knapper (filtre og Styring-menuen): på telefonen swiper man sidelæns.
   Rækken husker, hvor langt man har swipet, den valgte knap holdes synlig,
   og en blød kant viser, når der er flere knapper til siden. */
const rowScroll = {};
function fixRows() {
  appEl.querySelectorAll('.chips, .subnav').forEach((row, i) => {
    const key = `${ui.tab}:${i}`;
    if (rowScroll[key] != null) row.scrollLeft = rowScroll[key];
    const on = row.querySelector('.on');
    if (on) {
      const r = row.getBoundingClientRect(), o = on.getBoundingClientRect();
      if (o.left < r.left || o.right > r.right) row.scrollLeft += (o.left + o.width / 2) - (r.left + r.width / 2);
    }
    const edge = () => {
      row.classList.toggle('more-l', row.scrollLeft > 4);
      row.classList.toggle('more-r', row.scrollLeft + row.clientWidth < row.scrollWidth - 4);
      rowScroll[key] = row.scrollLeft;
    };
    edge();
    row.addEventListener('scroll', edge, { passive: true });
  });
}
function header() {
  // Kun Hjem har den store topbjælke med navn og profil; de andre sider får en smal grøn kant (Tims ønske).
  if (ui.tab !== 'hjem') return `<header class="top awning slim" aria-hidden="true"></header>`;
  return `<header class="top awning"><div class="top-in"><a class="brand" href="#hjem">${LOGO}<span>${APP_NAME}</span></a>
    <button class="me-btn" data-act="profile" aria-label="Min profil">${avatar(me().id, me().name, "me-av")}</button></div></header>`;
}
function tabbar() {
  const items = [['hjem', 'Hjem'], ['giv', 'Giv bøde'], ['boeder', 'Bøder'], ['saldo', 'Brugere']];
  if (hasRoles()) items.push(['styring', 'Styring']);
  const badge = myTodo(), tab = ui.tab === 'guide' ? 'hjem' : ui.tab;   // guiden hører til Hjem
  return `<nav class="tabs" aria-label="Menu"><div class="tabs-in">${items.map(([k, l]) =>
    `<a class="tab${tab === k ? ' on' : ''}" href="#${k}"${ui.tab === k ? ' aria-current="page"' : ''}>${ICON[k]}<span>${l}</span>${k === 'styring' && badge ? `<span class="badge">${badge}</span>` : ''}</a>`).join('')}</div></nav>`;
}
function renderMessage(title, text, withLogout) {
  appEl.innerHTML = `<div class="auth"><div class="auth-hero awning">${FLAGS}<h1>${APP_NAME}</h1></div><div class="auth-card">
    <h2>${esc(title)}</h2><p class="lead" style="margin-top:8px">${esc(text)}</p>
    <div class="btn-row"><button class="btn primary" data-act="retry">Prøv igen</button>${withLogout ? '<button class="btn ghost" data-act="logout">Log ud</button>' : ''}</div></div></div>`;
}

/* ---------- Log ind og opret ---------- */
/* Solen fra parkens logo (brugt med parkens tilladelse), tegnet op som vektor. */
const SUN_INNER = `<path fill="#001e74" d="M5.5 29.4C4.1 28.7 3.4 28.3 2.4 27.2C1.9 26.7 1.5 26.3 1.5 26.3C1.5 26.3 1.4 26 1.1 25.7C0.9 25.3 0.7 25 0.6 24.8C0.6 24.7 0.5 24.5 0.4 24.4C0.2 24.1 -0.2 23.1 -0.2 23C-0.2 23 -0.2 22.9 -0.3 22.8C-0.3 22.7 -0.5 22.4 -0.6 22C-0.7 21.7 -0.9 21.2 -0.9 21C-1 20.8 -1.1 20.6 -1.1 20.5C-1.1 20.4 -1.2 20.1 -1.3 19.8C-1.4 19.6 -1.4 19.4 -1.4 19.3C-1.3 19.2 -1.4 19 -1.5 19C-1.8 19.3 -3 21.2 -3 21.4C-3 21.5 -3 21.5 -3.1 21.6C-3.1 21.6 -3.2 21.8 -3.4 22C-3.6 22.6 -4.7 24 -5.4 24.7C-5.7 25.1 -6.7 25.9 -7 26.1C-7.9 26.6 -8.4 26.7 -9.4 26.7C-10 26.6 -10.2 26.6 -10.3 26.5C-10.4 26.4 -10.5 26.3 -10.6 26.3C-11 26.1 -12.2 24.3 -12.5 23.4C-12.7 22.5 -12.8 22.4 -12.8 20.7C-12.8 18.7 -12.7 17.9 -12.5 17C-12.2 15.7 -12.2 15.4 -12.1 15.1C-12.1 14.8 -12.1 14.6 -12.2 14.6C-12.3 14.4 -12.8 14.6 -13.6 15.1C-14.2 15.6 -14.8 15.8 -15.1 15.9C-15.2 15.9 -15.5 15.9 -15.9 16C-16.2 16.1 -16.6 16.2 -16.9 16.3C-17.4 16.3 -17.4 16.3 -17.8 16.1C-18.6 15.6 -19.2 14.7 -19.4 13.7C-19.5 13.2 -19.5 11.5 -19.4 10.9C-19.4 10.9 -19.4 10.7 -19.3 10.5C-19.3 10.3 -19.2 10.1 -19.2 10C-19.1 9.9 -19.1 9.7 -19.1 9.6C-19.1 9.5 -19 9.3 -18.9 9C-18.9 8.8 -18.7 8.5 -18.6 8.2C-18.3 7.3 -18 6.8 -17 5.3C-16.9 5.2 -16.8 5 -16.8 5C-16.8 4.9 -16.7 4.8 -16.6 4.8C-16.4 4.6 -15.7 3.5 -15.5 3.1C-15.4 3 -15.3 2.8 -15.2 2.7C-15 2.4 -14.9 2.1 -15 1.9C-15.1 1.8 -16.6 1.3 -16.8 1.3C-16.9 1.3 -17 1.3 -17.1 1.2C-17.3 1.2 -17.4 1.1 -17.4 1.1C-17.5 1.1 -18.4 0.7 -18.7 0.5C-19.5 -0.1 -20.2 -1.1 -20.2 -2C-20.2 -2.2 -20 -2.9 -19.8 -3.3C-19.4 -4 -18.6 -4.6 -17.9 -4.7C-17.8 -4.7 -17.6 -4.7 -17.5 -4.8C-17.4 -4.8 -16.9 -4.9 -15.8 -5C-15.5 -5 -15.1 -5 -15 -5.1C-14.9 -5.1 -14.7 -5.1 -14.6 -5.2C-14.2 -5.2 -14.2 -5.3 -14.5 -5.7C-14.8 -6.2 -15 -6.4 -15.9 -7.2C-17.4 -8.6 -17.4 -8.7 -17.9 -9.5C-18.2 -9.9 -18.4 -10.3 -18.4 -10.4C-18.6 -10.7 -19.1 -11.8 -19.1 -11.9C-19.1 -12 -19.1 -12.1 -19.2 -12.3C-19.4 -12.7 -19.4 -13.9 -19.2 -14.3C-19.1 -14.5 -19.1 -14.6 -19.1 -14.7C-19.1 -14.8 -18.9 -15.3 -18.7 -15.7C-18.6 -15.9 -17.7 -16.7 -17.3 -16.8C-16.8 -17.1 -15.3 -17.1 -14.4 -16.8C-13.6 -16.7 -12.3 -16.1 -11.8 -15.7C-11.6 -15.6 -11.4 -15.4 -11.3 -15.4C-11.3 -15.4 -11.1 -15.2 -10.9 -15.1C-10.4 -14.8 -10.3 -14.8 -10.3 -16.1C-10.3 -16.6 -10.4 -17.3 -10.4 -17.5C-10.5 -18.3 -10.5 -19.1 -10.3 -19.7C-10.2 -19.8 -10.2 -20.1 -10.2 -20.3C-10 -22.1 -9.4 -23.3 -8.3 -24.1C-7.7 -24.5 -6.3 -24.6 -5.6 -24.2C-5.4 -24.2 -5.3 -24.1 -5.2 -24.1C-5.1 -24.1 -4.4 -23.4 -4.1 -23.1C-3.6 -22.3 -2.6 -20.7 -2.6 -20.5C-2.6 -20.4 -2.5 -20.4 -2.5 -20.3C-2.4 -20.3 -2.4 -20.2 -2.3 -20.1C-2.3 -20 -2.2 -19.7 -2 -19.4C-1.9 -19.1 -1.8 -18.8 -1.8 -18.8C-1.8 -18.8 -1.7 -18.7 -1.4 -18C-1.3 -17.7 -1.2 -17.3 -0.9 -16.6C-0.9 -16.4 -0.8 -16.3 -0.7 -16.3C-0.7 -16.3 -0.4 -16.8 -0.1 -17.4C1.5 -20.5 2.8 -22.2 4.7 -23.7C5.4 -24.2 6.8 -24.9 7.2 -25C7.4 -25 7.5 -25.1 7.5 -25.1C7.7 -25.3 8.9 -25.1 9.6 -24.8C10.5 -24.3 11.2 -23.5 11.3 -22.7C11.4 -21.7 11.3 -19.3 11.1 -18.7C11.1 -18.6 11 -18.4 11 -18.2C11 -18 10.9 -17.8 10.9 -17.8C10.9 -17.7 10.8 -17.6 10.8 -17.5C10.8 -17.4 10.7 -17.1 10.6 -16.9C10.6 -16.7 10.5 -16.4 10.4 -16.2C10.4 -16.1 10.3 -15.8 10.3 -15.7C10.1 -15.1 10 -14.9 9.8 -14.3C9.7 -14 9.6 -13.8 9.6 -13.7C9.4 -13.3 9.7 -13.2 10.2 -13.5C10.3 -13.6 10.6 -13.7 10.8 -13.8C10.9 -13.9 11.2 -14.1 11.4 -14.2C11.5 -14.3 11.8 -14.4 12 -14.5C12.1 -14.6 12.5 -14.8 12.8 -14.9C13 -15.1 13.6 -15.4 13.9 -15.6C14.3 -15.7 14.6 -15.9 14.7 -16C14.7 -16 14.8 -16 14.9 -16C15 -16 15.1 -16.1 15.2 -16.1C15.3 -16.2 16.8 -16.7 17.2 -16.8C18 -16.9 18.3 -17 19.2 -16.9C20.5 -16.9 20.6 -16.9 21.2 -16.7C22.9 -16.1 23.2 -15.5 23.2 -13.4C23.1 -12.1 23.1 -12 22.4 -10.9C22 -10.3 20.7 -9 20.2 -8.7C20.2 -8.6 20 -8.5 19.8 -8.3C19.4 -8 18.2 -7.1 17.5 -6.6C17.3 -6.5 16.9 -6.2 16.4 -6C16 -5.7 15.6 -5.4 15.5 -5.4C15.3 -5.3 15.1 -5.1 15.1 -5C15.1 -4.9 15.4 -4.6 15.6 -4.6C15.7 -4.6 15.9 -4.5 16.1 -4.5C16.3 -4.4 16.7 -4.3 16.9 -4.3C17.1 -4.3 17.5 -4.2 17.6 -4.2C17.8 -4.1 18 -4 18.1 -4C18.1 -4 18.5 -3.9 18.8 -3.8C19.2 -3.7 19.6 -3.6 19.7 -3.5C20 -3.4 21.3 -2.8 21.3 -2.7C21.4 -2.7 21.5 -2.6 21.6 -2.6C22.5 -2.2 24.1 -0.6 24.4 0C24.4 0.1 24.5 0.3 24.6 0.4C24.9 0.9 24.9 1 24.9 1.8C24.9 2.4 24.9 2.6 24.8 2.9C24.7 3.1 24.6 3.2 24.6 3.3C24.6 3.4 24 4.3 23.6 4.6C23.4 4.9 23.1 5.1 22.9 5.2C22.6 5.3 22.3 5.5 22.2 5.5C22.1 5.6 21.8 5.7 21.6 5.7C21.3 5.8 21 5.9 20.8 5.9C20 6.1 17.2 6.2 16.6 6.1C16.5 6.1 16.1 6 15.6 6C15 6 14.9 6 14.8 6.1C14.6 6.3 14.9 6.8 15.5 7.3C15.8 7.6 16 7.9 16.1 8C16.1 8.1 16.4 8.5 16.7 8.9C17.5 9.9 17.8 10.3 18 10.5C18.7 11.7 18.8 11.8 18.9 12.1C19 12.2 19.1 12.4 19.2 12.6C19.3 12.9 19.4 13.1 19.4 13.1C19.4 13.2 19.5 13.3 19.5 13.4C19.7 13.8 20 14.6 20 14.9C20 15.1 20.1 15.4 20.1 15.6C20.3 16.1 20.3 17.4 20.2 17.9C20.1 18.1 20.1 18.4 20 18.5C19.9 19.3 19.3 20 18.4 20.3C17.9 20.5 16.8 20.5 16.2 20.3C15.8 20.2 15.8 20.2 15.6 20.2C15.4 20.2 13.5 18.8 12.3 17.6C11.8 17.1 10 15.2 9.6 14.7C9.4 14.4 9.3 14.4 9.2 14.5C9.2 14.6 9.1 14.7 9.1 14.7C9.2 15.1 9.2 15.4 9.3 16.1C9.3 16.5 9.3 16.9 9.4 16.9C9.4 17 9.5 17.4 9.5 17.7C9.5 18.1 9.6 18.4 9.6 18.5C9.6 18.6 9.6 18.8 9.6 18.9C9.7 19 9.7 19.2 9.7 19.3C9.9 20.4 9.9 24.7 9.7 25.3C9.6 25.4 9.6 25.6 9.6 25.7C9.5 26.1 9.3 26.6 9.1 27.1C9 27.3 8.9 27.5 8.9 27.6C8.9 27.8 8.7 28 8.4 28.3C7.9 28.8 7.2 29.2 6.3 29.3C5.8 29.4 5.7 29.4 5.5 29.4Z"/><path fill="#f3c742" fill-rule="evenodd" d="M5 27.8C4.6 27.6 3.9 27.1 3.5 26.7C3.1 26.3 2.5 25.6 2.5 25.5C2.5 25.5 2.4 25.3 2.3 25.2C1.9 24.7 1 22.8 0.8 22.1C0.8 21.9 0.7 21.6 0.6 21.6C0.6 21.5 0.5 21.3 0.5 21.2C0.5 21.1 0.5 20.8 0.4 20.6C0.4 20.3 0.3 19.9 0.3 19.7C0.2 19.4 0.2 19.2 0.2 19.1C0.2 19 0.2 18.6 0.1 18.1C0.1 17.5 0.1 17 0.1 16.9C0 16.5 0 14.2 0.1 14C0.2 13.3 0.5 13.1 1.7 13C2.1 12.9 3.3 12.6 3.7 12.5C3.8 12.4 4 12.4 4.1 12.4C4.2 12.4 4.7 12.2 5.2 12C6.7 11.5 7 11.5 7.1 12.4C7.2 12.6 7.3 13.2 7.4 13.5C7.5 13.9 7.6 14.3 7.6 14.4C7.7 14.9 7.8 15.3 8 16.1C8.1 16.7 8.2 17.3 8.3 17.4C8.3 17.9 8.4 18.8 8.5 19C8.6 19.3 8.6 19.5 8.6 20C8.7 20.2 8.7 20.6 8.7 20.7C8.9 21.9 8.9 21.8 8.8 22.6C8.7 22.9 8.7 23.3 8.7 23.4C8.7 23.7 8.6 24 8.5 24.6C8.4 25.1 8.3 25.4 8.3 25.8C8.2 26 8.2 26.2 8.1 26.3C8 26.4 7.9 26.6 7.8 26.8C7.6 27.2 7.1 27.6 6.5 27.8C5.9 27.9 5.3 28 5 27.8ZM-9.8 25C-10.3 24.9 -10.7 24.2 -11.1 23L-11.3 22.4L-11.3 20.5C-11.3 18.9 -11.3 18.5 -11.1 17.2C-11.1 17.1 -11.1 17 -11 16.9C-11 16.8 -10.9 16.5 -10.8 16.1C-10.6 15.2 -10.4 14.4 -10 13.2C-9.8 12.9 -9.7 12.4 -9.6 12.2C-9.3 11.5 -9.1 11.1 -8.7 10.6C-8.3 10.1 -8.1 10.1 -7.7 10.4C-7.5 10.5 -7.4 10.6 -7.3 10.6C-7.3 10.6 -7.2 10.6 -7.1 10.7C-6.9 10.7 -6.6 10.9 -6.2 11.1C-5.9 11.3 -5.6 11.5 -5.5 11.5C-5.5 11.5 -5.3 11.6 -5.1 11.7C-4.9 11.8 -4.6 11.9 -4.4 12C-4.2 12.1 -3.6 12.3 -3.2 12.5C-2.1 12.8 -1.9 12.9 -1.7 13.1C-1.5 13.5 -1.6 14.5 -2 15.7C-2.2 16.2 -2.3 16.6 -2.3 16.7C-2.3 16.7 -2.4 16.9 -2.5 17.2C-2.6 17.4 -2.7 17.7 -2.7 17.8C-2.7 17.9 -3.5 19.5 -4.1 20.3C-4.3 20.6 -4.5 20.9 -4.5 21.1C-4.6 21.2 -4.7 21.4 -4.9 21.6C-5 21.8 -5.1 21.9 -5.1 22C-5.1 22.1 -6 23 -6.3 23.3C-7.8 24.8 -8.8 25.2 -9.8 25ZM16.2 18.8C15.6 18.5 15.1 18.2 13.8 17.3C13.3 16.9 12.9 16.5 12.9 16.4C12.9 16.3 12.7 16.1 12.5 16C12 15.6 11.1 14.4 10.3 13.2C10 12.7 9.7 12.3 9.7 12.3C9.6 12.1 9.2 11.6 8.9 10.9C8.8 10.6 8.7 10.4 8.7 10.3C8.7 10.1 8.9 9.6 9.2 9.2C9.3 8.9 9.6 8.5 9.8 8.2C11 6.4 11.3 6.1 11.7 6.1C12 6.1 12.3 6.2 13.1 6.8C14.8 8.2 17.3 11.4 17.9 13.1C18 13.4 18.2 13.7 18.2 13.9C18.5 14.5 18.7 14.9 18.7 15.3C18.9 16.5 18.9 16.5 18.8 17.4C18.7 18.4 18.5 18.7 17.9 19C17.4 19.3 17 19.2 16.2 18.8ZM-17.2 14.6C-17.5 14.5 -17.8 14.3 -18 13.8C-18.2 13.4 -18.2 12.8 -18 11.1C-18 10.6 -17.8 9.9 -17.7 9.6C-17.4 8.7 -17.2 8.1 -17.2 8C-17.2 7.9 -17.2 7.8 -17.1 7.8C-17.1 7.7 -16.9 7.5 -16.8 7.2C-16.1 5.7 -15.2 4.5 -14.1 3.6C-13.6 3.1 -13.3 3 -12.9 3C-12.6 3.1 -12.5 3.3 -12.1 4C-11.9 4.3 -11.7 4.7 -11.7 4.7C-11.6 4.8 -11.5 5 -11.4 5.2C-11.3 5.4 -11.2 5.7 -11.2 5.8C-11.1 5.9 -11 6.1 -11 6.2C-10.9 6.2 -10.7 6.8 -10.3 7.4C-9.7 8.8 -9.6 9 -10 9.7C-10.3 10.3 -10.6 10.6 -11.9 12C-13.1 13.2 -13.9 13.7 -14.6 14.1C-14.8 14.1 -15 14.3 -15.2 14.3C-15.8 14.7 -16.5 14.8 -17.2 14.6ZM-1.4 11.5C-1.5 11.5 -1.6 11.5 -1.8 11.5C-2.2 11.4 -3.3 11.1 -3.8 11C-4.4 10.8 -5.6 10.2 -5.6 10.1C-5.6 10.1 -5.8 10 -6 9.8C-6.6 9.5 -7.8 8.5 -8.2 8.1C-8.5 7.7 -9.1 7 -9.1 7C-9.1 6.9 -9.2 6.8 -9.3 6.6C-10 5.6 -10.8 3.1 -10.8 2.1C-10.8 1.8 -10.6 1.5 -10.4 1.3C-10 1.1 -9.9 0.6 -10.2 0.4C-10.9 0 -11 -0.3 -10.9 -1.6C-10.9 -2.5 -10.8 -3 -10.6 -3.3C-10.5 -3.4 -10.4 -3.7 -10.3 -4C-10.1 -4.5 -9.7 -5.7 -9.4 -6.2C-9.3 -6.4 -9.1 -6.6 -9.1 -6.8C-9 -6.9 -8.7 -7.2 -8.5 -7.5C-7.9 -8 -7.7 -8 -6.9 -7C-6.6 -6.7 -6.3 -6.7 -6 -7C-5.9 -7.2 -5.9 -7.2 -5.9 -7.6C-5.9 -7.8 -6 -8.1 -6 -8.2C-6.1 -8.3 -6.1 -8.5 -6.1 -8.6C-6.1 -8.8 -6.2 -8.9 -6.2 -9C-6.2 -9.3 -6.1 -9.5 -5.8 -9.8C-5.1 -10.6 -3.2 -11.5 -1.8 -11.8C-1.7 -11.8 -1.6 -11.8 -1.4 -11.9C-1.1 -11.9 1 -12 1.4 -11.9C1.6 -11.9 1.9 -11.8 2.1 -11.8C2.3 -11.8 2.6 -11.7 2.8 -11.6C3.1 -11.5 3.3 -11.5 3.3 -11.5C3.3 -11.6 5.1 -10.8 5.5 -10.5C6 -10.2 6 -10 6 -9.2C6.1 -8.7 6.5 -8.4 6.9 -8.7C7 -8.8 7.1 -8.9 7.5 -8.9C7.9 -8.9 8 -8.9 8.1 -8.7C8.9 -7.7 10.2 -4.7 10.3 -3.5C10.3 -3.3 10.4 -3.1 10.4 -3C10.7 -2.3 10.7 2.3 10.4 2.8C10.4 2.9 10.3 3 10.2 3C10 3.1 9.8 3.5 9.8 3.6C9.8 3.7 9.8 3.9 9.9 4.1C10 4.7 10 5.2 9.6 5.9C9.4 6.5 8.6 7.6 8.4 7.6C8.4 7.6 8.3 7.7 8.3 7.9C8.1 8.2 7.6 8.5 7.2 8.5C6.8 8.6 6.7 8.7 6.5 9.2C6.1 9.9 5.7 10.3 4.8 10.6C4.6 10.6 4.3 10.7 4.1 10.8C3.7 11 3.3 11.1 2.6 11.2C2.4 11.2 2.2 11.3 2.1 11.3C2 11.3 1.8 11.4 1.6 11.4C1.5 11.4 1.2 11.5 1 11.5C0.5 11.6 -1.4 11.6 -1.4 11.5ZM0.9 5.7C1.6 5.4 2 4.6 2.2 3.3C2.3 2.9 2.6 2.2 2.8 2C3 1.7 3 1.6 2.6 1.3C2.1 0.8 1.7 0.9 1.8 1.5C1.9 1.9 1.9 3 1.7 3.4C1.5 3.9 1.4 4.1 1.1 4.4C0.7 4.8 0.5 4.8 0 4.8C-0.4 4.7 -0.7 4.5 -1 3.8C-1.4 3.1 -1.4 2.8 -1.4 2C-1.4 1.1 -1.5 0.9 -1.8 1C-2.1 1.1 -2.7 1.5 -2.7 1.7C-2.7 1.8 -2.6 2.2 -2.5 2.7C-2.3 3.1 -2.1 3.7 -2 4.1C-1.8 4.9 -1.3 5.4 -0.6 5.8C-0.3 5.9 0.5 5.9 0.9 5.7ZM16.7 4.7C16.3 4.6 15.8 4.6 15.4 4.5C15.1 4.4 14.7 4.4 14.5 4.4C13.9 4.3 13.1 4 12.8 3.7C12.3 3.3 12.3 3.2 12.3 0.4C12.3 -2.7 12.3 -2.9 12.6 -3.3C12.7 -3.5 12.7 -3.5 13.4 -3.4C14.7 -3.4 15.1 -3.3 15.9 -3.1C16.3 -3 16.9 -2.9 17.2 -2.8C18.4 -2.6 20.2 -1.8 21.1 -1.1C21.4 -0.9 21.7 -0.6 21.9 -0.5C22 -0.4 22.2 -0.3 22.3 -0.2C22.3 -0.1 22.5 0.2 22.8 0.5C23.3 1.1 23.4 1.4 23.3 2C23.2 2.6 23.2 2.8 22.6 3.4C22.3 3.7 22 3.9 21.7 4.1C21.5 4.2 21.2 4.3 21 4.4C20.8 4.5 20.4 4.6 20.2 4.7C19.7 4.7 17.7 4.7 16.7 4.7ZM-14.2 0.1C-14.2 0.1 -14.6 0 -15 -0C-15.8 -0.1 -15.9 -0.1 -16.3 -0.2C-17.2 -0.4 -18.1 -1.1 -18.3 -1.6C-18.7 -2.4 -18.1 -3.2 -16.8 -3.4C-16 -3.5 -15.9 -3.5 -15.1 -3.6C-13.9 -3.6 -13 -3.4 -12.7 -3.1C-12.6 -2.9 -12.6 -2.8 -12.6 -1.9C-12.6 -0.2 -12.8 0 -13.7 0.1C-14 0.1 -14.2 0.1 -14.2 0.1ZM-2.4 -3.4C-2.1 -3.7 -2 -4.1 -2.1 -5.1C-2.2 -5.9 -2.6 -6.3 -3.1 -6.3C-3.7 -6.3 -4.1 -5.7 -4.2 -4.8C-4.2 -3.6 -3.1 -2.7 -2.4 -3.4ZM3.1 -4.2C3.5 -4.7 3.6 -6 3.2 -6.5C2.8 -7.2 2.1 -7.5 1.8 -7C1.3 -6.6 1.2 -5.9 1.5 -5.2C1.7 -4.5 1.9 -4.3 2.2 -4.1C2.7 -3.9 2.9 -3.9 3.1 -4.2ZM11.7 -5.8C11.6 -5.8 11.2 -6.3 11.2 -6.4C11.2 -6.5 11.1 -6.7 10.9 -7C10.7 -7.3 10.6 -7.5 10.6 -7.6C10.6 -7.6 10.5 -7.7 10.4 -7.8C10.3 -8 10.2 -8.1 10.2 -8.1C10.2 -8.2 10 -8.5 9.9 -8.8C9.5 -9.6 9.3 -10.4 9.4 -10.7C9.4 -11 10.3 -11.7 12 -12.9C12.4 -13.1 12.7 -13.4 12.8 -13.4C13 -13.6 13.6 -13.9 13.7 -13.9C13.7 -13.9 13.9 -14 14.1 -14.1C14.6 -14.5 16.1 -15.1 16.9 -15.4C17.4 -15.5 17.7 -15.5 19.1 -15.5L20.6 -15.5L21 -15.1C21.9 -14.2 22.1 -12.8 21.3 -11.6C21 -11.2 20.2 -10.3 19.6 -9.8C19.4 -9.7 18.9 -9.3 18.5 -9C18.1 -8.7 17.5 -8.3 17.2 -8.1C16.8 -8 16.3 -7.7 16.1 -7.5C15.6 -7.2 14.6 -6.6 13.9 -6.3C13 -5.8 12.1 -5.6 11.7 -5.8ZM-12.1 -6.3C-12.3 -6.4 -13.1 -6.9 -13.9 -7.5C-14.8 -8.1 -16.3 -9.8 -16.8 -10.7C-17.7 -12.1 -18 -13.5 -17.6 -14.2C-17.5 -14.3 -17.4 -14.6 -17.3 -14.8C-17 -15.3 -16.7 -15.5 -15.8 -15.5C-15 -15.5 -14.7 -15.4 -13.9 -15.1C-13 -14.7 -12.3 -14.3 -11.8 -13.7C-10.4 -12.3 -10.5 -12.4 -9.6 -11C-9.3 -10.5 -9.3 -10.5 -9.4 -10C-9.4 -9.2 -9.8 -8.4 -10.6 -7.5C-10.7 -7.4 -10.9 -7.1 -11 -6.8C-11.3 -6.4 -11.3 -6.4 -11.7 -6.3C-11.8 -6.2 -12 -6.3 -12.1 -6.3ZM-7.2 -11.6C-7.4 -11.7 -7.8 -12.5 -7.9 -12.8C-7.9 -13 -8 -13.5 -8.2 -13.9C-8.3 -14.4 -8.5 -14.9 -8.5 -15.1C-8.5 -15.4 -8.6 -15.6 -8.6 -15.6C-8.6 -15.6 -8.6 -15.8 -8.7 -16C-8.7 -16.1 -8.7 -16.4 -8.7 -16.6C-8.8 -17 -8.8 -19.8 -8.7 -20C-8.7 -20.2 -8.5 -21.1 -8.5 -21.3C-8.4 -21.8 -7.9 -22.4 -7.4 -22.6C-7 -22.7 -6.5 -22.7 -6.2 -22.6C-5.6 -22.3 -4.2 -20.6 -3.9 -19.6C-3.9 -19.4 -3.7 -19.1 -3.6 -18.9C-3.5 -18.7 -3.4 -18.3 -3.3 -18C-3.2 -17.7 -3.1 -17.2 -3 -16.9C-2.9 -16.7 -2.8 -16.2 -2.7 -16C-2.7 -15.8 -2.6 -15.3 -2.5 -15C-2.1 -13.8 -2.3 -13.4 -3.6 -12.9C-3.8 -12.8 -4.2 -12.6 -4.5 -12.4C-5.1 -12.1 -6.5 -11.6 -6.8 -11.6C-7 -11.5 -7.1 -11.6 -7.2 -11.6ZM6.1 -12.3C6.1 -12.3 5.9 -12.4 4.7 -12.7C4.3 -12.8 3.8 -13 3.7 -13.1C3.5 -13.1 3.2 -13.2 3.1 -13.2C2.5 -13.3 1.2 -13.8 0.8 -14C0.8 -14 0.7 -14.2 0.6 -14.3C0.5 -14.5 0.5 -14.6 0.6 -15C0.7 -15.3 0.8 -15.6 0.8 -15.7C0.8 -15.9 1.1 -16.7 1.7 -17.8C1.8 -18.1 2.1 -18.6 2.4 -18.9C2.6 -19.3 2.8 -19.7 2.9 -19.8C3.1 -20.2 4.1 -21.2 4.2 -21.4C4.3 -21.4 4.5 -21.6 4.8 -21.8C5.3 -22.3 6.1 -23 6.6 -23.3C7.2 -23.7 8 -23.8 8.5 -23.6C8.7 -23.5 9.8 -22.4 9.8 -22.3C9.8 -22.3 9.8 -22.2 9.9 -22.1C10 -21.7 10 -21.2 10 -20.4C10 -19.4 10 -19.2 9.8 -18.7C9.7 -18.5 9.7 -18.3 9.7 -18.3C9.7 -18.3 9.7 -18 9.6 -17.8C9.5 -17.5 9.4 -17.2 9.4 -17.2C9.4 -17.2 9.3 -16.9 9.1 -16.6C9 -16.3 8.9 -16 8.9 -15.9C8.8 -15.8 8.7 -15.5 8.6 -15.4C8.5 -15.3 8.4 -15 8.3 -14.8C8.2 -14.5 8.1 -14.2 8 -14.1C7.9 -13.9 7.7 -13.5 7.5 -13.2C7.1 -12.4 6.9 -12.3 6.5 -12.3C6.3 -12.3 6.1 -12.3 6.1 -12.3Z"/>`;
const SUN = `<svg class="sun-mark" viewBox="-30 -30 60 60" aria-hidden="true">${SUN_INNER}</svg>`;
/* Logoet (Tims valg 9/12): solen løfter et rødt kort. */
const LOGO_INNER = `<g transform="rotate(14 23.8 -19.4)"><rect x="14" y="-33" width="19.7" height="27.3" rx="2.9" fill="#d93a26" stroke="#001e74" stroke-width="1.3"/><path d="M17.3 -29.2v19.7" stroke="#fff" stroke-width="1.7" stroke-linecap="round" opacity=".3"/></g>${SUN_INNER}`;
const LOGO = `<svg class="sun-mark" viewBox="-22 -37 61 67" aria-hidden="true">${LOGO_INNER}</svg>`;
const FLAGS = `<svg class="flags" viewBox="0 0 400 34" preserveAspectRatio="xMidYMin slice" aria-hidden="true"><path d="M0 3Q100 31 200 3T400 3" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="1.5"/><path d="M-7 0h14l-7 15z" fill="#ffc928" transform="translate(25.0 9.1) rotate(11.9)"/><path d="M-7 0h14l-7 15z" fill="#d93a26" transform="translate(50.0 13.5) rotate(8.0)"/><path d="M-7 0h14l-7 15z" fill="#ffffff" transform="translate(75.0 16.1) rotate(4.0)"/><path d="M-7 0h14l-7 15z" fill="#5bb8ec" transform="translate(100.0 17.0) rotate(0.0)"/><path d="M-7 0h14l-7 15z" fill="#ffc928" transform="translate(125.0 16.1) rotate(-4.0)"/><path d="M-7 0h14l-7 15z" fill="#d93a26" transform="translate(150.0 13.5) rotate(-8.0)"/><path d="M-7 0h14l-7 15z" fill="#ffffff" transform="translate(175.0 9.1) rotate(-11.9)"/><path d="M-7 0h14l-7 15z" fill="#5bb8ec" transform="translate(225.0 9.1) rotate(11.9)"/><path d="M-7 0h14l-7 15z" fill="#ffc928" transform="translate(250.0 13.5) rotate(8.0)"/><path d="M-7 0h14l-7 15z" fill="#d93a26" transform="translate(275.0 16.1) rotate(4.0)"/><path d="M-7 0h14l-7 15z" fill="#ffffff" transform="translate(300.0 17.0) rotate(0.0)"/><path d="M-7 0h14l-7 15z" fill="#5bb8ec" transform="translate(325.0 16.1) rotate(-4.0)"/><path d="M-7 0h14l-7 15z" fill="#ffc928" transform="translate(350.0 13.5) rotate(-8.0)"/><path d="M-7 0h14l-7 15z" fill="#d93a26" transform="translate(375.0 9.1) rotate(-11.9)"/></svg>`;
/* Parkens sol bag en billet med "BØDE" på. */
const heroArt = `<svg class="hero-art" viewBox="0 0 300 192" aria-hidden="true">
  <g transform="translate(236 56) scale(2)">${SUN_INNER}</g>
  <defs><clipPath id="hero-tk"><path d="M52 64h186a12 12 0 0 1 12 12v19a12 12 0 0 0 0 24v19a12 12 0 0 1-12 12H52a12 12 0 0 1-12-12v-19a12 12 0 0 0 0-24V76a12 12 0 0 1 12-12z"/></clipPath></defs>
  <g transform="translate(-18 28) rotate(-6 145 107)"><g clip-path="url(#hero-tk)"><rect x="40" y="64" width="210" height="86" fill="#fff"/><rect x="40" y="64" width="54" height="86" fill="#d93a26"/>
  <text x="67" y="116" text-anchor="middle" font-family="Nunito,sans-serif" font-weight="900" font-size="22" fill="#fff" transform="rotate(-90 67 107)">Nº 1</text></g>
  <line x1="94" y1="68" x2="94" y2="146" stroke="#48ae0d" stroke-width="2.5" stroke-dasharray="5 6" opacity=".6"/>
  <text x="172" y="111" text-anchor="middle" font-family="Nunito,sans-serif" font-weight="900" font-size="40" fill="#d93a26" letter-spacing="1">BØDE</text>
  <text x="172" y="137" text-anchor="middle" font-family="Nunito,sans-serif" font-weight="800" font-size="20" fill="#002f63">50 kr.</text></g></svg>`;
function renderAuth() {
  const signup = ui.auth === 'signup';
  const areas = ui.signupAreas || [];
  appEl.innerHTML = `<div class="auth"><header class="auth-hero awning">${FLAGS}${heroArt}<h1>${APP_NAME}</h1>
    <p>Giv bøder til kollegerne, få dem godkendt af bøderådet, og betal med MobilePay.</p>
    ${ui.invite ? '<span class="invited">Du er inviteret</span>' : ''}</header>
    <div class="auth-card">
      <div class="seg" role="tablist"><button type="button" data-act="auth-mode" data-mode="login" class="${signup ? '' : 'on'}" role="tab" aria-selected="${!signup}">Log ind</button>
      <button type="button" data-act="auth-mode" data-mode="signup" class="${signup ? 'on' : ''}" role="tab" aria-selected="${signup}">Opret bruger</button></div>
      ${signup ? `<form data-form="signup" novalidate>
        <label class="field"><span>Dit navn</span><input class="inp" name="name" autocomplete="name" maxlength="40" required placeholder="Fx Mette K."><small>Det navn kollegerne ser. Brug gerne forbogstavet i efternavnet.</small></label>
        <label class="field"><span>E-mail</span><input class="inp" name="email" type="email" autocomplete="email" inputmode="email" required></label>
        <label class="field"><span>Vælg en kode</span><input class="inp" name="password" type="password" autocomplete="new-password" minlength="8" required><small>Mindst 8 tegn.</small></label>
        <label class="field"><span>Invitationskode</span><input class="inp" name="code" autocomplete="off" autocapitalize="characters" required value="${esc(ui.invite)}" data-act-blur="check-code"></label>
        <label class="field" id="area-field" ${areas.length ? '' : 'hidden'}><span>Dit område</span>
          <select class="inp" name="area"><option value="">Vælg område</option>${areas.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>
        <p class="err" id="auth-err" ${ui.authMsg ? '' : 'hidden'}>${esc(ui.authMsg || '')}</p>
        <button class="btn primary block" type="submit">Opret bruger</button>
      </form>` : `<form data-form="login" novalidate>
        <label class="field"><span>E-mail</span><input class="inp" name="email" type="email" autocomplete="username" inputmode="email" required></label>
        <label class="field"><span>Kode</span><input class="inp" name="password" type="password" autocomplete="current-password" required></label>
        <p class="err" id="auth-err" ${ui.authMsg ? '' : 'hidden'}>${esc(ui.authMsg || '')}</p>
        <button class="btn primary block" type="submit">Log ind</button>
        <p class="muted small" style="margin-top:14px">Glemt koden? Bed en administrator om en ny midlertidig kode.</p>
      </form>`}
    </div><p class="auth-foot">Ny her? Du skal have en invitationskode fra bøderådet.</p></div>`;
  if (signup && ui.invite && !ui.signupAreas) checkCode(ui.invite);
}
function authErr(e) {
  const m = lc(e && e.message), c = (e && e.code) || '';
  if (c === 'invalid_credentials' || m.includes('invalid login')) return 'Forkert e-mail eller kode.';
  if (c === 'user_already_exists' || c === 'email_exists' || m.includes('already registered')) return 'Der findes allerede en bruger med den e-mail. Log ind i stedet.';
  if (c === 'weak_password' || m.includes('password should')) return 'Koden er for svag. Brug mindst 8 tegn.';
  if (c === 'email_address_invalid' || (m.includes('email') && m.includes('invalid'))) return 'E-mailadressen ser forkert ud.';
  if (c.startsWith('over_') || m.includes('rate limit') || (e && e.status === 429)) return 'For mange forsøg lige nu. Vent et par minutter og prøv igen.';
  if (c === 'email_not_confirmed' || m.includes('not confirmed')) return 'E-mailen er ikke bekræftet. Bed administratoren slå "Confirm email" fra i Supabase.';
  if (c === 'signup_disabled' || m.includes('signups not allowed')) return 'Det er slået fra at oprette nye brugere.';
  if (m.includes('database error saving new user')) return 'Brugeren kunne ikke oprettes. Tjek invitationskode, navn og område.';
  if (m.includes('failed to fetch') || m.includes('network')) return 'Ingen forbindelse. Tjek internettet og prøv igen.';
  return 'Det gik ikke: ' + ((e && e.message) || 'ukendt fejl');
}
function showAuthErr(msg) { const el = $('#auth-err'); if (el) { el.textContent = msg; el.hidden = !msg; } ui.authMsg = msg; }
async function checkCode(code) {
  if (!code || code.trim().length < 4) return;
  try {
    const r = await api('check_signup', { p_code: code.trim() });
    if (r && r.ok) {
      ui.signupAreas = r.areas || [];
      const f = $('#area-field'); const sel = f && $('select', f);
      if (f && sel) {
        const cur = sel.value;
        sel.innerHTML = '<option value="">Vælg område</option>' + ui.signupAreas.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
        sel.value = cur; f.hidden = !ui.signupAreas.length;
      }
      if (ui.authMsg && /invitationskode/i.test(ui.authMsg)) showAuthErr('');
    } else if (r) showAuthErr(r.message);
  } catch { /* vises ved oprettelse */ }
}
async function doSignup(form, btn) {
  const d = Object.fromEntries(new FormData(form));
  const name = String(d.name || '').trim(), email = String(d.email || '').trim(), pw = String(d.password || ''), code = String(d.code || '').trim();
  if (name.length < 2) return showAuthErr('Skriv dit navn.');
  if (!/^\S+@\S+\.\S+$/.test(email)) return showAuthErr('Skriv en rigtig e-mailadresse.');
  if (pw.length < 8) return showAuthErr('Koden skal være mindst 8 tegn.');
  if (!code) return showAuthErr('Skriv invitationskoden.');
  const chk = await api('check_signup', { p_code: code, p_name: name }).catch(e => ({ ok: false, message: e.message }));
  if (!chk.ok) {
    if (chk.areas) ui.signupAreas = chk.areas;
    return showAuthErr(chk.message);
  }
  ui.signupAreas = chk.areas || [];
  if (ui.signupAreas.length && !d.area) {
    const f = $('#area-field'); if (f && f.hidden) { checkCode(code); }
    return showAuthErr('Vælg dit område.');
  }
  const meta = { name, invite_code: code };
  if (d.area) meta.area_id = String(d.area);
  const { data, error } = await sb.auth.signUp({ email, password: pw, options: { data: meta } });
  if (error) return showAuthErr(authErr(error));
  if (!data.session) return showAuthErr('Brugeren er oprettet, men Supabase kræver e-mail-bekræftelse. Bed administratoren slå "Confirm email" fra, og log så ind.');
  session = data.session; ui.authMsg = ''; ui.invite = '';
  toast(`Velkommen, ${name}!`);
  await load();
}
async function doLogin(form) {
  const d = Object.fromEntries(new FormData(form));
  const email = String(d.email || '').trim(), pw = String(d.password || '');
  if (!email || !pw) return showAuthErr('Skriv e-mail og kode.');
  const { data, error } = await sb.auth.signInWithPassword({ email, password: pw });
  if (error) return showAuthErr(authErr(error));
  session = data.session; ui.authMsg = '';
  await load();
}

/* ---------- Hjem ---------- */
function viewHome() {
  const p = mePerson(), bal = p.balance || 0, waiting = p.reported || 0, frozen = myFrozen(), toPay = myOpen();
  let slip;
  if (bal > 0) {
    slip = `<section class="balance ticket-cut"><p class="lbl">Du skylder</p><p class="big">${kr(bal)}</p>
      <p class="sub">Bøder i alt ${kr(p.fined)} · Betalt ${kr(p.paid)}</p>
      ${waiting ? `<span class="wait">${kr(waiting)} venter på kassereren</span>` : ''}

      ${toPay > 0 ? `<div><button class="btn dark" data-act="pay">Betal ${kr(toPay)}</button></div>` : ''}</section>`;
  } else {
    slip = `<section class="balance zero ticket-cut"><p class="lbl">${bal < 0 ? 'Du har penge til gode' : 'Du skylder ingenting'}</p>
      <p class="big">${kr(Math.abs(bal))}</p><p class="sub">Bøder i alt ${kr(p.fined)} · Betalt ${kr(p.paid)}</p>
      ${waiting ? `<span class="wait">${kr(waiting)} venter på kassereren</span>` : ''}</section>`;
  }
  // Bøder med indsigelse står uden for saldoen, til ældsterådet har afgjort dem.
  if (frozen) slip = slip.replace('</section>', `<span class="wait">${kr(frozen)} er sat på pause, mens din indsigelse behandles</span></section>`);
  const todos = [];
  const nd = toDecide().length, nc = toConfirm().length;
  if (nd) todos.push(`<a class="todo" href="#styring-raad"><span class="n">${nd}</span><span class="grow">${nd === 1 ? 'forslag venter' : 'forslag venter'} på bøderådet</span><span class="arrow">›</span></a>`);
  const nj = toJudge().length;
  if (nj) todos.push(`<a class="todo" href="#styring-indsigelser"><span class="n">${nj}</span><span class="grow">${nj === 1 ? 'indsigelse venter' : 'indsigelser venter'} på ældsterådet</span><span class="arrow">›</span></a>`);
  const nr = removedNew().length;
  if (nr) todos.push(`<a class="todo alert" href="#styring-fjernet"><span class="n">${nr}</span><span class="grow">${nr === 1 ? 'bøde er' : 'bøder er'} slettet af en anden end den, der gav ${nr === 1 ? 'den' : 'dem'}</span><span class="arrow">›</span></a>`);
  if (nc) todos.push(`<a class="todo" href="#styring-kasse"><span class="n">${nc}</span><span class="grow">${nc === 1 ? 'betaling skal' : 'betalinger skal'} bekræftes</span><span class="arrow">›</span></a>`);
  const np = toPayCount();
  if (np) todos.unshift(`<button type="button" class="todo pay" data-act="pay"><span class="n">${np}</span><span class="grow">${np === 1 ? 'bøde mangler' : 'bøder mangler'} at blive betalt${toPay > 0 ? ` <span class="todo-s">${kr(toPay)} i alt · tryk for at betale</span>` : ''}</span><span class="arrow">›</span></button>`);
  // Alt, der venter på én, samlet i ét kort. Tallet er det samme som på app-ikonet.
  const nAll = np + nd + nj + nr + nc;
  const todoCard = todos.length ? `<section class="todo-card" aria-label="Venter på dig"><div class="todo-h"><h2>Venter på dig</h2><span class="todo-total">${nAll}</span></div>
    ${todos.join('')}<p class="todo-foot">Det samme tal står på app-ikonet. Det forsvinder, når tingene er klaret.</p></section>` : '';
  const tips = [];
  if (me().is_admin) {
    if (S.settings.season_paused) tips.push(`<div class="tip"><h3>Sæsonpausen er slået til</h3><p class="small">Der kommer ingen automatiske bøder eller påmindelser, før du starter sæsonen.</p><a class="linkbtn" href="#styring-indstillinger">Gå til Indstillinger ›</a></div>`);
    if (!S.settings.box) tips.push(`<div class="tip warn"><h3>Mangler: MobilePay Box</h3><p>Skriv nummeret på jeres box, så kollegerne kan betale.</p><a class="linkbtn" href="#styring-indstillinger">Gå til indstillinger ›</a></div>`);
    const council = activePeople().filter(x => x.is_council || x.is_admin).length;
    if (council < 2) tips.push(`<div class="tip warn"><h3>Vælg bøderådet</h3><p>Ingen kan godkende bøder til sig selv, så vælg mindst 2 personer til bøderådet.</p><a class="linkbtn" href="#styring-brugere">Gå til Invitér og roller ›</a></div>`);
    const bt = backupTip(); if (bt) tips.push(bt);
    if (!activePeople().some(x => x.is_cashier)) tips.push(`<div class="tip warn"><h3>Vælg en kasserer</h3><p>Kassereren bekræfter, at pengene er kommet ind i MobilePay Box.</p><a class="linkbtn" href="#styring-brugere">Gå til Invitér og roller ›</a></div>`);
  }
  const standalone = isStandalone();
  const pt = pushTip(); if (pt) tips.push(pt);
  if (!standalone && store.get('tip-install') !== 'luk') {
    tips.push(isIOS()
      ? `<div class="tip"><h3>Læg ${APP_NAME} på hjemmeskærmen</h3><p class="small">Så åbner den som en app, og du kan få notifikationer på din iPhone.</p><div class="btn-row"><button class="btn primary sm" data-act="ios-guide">Vis mig hvordan</button><button class="linkbtn" data-act="tip-close">Luk</button></div></div>`
      : `<div class="tip"><h3>Læg ${APP_NAME} på hjemmeskærmen</h3><p class="small">Tryk på ⋮ i Chrome, og vælg "Føj til startskærm" (eller "Installér app").</p><button class="linkbtn" data-act="tip-close">Luk</button></div>`);
  }
  const mine = S.fines.filter(f => f.recipient_id === me().id && f.status !== 'withdrawn');
  const myProps = S.fines.filter(f => f.proposer_id === me().id && f.recipient_id !== me().id);
  const myPays = S.payments.filter(x => x.user_id === me().id);
  return `<p class="page-title">Hej ${esc(me().name.split(' ')[0])}</p>${slip}${guideTip()}${lateReminder()}${todoCard}${boxOverview()}${rankTeaser()}${weekTeaser()}${tips.join('')}
    <div class="folds">
    ${fold('mine', 'Mine bøder', mine.length ? `${mine.length}${toPay > 0 ? ` · ${kr(toPay)} mangler` : ''}` : '0',
      mine.length ? `<div class="list">${mine.slice(0, 5).map(f => fineCard(f)).join('')}</div>${mine.length > 5 ? `<a class="btn ghost block sm more-link" href="#boeder" data-act="filter-link" data-f="mig">Se alle ${mine.length}</a>` : ''}` : '<p class="empty">Du har ingen bøder. Endnu.</p>')}
    ${myProps.length ? fold('givet', 'Bøder jeg har givet', String(myProps.length),
      `<div class="list">${myProps.slice(0, 5).map(f => fineCard(f)).join('')}</div>${myProps.length > 5 ? `<a class="btn ghost block sm more-link" href="#boeder" data-act="filter-link" data-f="fra-mig">Se alle ${myProps.length}</a>` : ''}`) : ''}
    ${myPays.length ? fold('betalinger', 'Mine betalinger', String(myPays.length), `<div class="rows">${myPays.slice(0, 10).map(x => payRow(x, true)).join('')}</div>`) : ''}
    </div>
    <a class="guide-link" href="#guide"><span class="ti" aria-hidden="true">📖</span><span class="grow"><b>Sådan virker appen</b><span>Guide til alt, du kan</span></span><span class="arrow" aria-hidden="true">›</span></a>
    <p class="foot-note">${APP_NAME} ${VERSION}</p>`;
}
/* Et kort på Hjem, man kan folde ud. Hvad der er foldet ud, huskes på telefonen. */
function fold(key, title, meta, body) {
  const open = store.get('fold-' + key) === '1';
  return `<details class="fold" data-fold="${key}"${open ? ' open' : ''}><summary><h2>${title}</h2><span class="fold-m">${esc(meta)}</span><span class="chev" aria-hidden="true"></span></summary><div class="fold-b">${body}</div></details>`;
}
/* Påmindelse dagen før d. 1., når man skylder og bøden for sen betaling er slået til. */
function lateReminder() {
  const s = S.settings;
  if (!s.late_fee_enabled || s.season_paused || !S.today) return '';
  const d = dateOnly(S.today); d.setDate(d.getDate() + 1);
  if (d.getDate() !== 1) return '';
  const open = myOpen();
  if (!open) return '';
  const t = S.fine_types.find(x => String(x.id) === String(s.late_fee_type_id));
  return `<div class="tip warn remind"><h3>Husk at betale i dag</h3><p>I morgen d. 1. får alle, der skylder penge, bøden "${esc(t ? t.title : 'For sen betaling')}"${t ? ` (${kr(t.amount)})` : ''}. Du skylder ${kr(open)} lige nu. Betal i dag og tryk "Jeg har betalt", så slipper du.</p>
    <button class="btn primary sm" data-act="pay">Betal ${kr(open)}</button></div>`;
}
/* Overblik over hele bødekassen: bøder i alt = i kassen + venter på kassereren + mangler. */
function boxOverview() {
  const sum = (f) => S.people.reduce((t, p) => t + f(p), 0);
  const fined = sum(p => p.fined || 0);
  const inBox = sum(p => p.paid || 0);
  const waiting = sum(p => Math.min(p.reported || 0, Math.max(0, p.balance || 0)));
  const missing = sum(p => Math.max(0, (p.balance || 0) - (p.reported || 0)));
  const pending = S.fines.filter(f => f.status === 'pending');
  const pendingSum = pending.reduce((t, f) => t + f.amount, 0);
  const base = Math.max(fined, inBox + waiting + missing, 1);
  const pct = (v) => (100 * v / base).toFixed(2);
  return `<section class="sec"><div class="sec-h"><h2>Bødekassen</h2><a href="#saldo">Se alles saldo</a></div>
    <div class="kasse">
      <p class="lbl">I kassen</p>
      <p class="big">${kr(inBox)}</p>
      <p class="sub">${fined ? `af ${kr(fined)} i godkendte bøder` : 'Ingen godkendte bøder endnu'}</p>
      <div class="bar" role="img" aria-label="${esc(`${kr(inBox)} i kassen, ${kr(waiting)} venter på kassereren, ${kr(missing)} mangler`)}"><i class="b-paid" style="width:${pct(inBox)}%"></i><i class="b-wait" style="width:${pct(waiting)}%"></i></div>
      <ul class="legend">
        <li><i class="b-paid"></i><span>I kassen</span><b class="num">${kr(inBox)}</b></li>
        ${waiting ? `<li><i class="b-wait"></i><span>Venter på kassereren</span><b class="num">${kr(waiting)}</b></li>` : ''}
        <li><i class="b-miss"></i><span>Mangler at blive betalt</span><b class="num owe">${kr(missing)}</b></li>
      </ul>
      ${pending.length ? `<p class="small muted" style="margin-top:10px">Desuden venter ${plural(pending.length, 'forslag', 'forslag')} (${kr(pendingSum)}) på bøderådet.</p>` : ''}
    </div></section>`;
}
const PAY_STATUS = {
  reported: ['Venter på kassereren', 'amber'], confirmed: ['Modtaget', 'teal'], rejected: ['Ikke modtaget', 'red'],
  withdrawn: ['Trukket tilbage', ''], cancelled: ['Fortrudt', '']
};
const METHOD = { mobilepay: 'MobilePay', kontant: 'Kontant', andet: 'Andet' };
function payRow(x, own, pic) {
  const [label, cls] = PAY_STATUS[x.status] || ['', ''];
  const canWithdraw = own && x.status === 'reported';
  const note = x.handled_note || x.note;
  return `<div class="row" style="cursor:default">${pic ? avatar(x.user_id) : ''}<span class="grow"><span class="t">${own ? '' : esc(nm(x.user_id)) + ' · '}${kr(x.amount)}</span>
    <span class="s">${esc(METHOD[x.method] || '')} · ${esc(fmtWhen(x.created_at))}${note ? ' · ' + esc(note) : ''}</span>
    <span class="tag ${cls}">${label}</span></span>
    ${canWithdraw ? `<button class="btn ghost sm" data-act="withdraw-pay" data-id="${esc(x.id)}">Træk tilbage</button>` : ''}</div>`;
}

/* ---------- Stempler og konfetti ----------
   Når en bøde har fået et nyt stempel, slår det ned på kortet, første gang man ser det. For ens egne bøder
   husker telefonen det sidste stempel, man så, så det også virker, når det er sat, mens appen var lukket. */
const stampLast = new Map(), stampNew = new Set(), stampHit = new Map();
/* Selve stemplet. "hit" er, hvornår det slog ned: Bliver siden tegnet igen midt i bevægelsen, fortsætter den, hvor den var. */
function stampTag(key, text, hit, id) {
  const ms = hit ? Math.round(performance.now() - hit) : Infinity, isNew = stampNew.has(id), slam = !isNew && ms < 1000;
  return `<span class="stamp ${key}${isNew ? ' new' : slam ? ' slam' : ''}"${slam ? ` style="animation-delay:-${ms}ms"` : ''}${id ? ` data-stamp="${esc(id)}"` : ''}>${text}</span>`;
}
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const ownStamps = () => { try { return JSON.parse(store.get('stamps-' + me().id) || 'null'); } catch { return null; } };
function trackStamps() {
  const saved = ownStamps(), own = {};
  for (const f of S.fines) {
    const id = String(f.id), now = fineState(f).stamp, mine = f.recipient_id === me().id;
    const before = mine && saved ? saved[id] || 'ingen' : stampLast.get(id);
    if (before && before !== now) stampNew.add(id); else if (mine) stampNew.delete(id);
    stampLast.set(id, now);
    if (mine) own[id] = stampNew.has(id) ? before : now;
  }
  store.set('stamps-' + me().id, JSON.stringify(own));
}
function stampSeen(id, stamp) {
  stampNew.delete(id); stampLast.set(id, stamp);
  const own = ownStamps();
  if (own && own[id]) { own[id] = stamp; store.set('stamps-' + me().id, JSON.stringify(own)); }
}
const stampEye = 'IntersectionObserver' in window ? new IntersectionObserver((list) => {
  for (const { isIntersecting, target } of list) {
    if (!isIntersecting) continue;
    stampEye.unobserve(target); stampSeen(target.dataset.stamp, target.textContent);
    stampHit.set(target.dataset.stamp, performance.now()); target.classList.add('slam');
  }
}, { threshold: .9, rootMargin: '0px 0px -70px 0px' }) : null;   // ikke bag menuen i bunden
const playStamps = (root) => { if (stampEye) $$('.stamp.new', root).forEach(el => stampEye.observe(el)); };
/* Bøden i et åbent ark får sit nye stempel, før arket lukker. */
async function stampSheet(id, key, text) {
  const el = $('.sheet .slip .stamp', sheetEl);
  if (!el) return;
  stampSeen(String(id), text);
  el.className = `stamp ${key} slam`; el.textContent = text;
  if (calm()) return;
  el.scrollIntoView({ block: 'nearest' });
  await new Promise(r => setTimeout(r, 750));
}
/* Gældfri: man skyldte noget, har betalt siden, og skylder nu ikke mere. Er bøden bare slettet eller sat på pause, er der ingen fest. */
function trackDebt() {
  const p = mePerson(), key = 'debt-' + me().id, was = store.get(key);
  ui.party = false;
  if ((p.balance || 0) > 0) return store.set(key, String(p.paid || 0));
  if (!was || myFrozen()) return;
  if ((p.paid || 0) > Number(was)) ui.party = true; else store.set(key, '');
}
function celebrate() {
  if (!ui.party || !S || !sheetEl.hidden || document.visibilityState !== 'visible') return;
  ui.party = false; store.set('debt-' + me().id, '');
  toast('Du er gældfri! 🎉');
  if (!calm()) confetti();
}
function confetti() {
  const cv = document.createElement('canvas'), g = cv.getContext('2d'), d = Math.min(2, window.devicePixelRatio || 1);
  const W = window.innerWidth, H = window.innerHeight, R = Math.random, colors = ['#ffcc00', '#70cc3a', '#d93a26', '#1d8fd1', '#ffffff'];
  cv.className = 'confetti'; cv.setAttribute('aria-hidden', 'true'); cv.width = W * d; cv.height = H * d; g.scale(d, d);
  document.body.appendChild(cv);
  const bits = Array.from({ length: 140 }, (_, i) => {   // to kanoner, én i hver side
    const side = i % 2 ? 1 : -1;
    return { x: side > 0 ? -8 : W + 8, y: H * .7, vx: side * W * (.15 + R() * .95), vy: -H * (.55 + R() * .75), a: R() * 6, spin: (R() - .5) * 14, w: 6 + R() * 5, h: 9 + R() * 6, c: colors[i % 5] };
  });
  const LAST = 3200, t0 = performance.now();
  let prev = t0;
  requestAnimationFrame(function frame(t) {
    const dt = Math.min(.05, Math.max(0, t - prev) / 1000), age = t - t0; prev = t;
    g.clearRect(0, 0, W, H); g.globalAlpha = Math.min(1, Math.max(0, (LAST - age) / 600));
    for (const b of bits) {
      b.vy += H * 1.5 * dt; b.vx *= 1 - 1.1 * dt; b.vy = Math.min(b.vy, H * .42); b.x += b.vx * dt; b.y += b.vy * dt; b.a += b.spin * dt;
      g.save(); g.translate(b.x, b.y); g.rotate(b.a); g.scale(1, Math.cos(b.a * 1.7)); g.fillStyle = b.c; g.fillRect(-b.w / 2, -b.h / 2, b.w, b.h); g.restore();
    }
    if (age < LAST) requestAnimationFrame(frame); else cv.remove();
  });
}

/* ---------- Bødekort ---------- */
/* "Betal alle dine bøder" øverst under Bøder, når man skylder noget. */
function payAllBar() {
  const open = myOpen();
  if (!open) return '';
  const n = S.fines.filter(f => fineToPay(f) > 0).length;
  return `<div class="payall"><span class="grow"><b>Du skylder ${kr(open)}</b>${n ? `<span class="small">${n === 1 ? 'på 1 bøde' : `fordelt på ${n} bøder`}</span>` : ''}</span>
    <button class="btn primary sm" data-act="pay">Betal alle</button></div>`;
}
/* Hvad man selv mangler at betale på en godkendt bøde (højst det, man ikke allerede har meldt betalt). */
function fineToPay(f) {
  if (f.recipient_id !== me().id || f.status !== 'approved' || objPending(f)) return 0;
  const rest = f.amount - (f.paid_amount || 0);
  return Math.max(0, Math.min(rest, myOpen()));
}
/* Indsigelsen på en bøde: hvem, hvorfor og hvordan den blev afgjort. */
function objBlock(f) {
  const o = objOf(f);
  if (!o) return '';
  const who = esc(nm(o.user_id));
  if (o.status === 'pending' && f.status === 'approved') {
    const giver = me().can_elder && f.proposer_id === me().id && f.recipient_id !== me().id;
    return `<div class="obj"><p><b>Indsigelse</b> fra ${who} · ${esc(fmtWhen(o.created_at))}</p><p class="obj-r">${esc(o.reason)}</p>
      <p class="small">Venter på ældsterådet. Får ${o.user_id === me().id ? 'du' : who} ikke medhold, bliver bøden ${kr(Math.min(f.amount * 2, DOUBLE_MAX))}${giver ? ' Du gav bøden, så en anden fra ældsterådet skal afgøre den.' : ''}</p></div>`;
  }
  if (o.status === 'rejected') return `<div class="obj lost"><p><b>Indsigelse afvist</b> af ${esc(nm(o.decided_by))} ${esc(fmtWhen(o.decided_at))}</p><p class="obj-r">${who}: ${esc(o.reason)}</p>
    <p class="small">Svar: ${esc(o.decision_note)}<br>Bøden blev fordoblet fra ${kr(o.old_amount)} til ${kr(f.amount)}</p></div>`;
  if (o.status === 'accepted') return `<div class="obj won"><p><b>Indsigelse godkendt</b> af ${esc(nm(o.decided_by))} ${esc(fmtWhen(o.decided_at))}</p><p class="obj-r">${who}: ${esc(o.reason)}</p></div>`;
  if (o.status === 'withdrawn') return `<p class="slip-note">${who} gjorde indsigelse, men trak den tilbage.</p>`;
  return '';
}
/* Reaktioner og kommentarer nederst på bødekortet: én lille knap, der viser dem, der er,
   og åbner bøden, hvor man selv kan reagere og kommentere. */
function socialBar(f) {
  const id = String(f.id), rx = RX.get(id) || [], n = (CM.get(id) || []).length;
  const counts = EMOJI.map(e => [e, rx.filter(r => r.emoji === e).length]).filter(([, c]) => c);
  const mine = rx.some(r => r.user_id === me().id);
  const total = counts.reduce((t, [, c]) => t + c, 0);
  const label = counts.length || n
    ? `${counts.map(([e, c]) => `<span class="rx-n">${e}<b>${c}</b></span>`).join('')}${n ? `<span class="rx-n">💬<b>${n}</b></span>` : ''}`
    : '<span>😀 Reagér</span><span class="rx-sep" aria-hidden="true">·</span><span>💬 Kommentér</span>';
  const aria = counts.length || n ? `${total ? plural(total, 'reaktion', 'reaktioner') : ''}${total && n ? ' og ' : ''}${n ? plural(n, 'kommentar', 'kommentarer') : ''}. Åbn for at reagere eller kommentere` : 'Reagér eller kommentér';
  return `<button class="social1${mine ? ' on' : ''}" data-act="open-fine" data-id="${esc(f.id)}" data-focus="social" aria-label="${esc(aria)}">${label}</button>`;
}
/* Må jeg rette bøden? Giveren mens den venter; bøderådet også når den er godkendt (ikke egne, ikke under indsigelse). */
const canEdit = (f) => f.status === 'pending' ? (f.proposer_id === me().id || me().can_council)
  : f.status === 'approved' && me().can_council && f.recipient_id !== me().id && !objPending(f);
function fineCard(f, opts = {}) {
  const st = fineState(f), calc = calcLine(f), auto = !f.proposer_id;
  const actions = [], op = objPending(f);
  if (opts.actions === false) { /* ingen knapper */ } else {
  if (f.status === 'pending' && f.proposer_id === me().id) actions.push(`<button class="btn ghost sm" data-act="edit-fine" data-id="${esc(f.id)}">Ret</button>`, `<button class="btn ghost sm" data-act="withdraw-fine" data-id="${esc(f.id)}">Træk tilbage</button>`);
  else if (opts.inSheet && canEdit(f)) actions.push(`<button class="linkbtn" data-act="edit-fine" data-id="${esc(f.id)}">Ret bøden</button>`);
  if (canDecide(f)) {
    if (f.recipient_id !== me().id) actions.unshift(`<button class="btn danger sm" data-act="decide" data-id="${esc(f.id)}" data-ok="0">Afvis</button>`);
    actions.unshift(`<button class="btn ok sm" data-act="decide" data-id="${esc(f.id)}" data-ok="1">Godkend</button>`);
  }
  if (canJudge(f)) actions.unshift(`<button class="btn ok sm" data-act="judge" data-id="${esc(f.id)}" data-ok="1">Giv medhold</button>`, `<button class="btn danger sm" data-act="judge" data-id="${esc(f.id)}" data-ok="0">Afvis indsigelse</button>`);
  if (canAnnul(f) && !canJudge(f)) actions.push(`<button class="linkbtn" data-act="annul" data-id="${esc(f.id)}">Annullér bøden</button>`);
  if (canObject(f)) actions.push(`<button class="linkbtn" data-act="object" data-id="${esc(f.id)}">Gør indsigelse</button>`);
  if (op && op.user_id === me().id) actions.push(`<button class="linkbtn" data-act="withdraw-obj" data-id="${esc(f.id)}">Træk indsigelsen tilbage</button>`);
  }
  const payRest = opts.actions === false ? 0 : fineToPay(f);
  if (payRest) actions.unshift(`<button class="btn primary sm" data-act="pay-fine" data-id="${esc(f.id)}">Betal ${kr(payRest)}</button>`);
  let decided = '';
  if (f.status === 'approved' && f.decided_by) decided = `Godkendt af ${esc(nm(f.decided_by))}${f.decided_by === f.proposer_id && sameMinute(f.decided_at, f.created_at) ? ' med det samme' : ` ${esc(fmtWhen(f.decided_at))}`}`;
  if (f.status === 'approved' && auto) decided = `Givet automatisk af ${APP_NAME}`;
  if (f.status === 'rejected') decided = `Afvist af ${esc(nm(f.decided_by))} ${esc(fmtWhen(f.decided_at))}`;
  if (f.status === 'annulled') decided = `${isDeleted(f) ? 'Slettet' : 'Annulleret'} af ${esc(nm(f.decided_by))} ${esc(fmtWhen(f.decided_at))}`;
  if (f.status === 'withdrawn') decided = `Trukket tilbage af ${esc(nm(f.proposer_id))} ${esc(fmtWhen(f.decided_at))}`;
  const pct = f.status === 'approved' ? Math.min(100, Math.round(100 * (f.paid_amount || 0) / f.amount)) : 0;
  // Ens på alle kort (Tims ønske): "X fik" og "Fra Y", også når man har givet sig selv bøden.
  const from = auto ? 'Automatisk' : `Fra ${esc(nm(f.proposer_id))}`;
  const given = `${from ? from + ' · ' : ''}${from ? 'givet' : 'Givet'} ${esc(fmtWhen(f.created_at))}`;
  const happened = f.happened_on && f.created_at && f.happened_on !== localISO(new Date(f.created_at)) ? ` · skete ${esc(fmtDate(f.happened_on))}` : '';
  const search = lc([nm(f.recipient_id), auto ? 'automatisk' : nm(f.proposer_id), f.title, f.reason].join(' '));
  const tap = !opts.inSheet && opts.actions !== false;
  // Hvem der godkendte/afviste/slettede, og noten, vises kun inde i bøden (Tims ønske), ikke på kortene i listerne.
  const full = !tap;
  // Fast layout (Tims ønske): beløb og stempel altid øverst til højre, knapper i én række, links og reaktioner nederst.
  const btns = actions.filter(a => !a.includes('class="linkbtn"')), links = actions.filter(a => a.includes('class="linkbtn"'));
  const note = full ? [decided, esc(st.text)].filter(Boolean).join(' · ') : esc(st.text);
  const foot = (tap ? socialBar(f) : '') + (links.length ? `<span class="slip-links">${links.join('')}</span>` : '');
  return `<article class="slip st-${st.key}${tap ? ' tap' : ''}" data-s="${esc(search)}"${tap ? ` data-act="open-fine" data-id="${esc(f.id)}"` : ''}>
    <span class="stub" aria-hidden="true">${avatar(f.recipient_id)}</span>
    <div class="slip-head"><div class="slip-main"><div class="slip-who">${esc(nm(f.recipient_id))} <span class="muted">fik</span></div>
      <h3 class="slip-title">${esc(f.title)}</h3>${calc ? `<p class="slip-calc">${esc(calc)}</p>` : ''}</div>
      <div class="slip-side"><div class="slip-amt">${kr(f.amount)}</div>${stampTag(st.key, st.stamp, stampHit.get(String(f.id)), String(f.id))}</div></div>
    ${f.reason ? `<p class="slip-reason">${esc(f.reason)}</p>` : ''}
    <p class="slip-meta">${given}${happened}</p>
    ${note || (full && f.decision_note) ? `<p class="slip-note">${note}${full && f.decision_note ? `${note ? '<br>' : ''}Note: ${esc(f.decision_note)}` : ''}</p>` : ''}
    ${st.key === 'partial' ? `<div class="progress" aria-hidden="true"><i style="width:${pct}%"></i></div>` : ''}
    ${objBlock(f)}
    ${btns.length ? `<div class="btn-row">${btns.join('')}</div>` : ''}
    ${foot ? `<div class="slip-foot">${foot}</div>` : ''}</article>`;
}

/* ---------- Giv bøde ---------- */
/* Fortryd: i 10 sekunder efter man har givet en bøde (serveren tillader op til 30). */
const UNDO_SECS = 10;
const undoLeft = () => { const d = ui.giveDone; return d && d.ids && d.ids.length ? Math.max(0, Math.ceil((d.at + UNDO_SECS * 1000 - Date.now()) / 1000)) : 0; };
let undoTimer = 0;
function undoTick() {
  clearInterval(undoTimer);
  undoTimer = setInterval(() => {
    const b = $('[data-act=give-undo]'), n = undoLeft();
    if (!b || !n) { clearInterval(undoTimer); if (b) b.remove(); return; }
    b.textContent = `Fortryd (${n})`;
  }, 250);
}
async function undoGive() {
  const d = ui.giveDone;
  if (!d || !undoLeft()) return;
  await api('undo_fines', { p_ids: d.ids });
  ui.giveDone = null; ui.give = { ...d.draft };
  toast(d.n > 1 ? 'Bøderne er fortrudt' : 'Bøden er fortrudt');
  await load();
}
/* De bøder, man selv har givet senest (højst 5). De står øverst i bødelisten på Giv bøde med et lille ur. */
function recentTypes(types) {
  const seen = new Set(), list = [];
  for (const f of S.fines.slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    if (f.proposer_id !== me().id || seen.has(f.fine_type_id)) continue;
    seen.add(f.fine_type_id);
    const t = types.find(x => x.id === f.fine_type_id);
    if (t) list.push(t);
    if (list.length === 5) break;
  }
  return list;
}
const CLOCK = '<svg class="ico-clock" viewBox="0 0 24 24" role="img" aria-label="Senest brugt"><circle cx="12" cy="12" r="8.6"/><path d="M12 7.2V12l3.2 2"/></svg>';
/* Én samlet bødeliste: først de senest brugte, så resten i den faste rækkefølge. Ingen bøde står to gange. */
function typeList(types) {
  const recent = recentTypes(types), rest = types.filter(t => !recent.includes(t));
  const row = (t, clock) => `<button type="button" class="row" data-act="give-type" data-id="${esc(t.id)}" data-s="${esc(lc(t.title + ' ' + t.description))}">
         ${clock}<span class="grow"><span class="t">${esc(t.title)}${t.is_example ? ' <span class="tag amber">Eksempel</span>' : ''}</span>${t.description ? `<span class="s">${esc(t.description)}</span>` : ''}</span><span class="r num">${kr(t.amount)}</span></button>`;
  return `${recent.length ? '<p class="small muted recent-hint">Uret viser de senest brugte</p>' : ''}
       <div class="rows scroll-box compact" id="give-types">${recent.map(t => row(t, CLOCK)).join('')}${rest.map(t => row(t, '')).join('')}</div>`;
}
function newDraft() {
  return { to: null, more: [], type: null, qty: 1, custom: false, amount: '', reason: '', date: '', approve: true };   // date '' = i dag
}
const listNames = (a) => a.length < 2 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' og ' + a[a.length - 1];
function draftAmount() {
  const g = ui.give, t = S.fine_types.find(x => x.id === g.type);
  if (!t) return 0;
  if (g.custom) return amountOf(g.amount) || 0;
  return t.amount * (parseInt(g.qty, 10) || 0);
}
function viewGive() {
  if (ui.giveDone) {
    const d = ui.giveDone;
    if (!d.hit) d.hit = performance.now();   // stemplet slår kun ned første gang
    return `<div class="done ticket-cut"><p class="done-stamp">${stampTag(d.approved ? 'approved' : 'pending', d.approved ? 'Godkendt' : 'Afventer', d.hit)}</p><h2>${d.approved ? (d.n > 1 ? 'Bøderne er givet' : 'Bøden er givet') : (d.n > 1 ? 'Forslagene er sendt' : 'Forslaget er sendt')}</h2>
      <p>${esc(d.name)} · ${esc(d.title)} · ${kr(d.amount)}${d.n > 1 ? ' hver' : ''}</p>
      <p class="small" style="margin-top:6px">${d.approved ? 'Den er godkendt med det samme.' : 'Bøderådet skal godkende den, før den tæller.'}</p>
      ${undoLeft() > 0 ? `<button class="btn danger block undo-btn" data-act="give-undo">Fortryd (${undoLeft()})</button>` : ''}
      <div class="btn-row"><button class="btn dark" data-act="give-again">Giv en bøde mere</button><a class="btn ghost" href="#boeder">Se bøderne</a></div></div>`;
  }
  const g = ui.give;
  const allowSelf = S.settings.allow_self_fine;
  const people = activePeople().filter(p => allowSelf || p.id !== me().id);
  const types = S.fine_types.filter(t => t.active);
  const person = g.to && P.get(g.to), type = g.type && types.find(t => t.id === g.type);
  const total = draftAmount();
  const showApprove = me().can_council && person;
  const more = (g.more || []).filter(id => P.get(id) && id !== g.to);
  const left = people.filter(p => p.id !== g.to && !more.includes(p.id));
  const pick = (p, btn) => `<div class="picked">${avatar(p.id, p.name)}<span class="grow">${esc(p.name)}${p.id === me().id ? ' (dig selv)' : ''}</span>${btn}</div>`;
  const step1 = person
    ? `${pick(person, '<button type="button" class="linkbtn" data-act="give-clear" data-k="to">Skift</button>')}
       ${more.map(id => pick(P.get(id), `<button type="button" class="linkbtn" data-act="give-more-del" data-id="${esc(id)}">Fjern</button>`)).join('')}
       ${left.length && more.length < 19 ? `<label class="sel add-more"><span class="vh">Tilføj en person mere</span><select class="inp" data-give-add aria-label="Tilføj en person mere"><option value="">+ Tilføj en person mere</option>${left.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.id === me().id ? ' (dig selv)' : ''}</option>`).join('')}</select></label>` : ''}
       ${more.length ? `<p class="small muted">Alle ${more.length + 1} får den samme bøde med samme beløb og begrundelse.</p>` : ''}`
    : `<input class="inp search" type="search" placeholder="Søg efter navn" data-filter="#give-people" aria-label="Søg efter kollega">
       <div class="rows scroll-box" id="give-people">${people.map(p => `<button type="button" class="row" data-act="give-to" data-id="${esc(p.id)}" data-s="${esc(lc(p.name + ' ' + areaName(p.area_id)))}">
         ${avatar(p.id, p.name)}<span class="grow"><span class="t">${esc(p.name)}${p.id === me().id ? ' (dig selv)' : ''}</span>${p.area_id ? `<span class="s">${esc(areaName(p.area_id))}</span>` : ''}</span></button>`).join('')}</div>`;
  const step2 = type
    ? `<div class="picked"><span class="grow">${esc(type.title)}</span><span class="num">${kr(type.amount)}</span><button type="button" class="linkbtn" data-act="give-clear" data-k="type">Skift</button></div>`
    : `<input class="inp search" type="search" placeholder="Søg i bødelisten" data-filter="#give-types" aria-label="Søg i bødelisten">
       ${typeList(types)}`;
  return `<h1 class="page-title">Giv en bøde</h1><p class="lead">Vælg fra bødelisten og skriv, hvad der skete. Alle kan se, hvem der gav bøden.</p>
    <form data-form="give" novalidate>
    <div class="step"><div class="step-h"><b>1</b><h2>Hvem?</h2></div>${step1}</div>
    <div class="step"><div class="step-h"><b>2</b><h2>Hvilken bøde?</h2></div>${step2}</div>
    ${type ? `<div class="step"><div class="step-h"><b>3</b><h2>Antal</h2></div>
      ${g.custom ? `<label class="field"><span>Beløb i kr.</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${esc(g.amount)}" data-draft="amount"><small>Standard er ${kr(type.amount)}. <button type="button" class="linkbtn" data-act="give-custom" data-on="0">Brug antal i stedet</button></small></label>`
      : `<div class="qty"><button type="button" class="btn ghost" data-act="qty" data-d="-1" aria-label="Færre">−</button>
          <input class="inp" name="qty" inputmode="numeric" pattern="[0-9]*" value="${esc(g.qty)}" data-draft="qty" aria-label="Antal">
          <button type="button" class="btn ghost" data-act="qty" data-d="1" aria-label="Flere">+</button>
          <span class="muted">× ${kr(type.amount)}</span></div>
        <p class="small muted" style="margin-top:8px">Fx dobbelt bøde (2), antal minutter eller antal ting. <button type="button" class="linkbtn" data-act="give-custom" data-on="1">Skriv et andet beløb</button></p>`}
    </div>
    <div class="step"><div class="step-h"><b>4</b><h2>Hvad skete der? <span class="muted small">(valgfrit)</span></h2></div>
      <label class="field"><textarea class="inp" name="reason" maxlength="500" placeholder="Skriv evt. kort, hvad der skete" data-draft="reason" aria-label="Begrundelse (valgfri)">${esc(g.reason)}</textarea></label>
      <label class="field"><span>Hvornår?</span><input class="inp" type="date" name="date" value="${esc(g.date || S.today)}" max="${esc(S.today)}" data-draft="date"></label>
    </div>
    <div class="total"><span>${more.length ? `I alt pr. person <span class="small muted">(× ${more.length + 1})</span>` : 'I alt'}</span><b id="give-total">${kr(total)}</b></div>
    ${showApprove ? `<label class="check"><input type="checkbox" name="approve" ${g.approve ? 'checked' : ''} data-draft="approve"><span><b>Godkend med det samme</b><br><span class="small muted">${person && person.id === me().id ? 'Du sidder i bøderådet og må godkende din egen bøde.' : `Du sidder i bøderådet. Slå fra, hvis en anden skal se på ${more.length ? 'dem' : 'den'} først.`}</span></span></label>` : ''}
    <p class="err" id="give-err" hidden></p>
    <button class="btn primary block" type="submit">${showApprove && g.approve ? (more.length ? `Giv bøden til ${more.length + 1} personer` : 'Giv bøden') : 'Send forslag til bøderådet'}</button>` : ''}
    </form>`;
}
async function submitGive() {
  const g = ui.give, err = $('#give-err');
  const show = (m) => { if (err) { err.textContent = m; err.hidden = !m; } };
  const type = S.fine_types.find(t => t.id === g.type), person = P.get(g.to);
  const qty = g.custom ? 1 : parseInt(g.qty, 10);
  const amount = draftAmount();
  if (!person) return show('Vælg hvem der skal have bøden.');
  if (!type) return show('Vælg en bøde fra listen.');
  if (!g.custom && (!qty || qty < 1 || qty > 999)) return show('Antal skal være mellem 1 og 999.');
  if (g.custom && Number.isNaN(amountOf(g.amount))) return show(amountHint(g.amount, 'Skriv et beløb.'));
  if (!amount || amount < 1 || amount > 10000) return show('Beløbet skal være mellem 1 og 10.000 kr.');
  const approve = !!(me().can_council && g.approve);
  const to = [person.id, ...(g.more || []).filter(id => P.get(id) && id !== person.id)];
  const base = { p_type: type.id, p_quantity: qty, p_amount: amount, p_reason: String(g.reason).trim(), p_date: g.date || null, p_approve_now: approve };
  const res = to.length === 1 ? [await api('propose_fine', { p_recipient: person.id, ...base })] : await api('propose_fines', { p_recipients: to, ...base });
  ui.giveDone = { name: listNames(to.map(id => P.get(id).name)), title: type.title, amount, approved: approve, n: to.length,
    ids: (Array.isArray(res) ? res : [res]).flat().map(Number).filter(Boolean), at: Date.now(), draft: { ...g } };
  ui.give = newDraft();
  await load();
  window.scrollTo(0, 0);
  undoTick();
}

/* ---------- Bøder ---------- */
const FILTERS = [['alle', 'Alle'], ['afventer', 'Afventer'], ['ubetalt', 'Ikke betalt'], ['betalt', 'Betalt'], ['mig', 'Til mig'], ['fra-mig', 'Fra mig'], ['indsigelse', 'Indsigelser'], ['afvist', 'Afvist']];
function filterFines(key) {
  const id = me().id;
  return S.fines.filter(f => {
    const st = fineState(f).key;
    switch (key) {
      case 'afventer': return st === 'pending';
      case 'ubetalt': return st === 'approved' || st === 'partial' || st === 'objection';
      case 'indsigelse': return !!objOf(f) && objOf(f).status !== 'withdrawn';
      case 'betalt': return st === 'paid';
      case 'mig': return f.recipient_id === id;
      case 'fra-mig': return f.proposer_id === id;
      case 'afvist': return ['rejected', 'withdrawn', 'annulled', 'deleted'].includes(st);
      default: return true;
    }
  });
}
/* Søgning og filtre på Bøder: tekst, person (fik bøden), bødetype og periode. */
const fineQuery = () => ({ q: lc(ui.fq || '').trim(), who: ui.fwho || '', type: ui.ftype || '', period: ui.fperiod || 'alt' });
function applyFineQuery(list) {
  const { q, who, type, period } = fineQuery();
  const [a, b] = periodRange(period);
  return list.filter(f => (!who || f.recipient_id === who)
    && (!type || f.title === type)
    && (!a || new Date(f.created_at) >= a) && (!b || new Date(f.created_at) < b)
    && (!q || lc([f.title, f.reason, f.decision_note, nm(f.recipient_id), f.proposer_id ? nm(f.proposer_id) : ''].join(' ')).includes(q)));
}
/* De filtre, der er valgt (uden søgeteksten), som korte ord til linjen over resultatet. */
function fineFilterLabels() {
  const fq = fineQuery(), out = [];
  if (ui.filter !== 'alle') out.push((FILTERS.find(([k]) => k === ui.filter) || [, ''])[1]);
  if (fq.who) out.push(nm(fq.who));
  if (fq.type) out.push(fq.type);
  if (fq.period !== 'alt') out.push((PERIODS.find(([k]) => k === fq.period) || [, ''])[1]);
  return out.filter(Boolean);
}
function fineResults(list) {
  const fq = fineQuery(), labels = fineFilterLabels(), active = fq.q || labels.length;
  const sum = list.filter(f => f.status === 'approved').reduce((t, f) => t + f.amount, 0);
  return `${active ? `<p class="result-line"><span>${labels.length ? `<span class="rl-f">${esc(labels.join(' · '))}</span>` : ''}${list.length ? `${nBoeder(list.length)}${sum ? ` · ${kr(sum)} godkendt` : ''}` : 'Ingen bøder passer'}</span><button class="linkbtn" data-act="fines-reset">Nulstil</button></p>` : ''}
    ${list.length ? `<div class="list" id="fine-list">${list.slice(0, ui.limit).map(f => fineCard(f)).join('')}</div>
      ${list.length > ui.limit ? `<div class="btn-row"><button class="btn ghost block" data-act="more">Vis flere (${list.length - ui.limit} til)</button></div>` : ''}`
      : active ? '' : '<p class="empty">Ingen bøder her.</p>'}`;
}
function fineFilters() {
  const fq = fineQuery();
  const people = S.people.filter(p => p.active || S.fines.some(f => f.recipient_id === p.id));
  const types = [...new Set(S.fines.map(f => f.title))].sort(coll.compare);
  const sel = (key, label, opts, val) => `<label class="sel"><span class="vh">${label}</span><select class="inp${val ? ' on' : ''}" data-ff="${key}" aria-label="${label}">${opts.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(val) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  return `<div class="filters">
    ${sel('fwho', 'Person', [['', 'Alle personer'], ...people.map(p => [p.id, p.name])], fq.who)}
    ${sel('ftype', 'Bødetype', [['', 'Alle bødetyper'], ...types.map(t => [t, t])], fq.type)}
    ${sel('fperiod', 'Periode', PERIODS.slice().reverse().map(([k, l]) => [k, k === 'alt' ? 'Hele perioden' : l]), fq.period === 'alt' ? '' : fq.period)}</div>`;
}
const FILTER_ICON = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="16" cy="7" r="2.4" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="10" cy="17" r="2.4" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>';
function viewFines() {
  const list = applyFineQuery(filterFines(ui.filter));
  const counts = { afventer: filterFines('afventer').length, indsigelse: S.fines.filter(objPending).length };
  const nf = fineFilterLabels().length;
  return `<h1 class="page-title">Bøder</h1>${payAllBar()}
    <div class="fbar"><input class="inp search" type="search" placeholder="Søg navn, bøde eller tekst" data-fsearch value="${esc(ui.fq || '')}" aria-label="Søg i bøderne">
      <button class="fbtn${ui.fOpen ? ' open' : ''}${nf ? ' on' : ''}" data-act="filters-toggle" aria-expanded="${!!ui.fOpen}" aria-controls="fpanel">${FILTER_ICON}<span>Filtre</span>${nf ? `<span class="n">${nf}</span>` : ''}</button></div>
    <div class="fpanel" id="fpanel"${ui.fOpen ? '' : ' hidden'}>
      <p class="fp-h">Vis</p>
      <div class="chips wrap" role="tablist">${FILTERS.filter(([k]) => k !== 'indsigelse' || (S.objections || []).length || ui.filter === k).map(([k, l]) => `<button class="chip${ui.filter === k ? ' on' : ''}" data-act="filter" data-f="${k}">${l}${counts[k] ? ` <span class="n">${counts[k]}</span>` : ''}</button>`).join('')}</div>
      ${fineFilters()}
      <div class="btn-row"><button class="btn primary sm" data-act="filters-toggle">Vis ${nBoeder(list.length)}</button>${nf ? '<button class="linkbtn" data-act="fines-reset">Nulstil filtre</button>' : ''}</div>
    </div>
    <div id="fine-results">${fineResults(list)}</div>`;
}

/* ---------- Saldo ---------- */
function viewSaldo() {
  const people = S.people.filter(p => p.active || p.balance);
  const shown = people.filter(p => ui.saldoArea === 'alle' || String(p.area_id) === ui.saldoArea)
    .sort((a, b) => (b.balance - a.balance) || coll.compare(a.name, b.name));
  const sum = (k) => shown.reduce((s, p) => s + Math.max(0, p[k] || 0), 0);
  const areas = (S.areas || []).filter(a => a.active);
  return `<h1 class="page-title">Brugere</h1><p class="lead">Hvad hver enkelt skylder, hvor meget de har betalt i alt, og hvilken rolle de har. Tryk på en person for at se deres bøder og betalinger.</p>
    <div class="stats"><div class="stat"><span>Skylder i alt</span><b>${kr(sum('balance'))}</b></div><div class="stat"><span>Betalt i alt</span><b>${kr(sum('paid'))}</b></div><div class="stat"><span>Bøder i alt</span><b>${kr(sum('fined'))}</b></div></div>
    ${areas.length ? `<div class="chips"><button class="chip${ui.saldoArea === 'alle' ? ' on' : ''}" data-act="saldo-area" data-a="alle">Alle</button>${areas.map(a => `<button class="chip${ui.saldoArea === String(a.id) ? ' on' : ''}" data-act="saldo-area" data-a="${esc(a.id)}">${areaDot(a.id)}${esc(a.name)}</button>`).join('')}</div>` : ''}
    <input class="inp search" type="search" placeholder="Søg efter navn" data-filter="#saldo-list" aria-label="Søg efter navn">
    ${shown.length ? `<div class="rows" id="saldo-list">${shown.map(p => `<button class="row" data-act="person" data-id="${esc(p.id)}" data-s="${esc(lc(p.name))}">
      ${avatar(p.id, p.name)}<span class="grow"><span class="t">${esc(p.name)}${p.active ? '' : ' <span class="tag">Stoppet</span>'}</span>
      <span class="s">Betalt ${kr(p.paid)} af ${kr(p.fined)}${p.reported ? ` · ${kr(p.reported)} venter` : ''}${p.area_id && ui.saldoArea === 'alle' ? ' · ' + esc(areaName(p.area_id)) : ''}</span><span class="roles">${roleTags(p) || '<span class="tag">Bruger</span>'}</span></span>
      <span class="r"><span class="num ${p.balance > 0 ? 'owe' : p.balance < 0 ? 'plus' : ''}">${kr(Math.abs(p.balance))}</span><span class="s">${p.balance > 0 ? 'skylder' : p.balance < 0 ? 'til gode' : 'skylder intet'}</span></span></button>`).join('')}</div>`
      : '<p class="empty">Ingen personer her.</p>'}`;
}

/* ---------- Rangliste og statistik ----------
   Kun godkendte bøder tæller (også betalte). Tidspunktet er, hvornår bøden blev givet. */
const PERIODS = [['maaned', 'Denne måned'], ['sidste', 'Sidste måned'], ['aar', 'I år'], ['alt', 'Altid']];
const MONTHS = ['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'december'];
function periodRange(k) {
  const n = new Date(), y = n.getFullYear(), m = n.getMonth();
  if (k === 'maaned') return [new Date(y, m, 1), null];
  if (k === 'sidste') return [new Date(y, m - 1, 1), new Date(y, m, 1)];
  if (k === 'aar') return [new Date(y, 0, 1), null];
  return [null, null];
}
function periodLabel(k) {
  const n = new Date();
  if (k === 'maaned') return MONTHS[n.getMonth()];
  if (k === 'sidste') return MONTHS[(n.getMonth() + 11) % 12];
  if (k === 'aar') return String(n.getFullYear());
  return 'altid';
}
function statFines(k = ui.statPeriod) {
  const [a, b] = periodRange(k);
  return S.fines.filter(f => f.status === 'approved' && (!a || new Date(f.created_at) >= a) && (!b || new Date(f.created_at) < b));
}
/* Lægger bøder sammen pr. nøgle: antal og kroner, størst først. */
function tally(fines, key) {
  const m = new Map();
  for (const f of fines) { const k = key(f); if (k == null) continue; const t = m.get(k) || { k, n: 0, sum: 0 }; t.n++; t.sum += f.amount; m.set(k, t); }
  return [...m.values()].sort((a, b) => (b.sum - a.sum) || (b.n - a.n));
}
const meter = (v, max) => `<span class="meter"><i style="width:${max && v ? Math.max(3, 100 * v / max).toFixed(1) : 0}%"></i></span>`;
const rankNo = (i) => `<span class="rk${i < 3 ? ' rk' + (i + 1) : ''}">${i + 1}</span>`;
const nBoeder = (n) => `${n} ${n === 1 ? 'bøde' : 'bøder'}`;
/* Ranglister vises to gange: efter antal bøder og efter kroner (Tims ønske: antal først). */
const RANK_TOP = 5; // Tim: kun top 5 (plus en selv, hvis man er længere nede)
const byN = (rows) => rows.slice().sort((a, b) => (b.n - a.n) || (b.sum - a.sum));
/* Bødekongen er den samme på Hjem, på Ranglisten, i trofæerne og i månedens besked (025):
   flest bøder. Har to lige mange, er det den med flest kroner. */
const kingsOf = (fines) => byN(tally(fines, f => f.recipient_id).sort((a, b) => coll.compare(nm(a.k), nm(b.k))));
const rankRight = (r, c) => c ? `<span class="num">${r.n}</span><span class="s">${r.n === 1 ? 'bøde' : 'bøder'}</span>` : `<span class="num">${kr(r.sum)}</span>`;
function periodChips() {
  return `<div class="chips">${PERIODS.map(([k, l]) => `<button class="chip${ui.statPeriod === k ? ' on' : ''}" data-act="stat-period" data-p="${k}">${l}</button>`).join('')}</div>`;
}
function viewPeople() {
  const subs = [['', 'Saldo'], ['rangliste', 'Rangliste'], ['statistik', 'Statistik']];
  if (!subs.some(([k]) => k === ui.sub)) ui.sub = '';
  const body = { '': viewSaldo, rangliste: viewRank, statistik: viewStats }[ui.sub]();
  return `<nav class="subnav" aria-label="Brugere">${subs.map(([k, l]) => `<a class="chip${ui.sub === k ? ' on' : ''}" href="#saldo${k ? '-' + k : ''}">${l}</a>`).join('')}</nav>${body}`;
}
function rankList(rows, mine, label, c, from = 0) {
  if (!rows.length) return '<p class="empty">Ingen bøder i perioden endnu.</p>';
  if (c) rows = byN(rows);
  const val = (r) => c ? r.n : r.sum, max = val(rows[0]), top = rows.slice(from, RANK_TOP);
  const meIdx = rows.findIndex(r => r.k === mine);
  const row = (r, i) => `<button class="row rank${r.k === mine ? ' me' : ''}" data-act="person" data-id="${esc(r.k)}">${rankNo(i)}${avatar(r.k)}
    <span class="grow"><span class="t">${esc(nm(r.k))}${i === 0 && label ? ` <span class="tag sun">${esc(label)}</span>` : ''}</span><span class="s">${c ? kr(r.sum) : nBoeder(r.n)}</span>${meter(val(r), max)}</span>
    <span class="r">${rankRight(r, c)}</span></button>`;
  return `<div class="rows${from ? ' rest' : ''}">${top.map((r, i) => row(r, i + from)).join('')}${meIdx >= RANK_TOP ? `<div class="row gap">…</div>${row(rows[meIdx], meIdx)}` : ''}</div>`;
}
/* Podiet: de tre med flest bøder. Nr. 4 og 5 (og en selv) står i listen under. */
const shortName = (n) => { const w = String(n).split(/\s+/).filter(Boolean); return w.length > 1 ? `${w[0]} ${w[w.length - 1][0]}.` : n; };
function podium(rows, mine, label) {
  if (rows.length < 3) return rankList(rows, mine, label, true);
  const col = (r, i) => `<button class="pod p${i + 1}" data-act="person" data-id="${esc(r.k)}" aria-label="${esc(`Nr. ${i + 1}: ${nm(r.k)}, ${nBoeder(r.n)}, ${kr(r.sum)}`)}">
      <span class="pod-av">${avatar(r.k, nm(r.k), 'av big')}${i === 0 ? `<span class="crown" aria-hidden="true">${CROWN}</span>` : ''}</span>
      <span class="pod-n">${esc(shortName(nm(r.k)))}${r.k === mine ? ' <em>(dig)</em>' : ''}</span>
      <span class="pod-b"><b>${i + 1}</b><span>${nBoeder(r.n)}</span><small>${kr(r.sum)}</small>${i === 0 ? `<small class="pod-l">${esc(label)}</small>` : ''}</span></button>`;
  return `<div class="podium">${rows.slice(0, 3).map(col).join('')}</div>${rows.length > 3 ? rankList(rows, mine, '', true, 3) : ''}`;
}
function viewRank() {
  const fines = statFines();
  const kings = tally(fines, f => f.recipient_id);
  const givers = tally(fines.filter(f => f.proposer_id && f.proposer_id !== f.recipient_id), f => f.proposer_id);
  const label = ui.statPeriod === 'maaned' || ui.statPeriod === 'sidste' ? 'Månedens bødekonge' : 'Bødekonge';
  return `<h1 class="page-title">Rangliste</h1><p class="lead">Hvem har fået flest bøder, og hvem deler flest ud? Kun godkendte bøder tæller.</p>
    ${periodChips()}
    <section class="sec rank-n" id="kings-n"><div class="sec-h"><h2>Flest bøder, ${esc(periodLabel(ui.statPeriod))}</h2></div>${podium(kingsOf(fines), me().id, label)}</section>
    <section class="sec" id="kings-kr"><div class="sec-h"><h2>Flest kroner i bøder, ${esc(periodLabel(ui.statPeriod))}</h2></div>${rankList(kings, me().id, '', false)}</section>
    <section class="sec rank-n" id="givers-n"><div class="sec-h"><h2>Flest bøder givet ud</h2></div><p class="small muted">Bøder givet til andre, som rådet har godkendt. Automatiske bøder tæller ikke.</p>${rankList(givers, me().id, 'Mest streng', true)}</section>
    <section class="sec" id="givers-kr"><div class="sec-h"><h2>Flest kroner givet ud</h2></div>${rankList(givers, me().id, '', false)}</section>
    ${streakRank()}`;
}
function streakRank() {
  const rows = activePeople().map(p => ({ p, d: streakDays(p.id) })).filter(x => x.d > 0).sort((a, b) => b.d - a.d).slice(0, 5);
  if (!rows.length) return '';
  return `<section class="sec"><div class="sec-h"><h2>Længst bødefri lige nu</h2></div><p class="small muted">Dage siden sidste godkendte bøde fra en kollega. Automatiske bøder tæller ikke.</p>
    <div class="rows">${rows.map((x, i) => `<button class="row rank" data-act="person" data-id="${esc(x.p.id)}">${rankNo(i)}${avatar(x.p.id)}<span class="grow"><span class="t">${esc(x.p.name)}</span></span><span class="r"><span class="num">🔥 ${x.d}</span><span class="s">${x.d === 1 ? 'dag' : 'dage'}</span></span></button>`).join('')}</div></section>`;
}
function viewStats() {
  const fines = statFines();
  const total = fines.reduce((t, f) => t + f.amount, 0);
  const biggest = fines.slice().sort((a, b) => b.amount - a.amount)[0];
  const types = tally(fines, f => f.title);
  const areas = (S.areas || []).filter(a => a.active).map(a => {
    const members = S.people.filter(p => p.active && String(p.area_id) === String(a.id)).length;
    const own = fines.filter(f => String((P.get(f.recipient_id) || {}).area_id) === String(a.id));
    const sum = own.reduce((t, f) => t + f.amount, 0);
    return { a, members, n: own.length, sum, per: members ? Math.round(sum / members) : 0 };
  }).sort((x, y) => (y.sum - x.sum) || (y.per - x.per));
  const areaMax = Math.max(0, ...areas.map(x => x.sum));
  const typeRows = (list, cnt) => {
    if (!list.length) return '<p class="empty">Ingen bøder i perioden endnu.</p>';
    const max = cnt ? list[0].n : list[0].sum;
    return `<div class="rows">${list.slice(0, RANK_TOP).map((t, i) => `<div class="row rank">${rankNo(i)}<span class="grow"><span class="t">${esc(t.k)}</span><span class="s">${cnt ? kr(t.sum) : `${t.n} ${t.n === 1 ? 'gang' : 'gange'}`}</span>${meter(cnt ? t.n : t.sum, max)}</span><span class="r">${cnt ? `<span class="num">${t.n}</span><span class="s">${t.n === 1 ? 'gang' : 'gange'}</span>` : `<span class="num">${kr(t.sum)}</span>`}</span></div>`).join('')}</div>`;
  };
  // måned for måned i år
  const y = new Date().getFullYear(), nowM = new Date().getMonth();
  const months = Array.from({ length: nowM + 1 }, (_, m) => {
    const list = S.fines.filter(f => { if (f.status !== 'approved') return false; const d = new Date(f.created_at); return d.getFullYear() === y && d.getMonth() === m; });
    return { m, n: list.length, sum: list.reduce((t, f) => t + f.amount, 0) };
  }).filter((x, i, arr) => x.n || arr.slice(0, i).some(z => z.n));
  const monthMax = Math.max(0, ...months.map(x => x.sum));
  return `<h1 class="page-title">Statistik</h1><p class="lead">Tal for godkendte bøder, ${esc(periodLabel(ui.statPeriod))}.</p>
    ${periodChips()}
    <div class="stats"><div class="stat"><span>Bøder</span><b>${fines.length}</b></div><div class="stat"><span>Beløb i alt</span><b>${kr(total)}</b></div><div class="stat"><span>Pr. bøde</span><b>${kr(fines.length ? Math.round(total / fines.length) : 0)}</b></div></div>
    ${biggest ? `<button class="tip big-fine" data-act="open-fine" data-id="${esc(biggest.id)}"><span class="small muted">Største bøde</span><b>${esc(biggest.title)}</b><span>${kr(biggest.amount)} til ${esc(nm(biggest.recipient_id))}</span></button>` : ''}
    <section class="sec rank-n" id="types-n"><div class="sec-h"><h2>Mest givne bøder</h2></div>${typeRows(byN(types), true)}</section>
    <section class="sec" id="types-kr"><div class="sec-h"><h2>Bøder der har kostet mest</h2></div>${typeRows(types, false)}</section>
    ${areas.length ? `<section class="sec"><div class="sec-h"><h2>Områder</h2></div><p class="small muted">Bøder til folk i hvert område. "Pr. person" gør det fair, når områderne har forskelligt antal folk.</p>
      <div class="rows">${areas.map((x, i) => `<div class="row rank">${rankNo(i)}<span class="grow"><span class="t">${areaDot(x.a.id)}${esc(x.a.name)}</span><span class="s">${nBoeder(x.n)} · ${x.members} ${x.members === 1 ? 'person' : 'personer'} · ${kr(x.per)} pr. person</span>${meter(x.sum, areaMax)}</span><span class="r"><span class="num">${kr(x.sum)}</span></span></div>`).join('')}</div></section>` : ''}
    ${months.length > 1 ? `<section class="sec"><div class="sec-h"><h2>Måned for måned i ${y}</h2></div>
      <div class="rows">${months.map(x => `<div class="row month"><span class="mname">${MONTHS[x.m].slice(0, 3)}.</span><span class="grow">${meter(x.sum, monthMax)}<span class="s">${nBoeder(x.n)}</span></span><span class="r"><span class="num">${kr(x.sum)}</span></span></div>`).join('')}</div></section>` : ''}`;
}
/* Lille kort på Hjem: månedens bødekonge. */
function rankTeaser() {
  const kings = kingsOf(statFines('maaned'));
  if (!kings.length) return '';
  const k = kings[0], mine = kings.findIndex(r => r.k === me().id);
  return `<section class="sec"><div class="sec-h"><h2>Månedens bødekonge</h2><a href="#saldo-rangliste">Se ranglisten</a></div>
    <a class="king" href="#saldo-rangliste"><span class="king-av">${avatar(k.k, nm(k.k), "av big")}<span class="crown" aria-hidden="true">${CROWN}</span></span><span class="grow"><b>${esc(nm(k.k))}</b><span class="s">${kr(k.sum)} i ${MONTHS[new Date().getMonth()]}${mine > 0 ? ` · du er nr. ${mine + 1}` : mine === 0 ? ' · det er dig' : ''}</span></span><span class="r"><span class="num">${k.n}</span><span class="s">${k.n === 1 ? 'bøde' : 'bøder'}</span></span></a></section>`;
}
/* Ugens bøde: den godkendte bøde fra denne uge (mandag-søndag) med flest reaktioner.
   Mandag kl. 9 får alle besked om sidste uges vinder; indtil der er reaktioner i den nye uge, vises den. */
function weekStart(d = new Date()) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
function weekTop(start) {
  const end = new Date(start); end.setDate(end.getDate() + 7);
  const cand = S.fines.filter(f => f.status === 'approved' && new Date(f.created_at) >= start && new Date(f.created_at) < end)
    .map(f => ({ f, n: (RX.get(String(f.id)) || []).length, c: (CM.get(String(f.id)) || []).length }))
    .filter(x => x.n > 0).sort((a, b) => (b.n - a.n) || (b.c - a.c) || (Date.parse(a.f.created_at) - Date.parse(b.f.created_at)));
  return cand[0] || null;
}
function weekTeaser() {
  const now = weekStart(), last = new Date(now); last.setDate(last.getDate() - 7);
  let top = weekTop(now), label = 'Ugens bøde', note = 'Indtil videre. Den med flest reaktioner vinder, og alle får besked mandag kl. 9.';
  if (!top) { top = weekTop(last); label = 'Sidste uges bøde'; note = 'Reagér på denne uges bøder for at vælge den næste.'; }
  if (!top) return '';
  const f = top.f, rx = RX.get(String(f.id)) || [];
  const emojis = EMOJI.map(e => [e, rx.filter(r => r.emoji === e).length]).filter(([, c]) => c).sort((a, b) => b[1] - a[1]).map(([e, c]) => `<span class="rx-n">${e} ${c}</span>`).join('');
  return `<section class="sec"><div class="sec-h"><h2>${label}</h2></div>
    <button class="week-fine" data-act="open-fine" data-id="${esc(f.id)}"><span class="trophy" aria-hidden="true">🏆</span><span class="grow"><span class="t">${esc(nm(f.recipient_id))} fik ${esc(f.title)}</span>
      <span class="s rx-all">${emojis}${top.c ? `<span class="rx-n">💬 ${top.c}</span>` : ''}</span></span><span class="num">${kr(f.amount)}</span></button>
    <p class="small muted" style="margin-top:6px">${note}</p></section>`;
}
/* Streaks: dage siden ens seneste godkendte bøde fra en kollega (automatiske tæller ikke), eller siden man blev oprettet. */
const dayNo = (t) => { const d = new Date(t); return Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400000); };
function lastFineAt(id, before) {
  let t = 0;
  for (const f of S.fines) if (f.recipient_id === id && f.status === 'approved' && f.proposer_id && (!before || (f.id !== before.id && Date.parse(f.created_at) <= Date.parse(before.created_at)))) t = Math.max(t, Date.parse(f.created_at));
  return t;
}
function streakDays(id) {
  const p = P.get(id); if (!p) return 0;
  const since = Math.max(lastFineAt(id), Date.parse(p.created_at) || 0);
  return Math.max(0, dayNo(Date.now()) - dayNo(since));
}
function streakLine(id) {
  const d = streakDays(id), self = id === me().id;
  if (d >= 1) return `<p class="streak">🔥 Bødefri i ${d} ${d === 1 ? 'dag' : 'dage'}</p>`;
  return `<p class="streak cold">${self ? 'Du' : esc(nm(id).split(' ')[0])} har fået en bøde i dag. Streaken starter forfra.</p>`;
}
/* Brudt streak (mindst 14 dage) de seneste 2 døgn: står kun på personens egen side, ikke på Hjem (Tims ønske). */
const STREAK_MIN = 14;
function streakBroken(id) {
  const p = P.get(id); if (!p) return '';
  const hit = S.fines.filter(f => f.recipient_id === id && f.status === 'approved' && f.proposer_id && Date.now() - Date.parse(f.created_at) < 2 * 86400000)
    .map(f => ({ f, d: dayNo(f.created_at) - dayNo(Math.max(lastFineAt(id, f), Date.parse(p.created_at) || 0)) })).find(x => x.d >= STREAK_MIN);
  if (!hit) return '';
  const who = id === me().id ? 'Du' : esc(p.name.split(' ')[0]);
  return `<button class="tip streak-news" data-act="open-fine" data-id="${esc(hit.f.id)}"><b>💥 Streak brudt</b><span>${who} var bødefri i ${hit.d} dage, men fik "${esc(hit.f.title)}".</span></button>`;
}
const CROWN = '<svg viewBox="0 0 24 24"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z" fill="#ffcc00" stroke="#002f63" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="15" r="1.6" fill="#d93a26"/></svg>';

/* ---------- Guide ----------
   Hvad en almindelig bruger kan i appen (Tims ønske). Det, som kun bøderåd, ældsteråd, kasserer og admin kan, er ikke med.
   Beløb, navne og områder hentes fra appens egne data, så guiden passer, når de bliver ændret.
   Husk at rette guiden, når en funktion eller en knap ændres. */
const guideOpen = new Set();
const GUIDE_NEW = 14;   // så mange dage viser Hjem guiden øverst til nye brugere
function guideTip() {
  const p = mePerson();
  if (store.get('tip-guide') === 'luk' || !p.created_at || Date.now() - Date.parse(p.created_at) > GUIDE_NEW * 86400000) return '';
  return `<div class="tip"><h3>Er du ny i bødekassen?</h3><p class="small">Se, hvordan du giver bøder, betaler og gør indsigelse.</p>
    <div class="btn-row"><a class="btn primary sm" href="#guide">Åbn guiden</a><button class="linkbtn" data-act="tip-guide-close">Luk</button></div></div>`;
}
function guideTopics() {
  const s = S.settings, typeOf = (id) => S.fine_types.find(t => String(t.id) === String(id));
  const steps = (a) => `<ol class="steps">${a.map(x => `<li>${x}</li>`).join('')}</ol>`;
  const p = (...a) => a.filter(Boolean).map(x => `<p>${x}</p>`).join('');
  const names = (key) => { const l = activePeople().filter(x => x[key]).map(x => esc(x.name)); return l.length ? listNames(l) : 'ikke valgt endnu'; };
  const stampRow = (list, text) => `<div class="g-stamp"><span>${list.map(([k, t]) => stampTag(k, t)).join('')}</span><p>${text}</p></div>`;
  const areas = (S.areas || []).filter(a => a.active && areaColor(a.id));
  const late = s.late_fee_enabled && typeOf(s.late_fee_type_id), artig = s.artig_enabled && typeOf(s.artig_type_id);
  const box = s.box ? ` <b>${esc(s.box)}</b>` : '';
  const cash = activePeople().filter(x => x.is_cashier).length > 1 ? 'en af kassererne' : 'kassereren';
  const onHome = isStandalone();
  return [
    ['Kom i gang', [
      ['forside', '🏠', 'Forsiden', p(
        'Billetten øverst viser, hvor meget du skylder.',
        '<b>Venter på dig</b> viser, hvad du mangler at gøre. Det samme tal står på app-ikonet, hvis din telefon kan vise tal på ikoner.',
        '<b>Bødekassen</b> viser, hvor mange penge der er i kassen, og hvor meget der mangler at blive betalt.',
        'Nederst kan du folde <b>Mine bøder</b>, <b>Bøder jeg har givet</b> og <b>Mine betalinger</b> ud.')],
      ['ikon', '📱', 'Læg appen på hjemmeskærmen', onHome ? p('Det har du gjort på denne telefon. Så åbner bødekassen som en rigtig app.')
        : p('Så åbner bødekassen som en rigtig app.') + (isIOS() ? p('Tryk på knappen, så viser appen dig trinene.') + '<button class="btn ghost sm" data-act="ios-guide">Vis mig hvordan</button>'
          : p('<b>Android:</b> Tryk på ⋮ i Chrome, og vælg "Føj til startskærm" (eller "Installér app").', `<b>iPhone:</b> Åbn siden i Safari, tryk på Del ${SHARE_ICON}, og vælg "Føj til hjemmeskærm". Slå "Åbn som webapp" til, hvis du kan se den.`))],
      ['besked', '🔔', 'Få besked på telefonen', p(
        'Slå notifikationer til under <b>Min profil</b>. Der kan du også vælge, hvad du vil have besked om, fx nye bøder, kommentarer eller når nogen nævner dig.',
        !onHome && 'På iPhone skal appen først ligge på hjemmeskærmen.') + '<button class="btn ghost sm" data-act="profile">Åbn Min profil</button>']]],
    ['Bøder', [
      ['giv', '🎟️', 'Giv en bøde', steps([
        'Tryk på <b>Giv bøde</b> i menuen, og vælg, hvem der skal have den. Skal flere have den samme bøde, så vælg "+ Tilføj en person mere".',
        'Vælg en bøde på bødelisten. Uret viser dem, du har brugt senest.',
        'Vælg antal, fx hvor mange minutter eller ting det gælder. Du kan også skrive et andet beløb.',
        'Skriv, hvad der skete, hvis du vil, og ret datoen, hvis det ikke var i dag.',
        'Tryk på <b>Send forslag til bøderådet</b>. Bøden tæller først, når bøderådet har godkendt den.']) + p(
        `<b>Fortrudt?</b> Tryk på <b>Fortryd</b> inden for ${UNDO_SECS} sekunder. Så længe bøden afventer, kan du også trykke på <b>Ret</b> eller <b>Træk tilbage</b> på den.`,
        `Alle kan se, hvem der gav bøden.${s.allow_self_fine ? ' Du må også gerne give dig selv en bøde.' : ''}`)],
      ['stempler', '🔖', 'Hvad betyder stemplerne?', `<div class="g-stamps">${
        stampRow([['pending', 'Afventer']], 'Bøderådet har ikke taget stilling endnu. Bøden tæller ikke med.')
        + stampRow([['approved', 'Godkendt']], 'Bøden gælder og skal betales.')
        + stampRow([['paid', 'Betalt']], 'Bøden er betalt, og kassereren har fået pengene.')
        + stampRow([['objection', 'Indsigelse']], 'Ældsterådet ser på bøden. Den er sat på pause så længe.')
        + stampRow([['rejected', 'Afvist']], 'Bøderådet sagde nej til bøden. Den skal ikke betales.')
        + stampRow([['withdrawn', 'Trukket tilbage']], 'Den, der foreslog bøden, har fortrudt.')
        + stampRow([['deleted', 'Slettet'], ['annulled', 'Annulleret']], 'Bøden var godkendt, men er fjernet igen. Den skal ikke betales.')}</div>`],
      ['find', '🔎', 'Find en bøde', p(
        'Under <b>Bøder</b> kan alle se alle bøder. Søg efter et navn, en bøde eller et ord.',
        'Tryk på <b>Filtre</b> for fx kun at se dine egne bøder, én kollega, én slags bøde eller en bestemt periode.',
        'Tryk på en bøde for at se, hvem der godkendte den, og hvad kollegerne har skrevet.')],
      ['reager', '😂', 'Reaktioner og kommentarer', p(
        `Tryk på en bøde, og vælg en emoji: ${EMOJI.join(' ')}. Du kan vælge flere. Tryk på den igen for at fjerne den.`,
        'Du kan også skrive en kommentar. Skriv <b>@</b> og et navn for at nævne en kollega. Alle kan læse kommentarerne, og du kan fjerne dine egne.',
        'Bøden med flest reaktioner bliver <b>Ugens bøde</b>. Den står på Hjem.')],
      ['indsigelse', '⚖️', 'Er bøden forkert? Gør indsigelse', steps([
        'Find din bøde, og tryk på <b>Gør indsigelse</b>. Det kan du, når bøden er godkendt.',
        'Skriv, hvorfor bøden er forkert.',
        'Ældsterådet afgør sagen. Imens skal du ikke betale bøden.']) + p(
        '<b>Får du medhold</b>, bliver bøden slettet.',
        '<b>Får du ikke medhold</b>, bliver bøden dobbelt så dyr.',
        'Du kan kun gøre indsigelse én gang mod hver bøde. Du kan trække indsigelsen tilbage, indtil ældsterådet har afgjort den.')]]],
    ['Betaling', [
      ['betal', '💸', 'Betal dine bøder', steps([
        'Tryk på <b>Betal</b> på Hjem. Du kan også betale en enkelt bøde på selve bøden.',
        s.link ? `Tryk på <b>Åbn MobilePay</b>, og betal til boksen${box}.` : `Åbn MobilePay, vælg Box, og betal til boksen${box}.`,
        'Skriv den tekst i MobilePay-beskeden, som appen viser. Så kan kassereren se, at det er dig.',
        'Gå tilbage til appen, og tryk på <b>Jeg har betalt</b>.',
        `Når ${cash} har set pengene, får bøden stemplet Betalt.`]) + p(
        'Pengene går altid til dine ældste bøder først. Betaler du for meget, har du penge til gode til næste gang.',
        'Har du meldt noget forkert? Fold <b>Mine betalinger</b> ud på Hjem, og tryk på <b>Træk tilbage</b>. Det kan du, indtil betalingen er tjekket.',
        `<b>Kontant:</b> Giv pengene til ${cash}, som skriver det ind i appen.`)],
      late || artig ? ['den1', '📅', 'Bøder, der kommer af sig selv', p(
        late && `<b>${esc(late.title)}: ${kr(late.amount)}</b><br>Den får du, hvis du skylder penge den 1. i måneden. Har du betalt og trykket på <b>Jeg har betalt</b> inden da, slipper du.`,
        artig && `<b>${esc(artig.title)}: ${kr(artig.amount)}</b><br>Den får du den 1., hvis du ikke har fået en eneste bøde af kollegerne i hele måneden før.`,
        s.season_paused && 'Lige nu er der sæsonpause, så de kommer ikke, før sæsonen starter.')] : null]],
    ['Kolleger og tal', [
      ['brugere', '👥', 'Se, hvordan det går de andre', p(
        'Under <b>Brugere</b> kan du se, hvad alle skylder, og hvad de har betalt.',
        'Tryk på en kollega for at se bøder, trofæer, og hvor længe kollegaen har været bødefri. Du kan også give en bøde derfra.')],
      ['rangliste', '👑', 'Rangliste og statistik', p(
        'Under <b>Brugere</b> og <b>Rangliste</b> står de tre med flest bøder på podiet. Nr. 1 i denne måned er <b>Månedens bødekonge</b> og står også på Hjem. Har to lige mange bøder, vinder den med flest kroner.',
        'Under <b>Statistik</b> kan du se, hvilke bøder der bliver givet mest, og hvordan områderne klarer sig.')],
      areas.length ? ['farver', '🎨', 'Farverne om billederne', `<p>Farven viser, hvilket område man hører til.</p><ul class="g-areas">${areas.map(a => `<li>${areaDot(a.id)}${esc(a.name)}</li>`).join('')}</ul>`] : null,
      ['roller', '🧑‍⚖️', 'Hvem gør hvad?', `<dl class="g-roles">
        <dt>Bøderådet</dt><dd>Godkender og afviser bøder.<span>${names('is_council')}</span></dd>
        <dt>Ældsterådet</dt><dd>Afgør indsigelser.<span>${names('is_elder')}</span></dd>
        <dt>Kasserer</dt><dd>Tjekker, at pengene er kommet.<span>${names('is_cashier')}</span></dd>
        <dt>Administrator</dt><dd>Styrer brugere og regler, og hjælper dig, hvis du har glemt din kode.<span>${names('is_admin')}</span></dd></dl>`]]],
    ['Dig selv', [
      ['profil', '🙂', 'Min profil', p(
        'Tryk på den runde knap øverst til højre på Hjem.',
        'Her kan du vælge profilbillede, skifte navn og kode, vælge lyst eller mørkt udseende og bestemme, hvad du får besked om.') + '<button class="btn ghost sm" data-act="profile">Åbn Min profil</button>']]]
  ].map(([h, list]) => [h, list.filter(Boolean)]).filter(([, list]) => list.length);
}
function viewGuide() {
  store.set('tip-guide', 'luk');
  return `<a class="back" href="#hjem">‹ Hjem</a><h1 class="page-title">Sådan virker appen</h1><p class="lead">Tryk på det, du vil vide mere om.</p>
    ${guideTopics().map(([h, list]) => `<section class="sec"><div class="sec-h"><h2>${h}</h2></div><div class="folds guide">${list.map(([k, icon, title, body]) =>
    `<details class="fold" data-guide="${k}"${guideOpen.has(k) ? ' open' : ''}><summary><span class="ti" aria-hidden="true">${icon}</span><h3>${title}</h3><span class="chev" aria-hidden="true"></span></summary><div class="fold-b g-b">${body}</div></details>`).join('')}</div></section>`).join('')}`;
}

/* ---------- Styring ---------- */
function adminSubs() {
  const subs = [];
  if (me().can_council) subs.push(['raad', 'Bøderåd', toDecide().length]);
  if (me().can_elder || me().can_council) subs.push(['indsigelser', 'Indsigelser', toJudge().length]);
  if (me().can_cash) subs.push(['kasse', 'Kasse', toConfirm().length]);
  if (me().is_admin) subs.push(['brugere', 'Invitér og roller']);
  if (me().can_council) subs.push(['liste', 'Bødeliste'], ['fjernet', 'Fjernede bøder', removedNew().length]);
  if (me().is_admin) subs.push(['regneark', 'Regneark'], ['indstillinger', 'Indstillinger'], ['log', 'Log']);
  return subs;
}
function viewAdmin() {
  const subs = adminSubs();
  if (!subs.some(([k]) => k === ui.sub)) ui.sub = subs[0][0];
  const body = { raad: viewCouncil, indsigelser: viewObjections, kasse: viewCash, brugere: viewUsers, liste: viewTypes, fjernet: viewRemoved, regneark: viewExport, indstillinger: viewSettings, log: viewLog }[ui.sub]();
  if (subs.length === 1) return body;
  return `<nav class="subnav" aria-label="Styring">${subs.map(([k, l, n]) => `<a class="chip${ui.sub === k ? ' on' : ''}" href="#styring-${k}">${l}${n ? ` <span class="n">${n}</span>` : ''}</a>`).join('')}</nav>${body}`;
}
function viewCouncil() {
  const pending = S.fines.filter(f => f.status === 'pending').slice().reverse();
  const recent = S.fines.filter(f => f.status !== 'pending' && f.decided_at && f.status !== 'withdrawn')
    .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at))).slice(0, 10);
  return `<h1 class="page-title">Bøderådet</h1><p class="lead">Én godkendelse er nok, og du kan rette beløbet, når du godkender. Du må også godkende bøder til dig selv, men ikke afvise dem eller sætte beløbet ned. Når du afviser, skriver du kort hvorfor.</p>
    <section class="sec"><div class="sec-h"><h2>Venter (${pending.length})</h2></div>${pending.length ? `<div class="list">${pending.map(f => fineCard(f)).join('')}</div>` : '<p class="empty">Ingen forslag venter. Godt arbejde.</p>'}</section>
    ${recent.length ? `<section class="sec"><div class="sec-h"><h2>Senest behandlet</h2></div><div class="list">${recent.map(f => fineCard(f)).join('')}</div></section>` : ''}`;
}
/* Ældsterådet afgør indsigelser. */
function viewObjections() {
  const objs = S.fines.filter(objPending).sort((a, b) => String(objOf(a).created_at).localeCompare(String(objOf(b).created_at)));
  const done = S.fines.filter(f => { const o = objOf(f); return o && (o.status === 'accepted' || o.status === 'rejected'); })
    .sort((a, b) => String(objOf(b).decided_at).localeCompare(String(objOf(a).decided_at))).slice(0, 10);
  const lead = me().can_elder ? 'Ældsterådet afgør indsigelser. Giver du medhold, bliver bøden slettet. Afviser du indsigelsen, bliver bøden dobbelt så dyr. Den, der gav bøden, kan ikke afgøre indsigelsen.'
    : 'Her kan bøderådet følge med i indsigelserne. Det er ældsterådet, der afgør dem: medhold sletter bøden, afvisning gør den dobbelt så dyr.';
  return `<h1 class="page-title">Indsigelser</h1><p class="lead">${lead}</p>
    <section class="sec"><div class="sec-h"><h2>Venter (${objs.length})</h2></div>${objs.length ? `<div class="list">${objs.map(f => fineCard(f)).join('')}</div>` : '<p class="empty">Ingen indsigelser venter.</p>'}</section>
    ${done.length ? `<section class="sec"><div class="sec-h"><h2>Senest afgjort</h2></div><div class="list">${done.map(f => fineCard(f)).join('')}</div></section>` : ''}`;
}
function viewCash() {
  const waiting = S.payments.filter(x => x.status === 'reported');
  const handled = S.payments.filter(x => x.status !== 'reported' && x.status !== 'withdrawn').slice(0, 15);
  const total = S.people.reduce((s, p) => s + (p.paid || 0), 0);
  const out = S.people.reduce((s, p) => s + Math.max(0, p.balance || 0), 0);
  const wait = waiting.reduce((s, x) => s + x.amount, 0);
  return `<h1 class="page-title">Kassen</h1><p class="lead">Sammenlign med MobilePay Box, og bekræft det, der er kommet ind. Det gælder også dine egne betalinger.</p>
    <div class="stats"><div class="stat"><span>Udestående</span><b>${kr(out)}</b></div><div class="stat"><span>Indbetalt</span><b>${kr(total)}</b></div><div class="stat"><span>Venter</span><b>${kr(wait)}</b></div></div>
    <button class="btn primary block" data-act="register-pay">Registrér en betaling</button>
    <section class="sec"><div class="sec-h"><h2>Skal bekræftes (${waiting.length})</h2></div>
      ${waiting.length > 1 ? `<button class="btn ok block confirm-all" data-act="confirm-all">Godkend alle ${waiting.length} (${kr(wait)})</button>` : ''}
      ${waiting.length ? `<div class="rows">${waiting.map(x => `<div class="row" style="cursor:default">${avatar(x.user_id)}
        <span class="grow"><span class="t">${esc(nm(x.user_id))} · ${kr(x.amount)}</span><span class="s">${esc(fmtWhen(x.created_at))}${x.note ? ' · ' + esc(x.note) : ''}</span></span>
        <button class="btn ok sm" data-act="handle-pay" data-id="${esc(x.id)}">Tjek</button></div>`).join('')}</div>`
      : '<p class="empty">Ingen betalinger venter.</p>'}</section>
    ${boxCheck()}
    ${handled.length ? `<section class="sec"><div class="sec-h"><h2>Seneste betalinger</h2></div><div class="rows">${handled.map(x => payRow(x, false, true)).join('')}</div>
      <p class="small muted" style="margin-top:8px">Tryk på en person under Brugere for at se alle deres betalinger eller fortryde en.</p></section>` : ''}`;
}
/* Afstemning: hvad burde der stå i MobilePay Box? Bekræftede MobilePay-betalinger (+ de meldte, hvis de er kommet). */
function boxNumbers() {
  const sum = (fn) => S.payments.filter(fn).reduce((t, x) => t + x.amount, 0);
  const confirmed = sum(x => x.status === 'confirmed' && x.method === 'mobilepay');
  const reported = sum(x => x.status === 'reported');
  const cash = sum(x => x.status === 'confirmed' && x.method !== 'mobilepay');
  return { confirmed, reported, cash, expected: confirmed + reported };
}
/* Resultatet af den seneste afstemning. Det regnes ud fra tallene, som de var, da der blev talt,
   så betalinger, der kommer til bagefter, ikke ligner penge, der mangler. */
function boxVerdict(b) {
  const s = S.settings, c = s.box_count_amount, conf = s.box_count_confirmed, rep = s.box_count_reported;
  if (!s.box_count_at) return '';
  const head = `<p class="small muted">Sidst afstemt ${esc(fmtWhen(s.box_count_at))} af ${esc(nm(s.box_count_by))}: ${kr(c)}</p>`;
  if (conf == null || rep == null) return head;   // talt før v1.15, hvor tallene ikke blev gemt
  const changed = b.confirmed !== conf || b.reported !== rep, diff = c - conf - rep;
  const n = S.payments.filter(x => x.status === 'reported').length;
  const fits = changed ? 'stemte' : 'stemmer';
  let v;
  if (rep && !diff) v = `<p class="box-ok">✓ Kassen ${fits} med alle de meldte betalinger.</p>${!changed && n ? `<button class="btn ok block" data-act="confirm-all">Godkend alle ${n} (${kr(b.reported)})</button>` : ''}`;
  else if (c === conf) v = `<p class="box-ok">✓ Kassen ${fits} med de bekræftede betalinger.${rep ? ` De ${kr(rep)}, der var meldt, var ikke kommet endnu.` : ''}</p>`;
  else v = `<p class="box-off">Forskel: der ${diff > 0 ? `var ${kr(diff)} mere` : `manglede ${kr(-diff)}`} i boksen, end appen regnede med${rep ? ' (med de meldte betalinger)' : ''}.</p>`;
  return head + v + (changed && b.expected !== c ? '<p class="small muted">Der er kommet ændringer siden. Afstem igen for at tjekke de nye tal.</p>' : '');
}
function boxCheck() {
  const b = boxNumbers();
  return `<section class="sec" id="box-check"><div class="sec-h"><h2>Afstem kassen</h2></div>
    <div class="facts"><div class="fact"><span>Bekræftet via MobilePay</span><b>${kr(b.confirmed)}</b></div><div class="fact"><span>Meldt, ikke bekræftet</span><b>${kr(b.reported)}</b></div><div class="fact"><span>Kontant og andet</span><b>${kr(b.cash)}</b></div></div>
    <form data-form="box-count" class="box-form" novalidate><label class="field"><span>Hvad står der i MobilePay Box?</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" placeholder="Fx ${esc(b.expected)}"></label>
      <p class="err" hidden></p><button class="btn primary" type="submit">Afstem</button></form>${boxVerdict(b)}</section>`;
}
function sheetConfirmAll() {
  const w = S.payments.filter(x => x.status === 'reported'), b = boxNumbers();
  openSheet('confirm-all', 'Godkend alle betalinger', `<p>Passer det med MobilePay Box? Når de ${w.length} betalinger er godkendt, burde der stå <b>${kr(b.expected)}</b> i boksen i alt.</p>
    <div class="rows" style="margin-top:12px">${w.map(x => `<div class="row" style="cursor:default">${avatar(x.user_id)}<span class="grow"><span class="t">${esc(nm(x.user_id))}</span><span class="s">${esc(fmtWhen(x.created_at))}</span></span><span class="r num">${kr(x.amount)}</span></div>`).join('')}</div>
    <p class="err" hidden></p><button class="btn ok block" style="margin-top:14px" data-act="confirm-all-go">Godkend alle ${w.length} (${kr(b.reported)})</button>`);
}
function viewUsers() {
  const link = inviteLink();
  return `<h1 class="page-title">Invitér og roller</h1>
    <div class="tip"><h3>Inviter kolleger</h3><p class="small">Del linket. Den, der har linket, kan oprette sig. Skift koden under Indstillinger, hvis den er kommet ud.</p>
      <p class="code-show">${esc(S.settings.invite_code)}</p>
      <div class="btn-row"><button class="btn dark sm" data-act="copy" data-text="${esc(link)}">Kopiér invitationslink</button><button class="btn ghost sm" data-act="copy" data-text="${esc(S.settings.invite_code)}">Kopiér kode</button></div></div>
    <section class="sec"><div class="sec-h"><h2>Alle (${S.people.length})</h2></div>
    <input class="inp search" type="search" placeholder="Søg efter navn" data-filter="#user-list" aria-label="Søg efter navn">
    <div class="rows" id="user-list">${S.people.map(p => `<button class="row" data-act="person" data-id="${esc(p.id)}" data-s="${esc(lc(p.name + ' ' + (p.email || '')))}">
      ${avatar(p.id, p.name)}<span class="grow"><span class="t">${esc(p.name)}</span><span class="s">${esc(p.email || '')}</span>
      <span>${roleTags(p)}${p.area_id ? `<span class="tag">${esc(areaName(p.area_id))}</span>` : '<span class="tag amber">Intet område</span>'}${p.active ? '' : '<span class="tag red">Deaktiveret</span>'}</span></span></button>`).join('')}</div></section>`;
}
function roleTags(p) {
  return (p.is_admin ? '<span class="tag red">Admin</span>' : '') + (p.is_council ? '<span class="tag teal">Bøderåd</span>' : '') + (p.is_cashier ? '<span class="tag amber">Kasserer</span>' : '') + (p.is_elder ? '<span class="tag sky">Ældsteråd</span>' : '');
}
function inviteLink() { return `${location.origin}${location.pathname}?kode=${encodeURIComponent(S.settings.invite_code || '')}`; }
function viewTypes() {
  const act = S.fine_types.filter(t => t.active), arc = S.fine_types.filter(t => !t.active);
  const ex = act.filter(t => t.is_example).length;
  return `<h1 class="page-title">Bødelisten</h1><p class="lead">${act.length} bøder. Ændringer gælder kun nye bøder; gamle bøder beholder navn og beløb.</p>
    ${ex && me().is_admin ? `<div class="banner">${ex} bøder er eksempler. Fjern dem, når jeres egen liste er på plads.<br><button class="btn ghost sm" data-act="remove-examples">Fjern eksemplerne</button></div>` : ''}
    <button class="btn primary block" data-act="edit-type">Tilføj en bøde</button>
    <input class="inp search" type="search" placeholder="Søg i bødelisten" data-filter="#type-list" style="margin-top:14px" aria-label="Søg i bødelisten">
    <div class="rows" id="type-list">${act.map(typeRow).join('')}</div>
    ${arc.length ? `<section class="sec"><div class="sec-h"><h2>Arkiveret (${arc.length})</h2></div><div class="rows">${arc.map(typeRow).join('')}</div></section>` : ''}`;
}
const typeRow = (t) => `<button class="row" data-act="edit-type" data-id="${esc(t.id)}" data-s="${esc(lc(t.title))}"><span class="grow"><span class="t">${esc(t.title)}${t.is_example ? ' <span class="tag amber">Eksempel</span>' : ''}</span>${t.description ? `<span class="s">${esc(t.description)}</span>` : ''}</span><span class="r num">${kr(t.amount)}</span></button>`;
function viewSettings() {
  const s = S.settings, areas = S.areas || [];
  return `<h1 class="page-title">Indstillinger</h1>
    ${seasonSection()}
    <form data-form="settings" novalidate>
      <section class="sec"><div class="sec-h"><h2>MobilePay</h2></div>
        <label class="field"><span>Box-nummer</span><input class="inp" name="box" value="${esc(s.box)}" autocapitalize="characters" placeholder="Fx 6395FF"><small>4 cifre og 2 bogstaver. Står i MobilePay under jeres box.</small></label>
        <label class="field"><span>Link til boxen (valgfrit)</span><input class="inp" name="link" type="url" value="${esc(s.link)}" placeholder="https://…"><small>Det link, du får under "Del" i boxen. Så kan kollegerne trykke sig direkte til MobilePay.</small></label>
        <label class="field"><span>Tekst i MobilePay-beskeden</span><input class="inp" name="pay_note" value="${esc(s.pay_note)}" maxlength="60"><small>Kollegerne bliver bedt om at skrive denne tekst og deres navn, fx "${esc(s.pay_note || 'Bøde')} – Mette K."</small></label>
      </section>
      <section class="sec"><div class="sec-h"><h2>Tilmelding og regler</h2></div>
        <label class="field"><span>Invitationskode</span><input class="inp" name="code" value="${esc(s.invite_code)}" autocapitalize="characters" required><small>Mindst 6 tegn. Når den skiftes, kan gamle links ikke længere bruges til at oprette sig.</small></label>
        <button type="button" class="btn ghost sm" data-act="new-invite">Lav en ny tilfældig kode</button>
        <label class="check" style="margin-top:14px"><input type="checkbox" name="self" ${s.allow_self_fine ? 'checked' : ''}><span><b>Man må give sig selv en bøde</b><br><span class="small muted">Fx hvis man selv melder, at man har glemt noget.</span></span></label>
      </section>
      <p class="err" id="settings-err" hidden></p>
      <button class="btn primary block" type="submit">Gem indstillinger</button>
    </form>
    ${lateFeeSection()}
    ${artigSection()}
    <section class="sec"><div class="sec-h"><h2>Områder</h2><button class="linkbtn" data-act="edit-area">Tilføj område</button></div>
      ${areas.length ? `<div class="rows">${areas.map(a => `<button class="row" data-act="edit-area" data-id="${esc(a.id)}"><span class="grow"><span class="t">${esc(a.name)}${a.active ? '' : ' <span class="tag">Arkiveret</span>'}</span>
        <span class="s">${plural(S.people.filter(p => String(p.area_id) === String(a.id)).length, 'person', 'personer')}</span></span></button>`).join('')}</div>` : '<p class="empty">Ingen områder.</p>'}</section>
    <p class="foot-note">${APP_NAME} ${VERSION} · Data ligger i Supabase i EU</p>`;
}
const REMOVED = { annulled: 'Annulleret', rejected: 'Afvist', withdrawn: 'Trukket tilbage' };
function viewRemoved() {
  const fresh = removedNew();
  if (fresh.length) {
    ui.freshRemoved = new Set(fresh.map(f => f.id));
    me().removed_seen_at = new Date().toISOString();   // med det samme, så tallet forsvinder
    api('admin_seen_removed').catch(() => {});
  }
  const isNew = (f) => ui.freshRemoved && ui.freshRemoved.has(f.id);
  const list = S.fines.filter(f => REMOVED[f.status])
    .sort((a, b) => String(b.decided_at || b.created_at).localeCompare(String(a.decided_at || a.created_at)));
  const n = (k) => list.filter(f => f.status === k).length;
  return `<h1 class="page-title">Fjernede bøder</h1><p class="lead">Alle bøder, der er annulleret, afvist eller trukket tilbage: hvem gjorde det, hvornår og hvorfor. Den nyeste står øverst.</p>
    <div class="stats"><div class="stat"><span>Slettet / annulleret</span><b>${n('annulled')}</b></div><div class="stat"><span>Afvist</span><b>${n('rejected')}</b></div><div class="stat"><span>Trukket tilbage</span><b>${n('withdrawn')}</b></div></div>
    ${list.length ? `<input class="inp search" type="search" placeholder="Søg navn, bøde eller begrundelse" data-filter="#removed-list" aria-label="Søg i fjernede bøder">
    <div class="rows" id="removed-list">${list.map(f => `<div class="row" style="cursor:default" data-s="${esc(lc([nm(f.recipient_id), nm(f.decided_by), f.title, f.decision_note].join(' ')))}"><span class="grow">
      <span class="t">${isNew(f) ? '<span class="tag red">Ny</span> ' : ''}${isDeleted(f) ? '<b class="del">Slettet</b>' : esc(REMOVED[f.status])} af ${esc(nm(f.decided_by))} · ${esc(fmtWhen(f.decided_at))}</span>
      <span class="s">${esc(nm(f.recipient_id))}: ${esc(f.title)} · ${kr(f.amount)} · givet ${esc(fmtWhen(f.created_at))}${f.proposer_id && f.proposer_id !== f.recipient_id ? ` af ${esc(nm(f.proposer_id))}` : ''}</span>
      <span class="s">${f.decision_note ? `Hvorfor: ${esc(f.decision_note)}` : f.status === 'withdrawn' ? 'Trukket tilbage af den, der gav den' : 'Ingen begrundelse skrevet'}</span></span></div>`).join('')}</div>`
    : '<p class="empty">Ingen bøder er fjernet endnu.</p>'}`;
}
/* Backup: hvor mange dage siden admin sidst hentede regnearket (null = aldrig). */
function exportAge() {
  const t = S.settings.last_export_at;
  return t ? Math.floor((Date.now() - new Date(t).getTime()) / 86400000) : null;
}
/* Er det tid til backup? Styres af export_next_at (hent = +14 dage, udskyd = +1/7/14 dage). */
function exportDue() {
  const n = S.settings.export_next_at;
  if (n) return Date.parse(n) <= Date.now();
  const age = exportAge();
  return age === null || age >= 14;
}
function backupTip() {
  const age = exportAge();
  if (!exportDue()) return '';
  return `<div class="tip warn"><h3>Tid til backup</h3><p>${age === null ? 'Du har ikke hentet regnearket endnu.' : `Det er ${age} dage siden, du hentede regnearket.`} Hent "Alle bøder" og "Alle betalinger", og gem dem et sikkert sted.</p><a class="linkbtn" href="#styring-regneark">Gå til Regneark ›</a></div>`;
}
function viewExport() {
  const age = exportAge();
  return `<h1 class="page-title">Regneark</h1><p class="lead">Hent alt som regneark, fx som ekstra sikkerhedskopi. Filerne kan åbnes i Excel, Numbers og Google Sheets.</p>
    <div class="backup-line${exportDue() ? ' due' : ''}"><p>${age === null ? 'Du har ikke hentet regnearket endnu.' : `Sidst hentet ${esc(fmtWhen(S.settings.last_export_at))}.`}
      ${S.settings.export_next_at ? (exportDue() ? 'Det er tid til backup.' : `Næste påmindelse: ${esc(fmtDate(localISO(new Date(S.settings.export_next_at))))}.`) : 'Du får en påmindelse, når der er gået 14 dage.'}</p>
      ${'export_next_at' in S.settings ? `<div class="snooze"><span class="small muted">Udskyd påmindelsen:</span>${[[1, '1 dag'], [7, '1 uge'], [14, '14 dage']].map(([d, l]) => `<button class="chip" data-act="export-snooze" data-d="${d}">${l}</button>`).join('')}</div>` : ''}</div>
    <div class="rows">
      <button class="row" data-act="export" data-k="boeder"><span class="grow"><span class="t">Alle bøder</span><span class="s">${plural(S.fines.length, 'bøde', 'bøder')} med status, beløb, betalt og hvem der gjorde hvad</span></span><span class="r">Hent</span></button>
      <button class="row" data-act="export" data-k="betalinger"><span class="grow"><span class="t">Alle betalinger</span><span class="s">${plural(S.payments.length, 'betaling', 'betalinger')} med status og hvem der bekræftede</span></span><span class="r">Hent</span></button>
      <button class="row" data-act="export" data-k="saldo"><span class="grow"><span class="t">Saldo for alle</span><span class="s">Bøder, betalt og skylder pr. person</span></span><span class="r">Hent</span></button>
    </div>`;
}
const STATUS_DA = { pending: 'Afventer', approved: 'Godkendt', rejected: 'Afvist', withdrawn: 'Trukket tilbage', annulled: 'Annulleret' };
const PAY_DA = { reported: 'Meldt', confirmed: 'Bekræftet', rejected: 'Ikke modtaget', withdrawn: 'Trukket tilbage', cancelled: 'Fortrudt' };
function stamp(ts) { if (!ts) return ''; const d = new Date(ts); return `${localISO(d)} ${z2(d.getHours())}:${z2(d.getMinutes())}`; }
function exportCsv(kind) {
  const who = (id) => id ? nm(id) : '';
  let head, rows;
  if (kind === 'boeder') {
    head = ['Nr', 'Givet', 'Skete', 'Modtager', 'Område', 'Bøde', 'Antal', 'Pris pr. stk.', 'Beløb', 'Betalt af beløbet', 'Status', 'Givet af', 'Begrundelse', 'Behandlet af', 'Behandlet', 'Note'];
    rows = S.fines.slice().reverse().map(f => [f.id, stamp(f.created_at), f.happened_on, who(f.recipient_id), areaName((P.get(f.recipient_id) || {}).area_id), f.title, f.quantity, f.base_amount, f.amount,
      f.status === 'approved' ? (f.paid_amount || 0) : '', fineState(f).key === 'paid' ? 'Betalt' : STATUS_DA[f.status] || f.status,
      f.proposer_id ? who(f.proposer_id) : 'Automatisk', f.reason, who(f.decided_by), stamp(f.decided_at), f.decision_note]);
  } else if (kind === 'betalinger') {
    head = ['Nr', 'Oprettet', 'Person', 'Beløb', 'Måde', 'Status', 'Besked', 'Oprettet af', 'Behandlet af', 'Behandlet', 'Note'];
    rows = S.payments.slice().reverse().map(x => [x.id, stamp(x.created_at), who(x.user_id), x.amount, METHOD[x.method] || x.method, PAY_DA[x.status] || x.status, x.note, who(x.created_by), who(x.handled_by), stamp(x.handled_at), x.handled_note]);
  } else {
    head = ['Navn', 'Område', 'Bøder i alt', 'Betalt i alt', 'Venter på kassereren', 'Skylder', 'Aktiv'];
    rows = S.people.map(p => [p.name, areaName(p.area_id), p.fined, p.paid, p.reported, p.balance, p.active ? 'Ja' : 'Nej']);
  }
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return String(v);
    let t = String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = ' ' + t; // så regnearket ikke tror, det er en formel
    return /[";\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const text = '\ufeff' + [head, ...rows].map(r => r.map(cell).join(';')).join('\r\n');
  const name = { boeder: 'boeder', betalinger: 'betalinger', saldo: 'saldo' }[kind] + '-' + localISO() + '.csv';
  // Markér hentningen FØR filen åbnes: på iPhone (hjemmeskærm) åbner regnearket i et vindue,
  // der sætter appen på pause, så et kald bagefter nåede aldrig frem. Mislykkes det, prøves igen ved næste start.
  if (me().is_admin) { store.set('export-pending', '1'); markExport(); }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  toast(`${name} er hentet`);
}
async function markExport() {
  try {
    const t = await api('mark_export');
    store.set('export-pending', '');
    S.settings.last_export_at = t || new Date().toISOString();
    S.settings.export_next_at = new Date(Date.now() + 14 * 86400000).toISOString();
    if (!busyUI()) render();
  } catch (_) { /* prøves igen ved næste start */ }
}
async function snoozeExport(days) {
  const t = await api('snooze_export', { p_days: days });
  S.settings.export_next_at = t;
  toast(`Påmindelsen er udskudt til ${fmtDate(localISO(new Date(t)))}`);
  render();
}
/* Sæsonpause: uden for sæsonen giver appen ingen bøder og sender ingen beskeder af sig selv. */
function seasonSection() {
  const off = S.settings.season_paused;
  return `<section class="sec" id="season"><div class="sec-h"><h2>Sæson</h2></div>
    <div class="tip${off ? ' warn' : ''}"><h3>${off ? 'Sæsonpausen er slået til' : 'Sæsonen er i gang'}</h3>
      <p class="small">${off ? 'Der kommer ingen automatiske bøder, påmindelser, opgørelser eller backup-beskeder. Man kan stadig give bøder og betale.'
        : 'Slå pausen til uden for sæsonen. Så stopper de automatiske bøder, påmindelser, opgørelser og backup-beskeder, til du starter sæsonen igen.'}</p>
      <button type="button" class="btn ${off ? 'primary' : 'ghost'} sm" style="margin-top:10px" data-act="season" data-v="${off ? 0 : 1}">${off ? 'Start sæsonen' : 'Slå sæsonpause til'}</button></div></section>`;
}
/* Første gang de automatiske bøder kan komme, hvis sæsonen starter i dag. */
function firstFees() {
  const s = S.settings, d = dateOnly(S.today), y = d.getFullYear(), m = d.getMonth(), day = (x) => `1. ${MONTHS[x.getMonth()]}`;
  const out = [];
  if (s.late_fee_enabled) out.push(`bøden for sen betaling den ${day(new Date(y, m + 1, 1))}`);
  if (s.artig_enabled) out.push(`Artigbøden den ${day(new Date(y, m + (d.getDate() === 1 ? 1 : 2), 1))}`);
  return out.length ? `Første gang kommer ${listNames(out)}.` : 'De automatiske bøder er slået fra længere nede på siden.';
}
/* Automatiske bøder den 1. i måneden: sen betaling og Artigbøden. */
function autoFineSection(o) {
  const types = S.fine_types.filter(t => t.active || String(t.id) === String(o.typeId));
  const monthName = (m) => new Intl.DateTimeFormat('da-DK', { month: 'long', year: 'numeric' }).format(dateOnly(m));
  const doneNow = o.runs.some(r => r.month === o.month);
  return `<section class="sec"><div class="sec-h"><h2>${esc(o.title)}</h2></div>
    <form data-form="${o.form}" novalidate>
      <label class="check"><input type="checkbox" name="enabled" ${o.enabled ? 'checked' : ''}><span><b>${esc(o.label)}</b><br><span class="small muted">${esc(o.help)}</span></span></label>
      <label class="field"><span>Hvilken bøde?</span><select class="inp" name="type"><option value="">Vælg bøde</option>${types.map(t => `<option value="${esc(t.id)}" ${String(t.id) === String(o.typeId) ? 'selected' : ''}>${esc(t.title)} (${kr(t.amount)})</option>`).join('')}</select></label>
      <p class="err" hidden></p>
      <button class="btn primary block" type="submit">Gem</button>
    </form>
    ${o.runs.length ? `<div class="rows" style="margin-top:12px">${o.runs.slice(0, 6).map(r => `<div class="row" style="cursor:default"><span class="grow"><span class="t">${esc(o.runLabel(monthName(r.month)))}</span><span class="s">${r.fined ? `${plural(r.fined, 'bøde', 'bøder')} · ${kr(r.total)}` : esc(o.none)} · ${r.by_id ? `startet af ${esc(nm(r.by_id))}` : 'automatisk'} ${esc(fmtWhen(r.at))}</span></span></div>`).join('')}</div>` : ''}
    ${o.enabled && S.settings.season_paused ? '<p class="small muted" style="margin-top:12px">Sat på pause, til du starter sæsonen.</p>' : ''}
    ${o.enabled && !doneNow && !o.skip && !S.settings.season_paused ? `<p class="small muted" style="margin-top:12px">${esc(o.notYet(monthName(o.month)))} Hvis den automatiske kørsel er gået tabt, kan du give den nu.</p>
      <button class="btn ghost sm" data-act="${o.act}">${esc(o.runNow)}</button>` : ''}
  </section>`;
}
function lateFeeSection() {
  const s = S.settings;
  return autoFineSection({
    title: 'Sen betaling', form: 'late-fee', act: 'run-late-fee',
    enabled: s.late_fee_enabled, typeId: s.late_fee_type_id, runs: S.late_fee_runs || [],
    month: S.today.slice(0, 7) + '-01',
    label: 'Giv automatisk bøde den 1. i måneden',
    help: 'Alle, der skylder penge den 1. ved 1-tiden om natten, får bøden. Betalinger, der venter på kassereren, tæller som betalt.',
    runLabel: (m) => m, none: 'Ingen skyldte penge',
    notYet: (m) => `Ikke givet endnu for ${m}.`, runNow: 'Giv bøden for sen betaling nu'
  });
}
function artigSection() {
  const s = S.settings;
  const d = dateOnly(S.today.slice(0, 7) + '-01'); d.setMonth(d.getMonth() - 1);
  const last = localISO(d).slice(0, 7) + '-01';
  return autoFineSection({
    title: 'Artigbøde', form: 'artig', act: 'run-artig',
    enabled: s.artig_enabled, typeId: s.artig_type_id, runs: S.artig_runs || [],
    month: last, skip: !!s.season_start && s.season_start > last,   // sæsonen var ikke i gang hele måneden
    label: 'Giv automatisk Artigbøde den 1. i måneden',
    help: 'Alle, der ikke fik nogen bøde af en kollega i måneden før, får bøden. Afviste og annullerede bøder tæller ikke, og det gør automatiske bøder heller ikke. Det gælder kun hele måneder: Man skal have været oprettet før den 1., og sæsonen skal have været i gang fra den 1. Den gives lige efter bøden for sen betaling.',
    runLabel: (m) => `For ${m}`, none: 'Ingen skulle have den',
    notYet: (m) => `Ikke givet endnu for ${m}.`, runNow: 'Giv Artigbøden nu'
  });
}
function viewLog() {
  const ev = S.events || [];
  return `<h1 class="page-title">Log</h1><p class="lead">Hvem har godkendt, afvist, rettet og bekræftet hvad. De seneste 300 hændelser.</p>
    ${ev.length ? `<div class="rows">${ev.map(e => `<div class="row" style="cursor:default"><span class="grow"><span class="t" style="font-weight:500">${esc(e.text)}</span><span class="s">${esc(fmtWhen(e.at))}</span></span></div>`).join('')}</div>` : '<p class="empty">Intet endnu.</p>'}`;
}

/* ---------- Push-notifikationer ---------- */
const pushOK = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
/* iOS 26.1+ lægger en mørk, sløret kant over toppen af appen, når den er åbnet fra hjemmeskærmen.
   Klassen flytter topbjælkens indhold ned under den (se styles.css). */
if (isIOS() && isStandalone()) document.documentElement.classList.add('ios-app');
const pushState = { key: null, devices: 0, sub: null, checked: false, prefs: {} };
const b64ToBytes = (v) => { const p = '='.repeat((4 - v.length % 4) % 4); const b = atob((v + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)); };
async function saveSub(sub) {
  const j = sub.toJSON();
  await api('save_push_sub', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth });
}
/* Efter login: hent nøglen, og gem telefonens adresse igen, hvis den allerede har sagt ja. */
async function pushCheck() {
  if (!pushOK() || pushState.checked) return;
  pushState.checked = true;
  try {
    const info = await api('push_info');
    pushState.key = info.key; pushState.devices = info.devices; pushState.prefs = info.prefs || {};
    const reg = await navigator.serviceWorker.getRegistration();
    pushState.sub = reg ? await reg.pushManager.getSubscription() : null;
    if (pushState.sub && Notification.permission === 'granted') await saveSub(pushState.sub);
    if (!busyUI()) render(); else dirty = true;
  } catch (_) { /* notifikationer er en ekstra ting; fejl her må ikke stoppe appen */ }
}
async function pushEnable() {
  if (!pushOK()) throw new AppError(isIOS() && !isStandalone() ? 'På iPhone skal du først lægge appen på hjemmeskærmen og åbne den derfra.' : 'Din browser kan ikke vise notifikationer.');
  const perm = await Notification.requestPermission();   // skal komme først, mens trykket "gælder"
  if (perm !== 'granted') throw new AppError('Du skal tillade notifikationer. Det kan du ændre i telefonens indstillinger.');
  if (!pushState.key) { const info = await api('push_info'); pushState.key = info.key; pushState.prefs = info.prefs || {}; }
  if (!pushState.key) throw new AppError('Notifikationer er ikke helt klar endnu. Prøv igen om lidt.');
  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  const opts = { userVisibleOnly: true, applicationServerKey: b64ToBytes(pushState.key) };
  let sub = await reg.pushManager.getSubscription();
  try { if (!sub) sub = await reg.pushManager.subscribe(opts); }
  catch (e) { if (sub) await sub.unsubscribe().catch(() => {}); sub = await reg.pushManager.subscribe(opts).catch(() => null); }
  if (!sub) throw new AppError('Telefonen kunne ikke slå notifikationer til. Prøv igen om lidt.');
  await saveSub(sub);
  pushState.sub = sub; pushState.devices = Math.max(1, pushState.devices);
  store.set('tip-push', 'luk');
}
async function pushDisable() {
  let sub = pushState.sub;
  if (!sub && pushOK()) { const reg = await navigator.serviceWorker.getRegistration(); sub = reg ? await reg.pushManager.getSubscription() : null; }
  if (sub) { await api('drop_push_sub', { p_endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe().catch(() => {}); }
  pushState.sub = null;
}
const pushOn = () => pushOK() && !!pushState.sub && Notification.permission === 'granted';
function pushSection() {
  let body;
  if (!pushOK()) body = isIOS() && !isStandalone()
    ? '<p class="small">På iPhone kan du få notifikationer, når appen ligger på hjemmeskærmen, og du åbner den derfra.</p><button class="btn primary block" data-act="ios-guide">Vis mig hvordan</button>'
    : '<p class="small">Din browser kan ikke vise notifikationer. Prøv Chrome eller Safari på telefonen.</p>';
  else if (Notification.permission === 'denied') body = '<p class="small">Notifikationer er blokeret. Slå dem til for appen i telefonens indstillinger, og prøv igen.</p>';
  else if (pushOn()) body = `<p class="small">Slået til på denne telefon. Vælg, hvad du vil have besked om:</p>
    <div class="switches prefs">${pushKinds().map(([k, t, d]) => `<label class="check"><input type="checkbox" data-pref="${k}" ${pushState.prefs[k] !== false ? 'checked' : ''}><span><b>${t}</b><br><span class="small muted">${d}</span></span></label>`).join('')}</div>
    <div class="btn-row"><button class="btn ghost" data-act="push-test">Send en prøvebesked</button><button class="btn ghost" data-act="push-off">Slå fra</button></div>`;
  else body = `<p class="small">Få besked på telefonen, når du får en bøde, når nogen skriver om dine bøder, og dagen før d. 1., hvis du skylder.</p>
    <button class="btn primary block" data-act="push-on">Slå notifikationer til</button>`;
  return `<section class="sec" id="push-sec"><div class="sec-h"><h2>Notifikationer</h2></div>${body}<p class="err" hidden></p></section>`;
}
/* De slags beskeder, man kan vælge. Rollerne bestemmer, hvilke man ser. */
function pushKinds() {
  const k = [['boede', 'Bøder til dig', 'Når du får en bøde, eller en af dine bøder bliver fjernet.'],
    ['indsigelse', 'Indsigelser', `Svar på dine indsigelser og indsigelser mod bøder, du har givet.${me().can_elder ? ' Også nye indsigelser, som ældsterådet skal afgøre.' : ''}`],
    ['paamindelse', 'Påmindelse om at betale', 'Dagen før d. 1., hvis du skylder penge.'],
    ['betaling', 'Betaling tjekket', 'Når kassereren har tjekket din betaling.'],
    ['kommentar', 'Kommentarer', 'Når nogen skriver om en bøde, du har fået, givet eller kommenteret.'],
    ['naevnt', 'Når nogen nævner dig', 'Når nogen skriver @ og dit navn i en kommentar.'],
    ['reaktion', 'Reaktioner', 'Når nogen reagerer med en emoji på en bøde, du har fået eller givet.'],
    ['givet', 'Bøder du har givet', 'Når dit forslag bliver godkendt eller afvist.']];
  if (me().can_council) k.push(['forslag', 'Nye forslag', 'Forslag, som bøderådet skal godkende.']);
  if (me().is_cashier || me().is_admin) k.push(['kasse', 'Nye betalinger', 'Betalinger, som kassereren skal tjekke.']);
  k.push(['opgoerelse', 'Månedens opgørelse', 'D. 1. kl. 9: månedens bødekonge og hvad kassen fik ind.'],
    ['ugens', 'Ugens bøde', 'Mandag kl. 9: bøden med flest reaktioner i sidste uge.'],
    ['streak', 'Brudte streaks', 'Når en kollega, der har været bødefri i mindst 14 dage, får en bøde.']);
  if (me().is_admin) k.push(['fjernet', 'Slettede bøder', 'Når en anden end giveren sletter en bøde.'], ['backup', 'Backup-påmindelse', 'Når der er gået 14 dage, siden du hentede regnearket.']);
  return k;
}
function pushTip() {
  if (!pushOK() || !pushState.checked || pushOn() || Notification.permission !== 'default' || store.get('tip-push') === 'luk') return '';
  return `<div class="tip"><h3>Få besked på telefonen</h3><p class="small">Når du får en bøde, når nogen kommenterer, og dagen før d. 1., hvis du skylder.</p>
    <div class="btn-row"><button class="btn primary sm" data-act="push-on">Slå notifikationer til</button><button class="linkbtn" data-act="tip-push-close">Ikke nu</button></div></div>`;
}
/* ---------- iPhone: læg appen på hjemmeskærmen ----------
   På iPhone kan en webapp kun få notifikationer, når den ligger på hjemmeskærmen.
   Vejledningen viser trinene for den browser, man bruger, og en pil mod knappen. */
const SHARE_ICON = '<svg class="ico-share" viewBox="0 0 24 24" aria-label="Del-knappen" role="img"><path d="M12 2.5 7.8 6.7l1.4 1.4L11 6.3V15h2V6.3l1.8 1.8 1.4-1.4z"/><path d="M6 10h3v2H7v8h10v-8h-2v-2h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1z"/></svg>';
function iosInfo() {
  const ua = navigator.userAgent;
  const m = ua.match(/OS (\d+)_(\d+)/);
  const os = m ? Number(m[1]) * 100 + Number(m[2]) : 0;   // 16.4 -> 1604, 0 = ukendt (fx iPad)
  const ipad = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let browser = 'safari';
  if (/CriOS/.test(ua)) browser = 'chrome';
  else if (/FxiOS|EdgiOS|OPiOS|DuckDuckGo/.test(ua)) browser = 'andet';
  else if (/FBAN|FBAV|FB_IAB|Instagram|Snapchat|Messenger|musical_ly|TikTok|LinkedInApp|GSA\/|Line\//.test(ua) || !/Safari\//.test(ua)) browser = 'app';
  const safari26 = browser === 'safari' && Number((ua.match(/Version\/(\d+)/) || [])[1] || 0) >= 26;
  return { os, ipad, browser, safari26, old: os > 0 && os < 1604 };
}
const iosGuideWanted = () => isIOS() && !isStandalone() && !ui.iosGuideHidden && store.get('tip-ios') !== 'luk';
function iosGuideHTML() {
  const i = iosInfo();
  const li = (a) => `<ol class="steps">${a.map(x => `<li>${x}</li>`).join('')}</ol>`;
  const add = '"Føj til hjemmeskærm"';
  let steps, arrow = '', note = '';
  if (i.browser === 'app') {
    steps = `<p>Du har åbnet siden inde i en anden app. Åbn den i Safari først: tryk på <b>•••</b> eller kompasset, og vælg <b>Åbn i Safari</b>. Eller kopiér linket og sæt det ind i Safari.</p>
      <button class="btn ghost sm" data-act="copy" data-text="${esc(location.href)}">Kopiér linket</button>`;
  } else if (i.browser === 'safari') {
    steps = i.safari26 && !i.ipad
      ? li([`Tryk på <b>•••</b> nederst til højre (eller på ${SHARE_ICON}, hvis du kan se den).`, `Tryk på <b>Del</b> ${SHARE_ICON}.`, `Rul ned, og vælg ${add}.`, 'Slå <b>Åbn som webapp</b> til, og tryk <b>Tilføj</b>.'])
      : li([`Tryk på ${SHARE_ICON} ${i.ipad ? 'øverst til højre' : 'nederst på skærmen'}.`, `Rul ned, og vælg ${add}.`, 'Slå <b>Åbn som webapp</b> til, hvis du kan se den, og tryk <b>Tilføj</b>.']);
    arrow = i.ipad ? 'op hojre' : i.safari26 ? 'ned hojre' : 'ned midt';
    if (i.old) note = 'Din iPhone er for gammel til notifikationer (det kræver iOS 16.4). Du kan stadig lægge appen på hjemmeskærmen.';
  } else if (i.old) {
    steps = `<p>På din iPhone kan det kun lade sig gøre i <b>Safari</b>. Åbn linket i Safari, så viser appen dig hvordan. Opdaterer du telefonen til iOS 16.4 eller nyere, kan du også bruge ${i.browser === 'chrome' ? 'Chrome' : 'din browser'}.</p>
      <button class="btn ghost sm" data-act="copy" data-text="${esc(location.href)}">Kopiér linket</button>`;
  } else if (i.browser === 'chrome') {
    steps = li([`Tryk på ${SHARE_ICON} i adresselinjen øverst til højre. Kan du ikke se den, så tryk på <b>•••</b> og vælg <b>Del</b>.`, `Vælg ${add}.`, 'Slå <b>Åbn som webapp</b> til, hvis du kan se den, og tryk <b>Tilføj</b>.']);
    arrow = 'op hojre';
  } else {
    steps = li([`Åbn browserens menu, og vælg <b>Del</b> ${SHARE_ICON}.`, `Vælg ${add}.`, 'Slå <b>Åbn som webapp</b> til, hvis du kan se den, og tryk <b>Tilføj</b>.']) + '<p class="small muted">Det er nemmest i Safari.</p>';
  }
  return `<div class="iosg ${arrow ? 'arrow ' + arrow : ''}" role="dialog" aria-labelledby="iosg-h">
    <button class="x" data-act="ios-guide-close" aria-label="Luk">×</button>
    <h3 id="iosg-h">Læg appen på hjemmeskærmen</h3>
    <p class="small">Så åbner den som en rigtig app, og du kan få notifikationer. På iPhone virker notifikationer kun, når appen ligger på hjemmeskærmen.</p>
    ${steps}
    ${note ? `<p class="small warn-txt">${note}</p>` : ''}
    <p class="small muted">Når du åbner appen fra hjemmeskærmen, skal du måske logge ind igen.</p>
  </div>`;
}
function showIosGuide() {
  let el = document.getElementById('ios-guide');
  if (!iosGuideWanted()) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'ios-guide'; document.body.appendChild(el); }
  el.innerHTML = iosGuideHTML();
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'open') { try { location.hash = new URL(e.data.url).hash || '#hjem'; } catch (_) { /* ignorér */ } }
});

/* ---------- Profilbilleder ---------- */
async function syncAvatars() {
  try {
    const known = Object.fromEntries(Object.entries(AVATARS).map(([k, x]) => [k, x.v]));
    const r = await api('avatars', { p_known: known });
    let changed = false;
    for (const id of Object.keys(AVATARS)) if (!r.versions[id]) { delete AVATARS[id]; changed = true; }
    for (const [id, d] of Object.entries(r.data || {})) { AVATARS[id] = { v: r.versions[id], d }; changed = true; }
    if (!changed) return;
    try { localStorage.setItem('bk.av', JSON.stringify(AVATARS)); } catch (_) { /* fuld hukommelse: billederne hentes igen næste gang */ }
    if (!busyUI()) render(); else dirty = true;
    if (ui.sheetKind === 'profile') sheetProfile();
  } catch (_) { /* billeder er en ekstra ting */ }
}
/* Profilbillede: man vælger selv udsnittet i en cirkel (træk for at flytte, knib eller brug skyderen for at zoome). */
async function loadImage(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) throw new AppError('Vælg et billede.');
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new AppError('Billedet kunne ikke åbnes. Prøv et andet.')); i.src = url; });
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
}
const CROP_S = 280;   // størrelsen på udsnits-feltet i punkter
let crop = null;
function cropClamp() {
  const c = crop, w = c.img.naturalWidth * c.scale, h = c.img.naturalHeight * c.scale;
  c.x = Math.min(0, Math.max(CROP_S - w, c.x)); c.y = Math.min(0, Math.max(CROP_S - h, c.y));
}
function cropZoom(scale, cx = CROP_S / 2, cy = CROP_S / 2) {
  const c = crop, s = Math.min(c.min * 5, Math.max(c.min, scale));
  c.x = cx - (cx - c.x) * s / c.scale; c.y = cy - (cy - c.y) * s / c.scale; c.scale = s;
  cropClamp(); cropDraw();
  const r = $('#crop-zoom'); if (r) r.value = String(Math.round(100 * Math.log(c.scale / c.min) / Math.log(5)));
}
function cropDraw() {
  const cv = $('#crop-cv'); if (!cv || !crop) return;
  const d = window.devicePixelRatio || 1, g = cv.getContext('2d');
  if (cv.width !== CROP_S * d) { cv.width = CROP_S * d; cv.height = CROP_S * d; }
  g.setTransform(d, 0, 0, d, 0, 0); g.fillStyle = '#fff'; g.fillRect(0, 0, CROP_S, CROP_S);
  g.drawImage(crop.img, crop.x, crop.y, crop.img.naturalWidth * crop.scale, crop.img.naturalHeight * crop.scale);
}
function cropData() {
  const c = crop, N = 192, out = document.createElement('canvas'); out.width = N; out.height = N;
  const g = out.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, N, N);
  g.drawImage(c.img, -c.x / c.scale, -c.y / c.scale, CROP_S / c.scale, CROP_S / c.scale, 0, 0, N, N);
  for (const q of [0.82, 0.7, 0.55]) { const d = out.toDataURL('image/jpeg', q); if (d.length <= 58000) return d; }
  throw new AppError('Billedet er for stort. Prøv et andet.');
}
function sheetCrop(img) {
  const min = CROP_S / Math.min(img.naturalWidth, img.naturalHeight);
  crop = { img, min, scale: min, x: (CROP_S - img.naturalWidth * min) / 2, y: (CROP_S - img.naturalHeight * min) / 2 };
  openSheet('crop', 'Vælg udsnit', `<p class="lead">Træk i billedet for at flytte det, og zoom med to fingre eller skyderen. Det, der er inden for cirklen, bliver dit profilbillede.</p>
    <div class="crop-stage" id="crop-stage"><canvas id="crop-cv" style="width:${CROP_S}px;height:${CROP_S}px"></canvas><span class="crop-ring" aria-hidden="true"></span></div>
    <label class="field crop-zoom"><span>Zoom</span><input type="range" id="crop-zoom" min="0" max="100" value="0" aria-label="Zoom"></label>
    <p class="err" hidden></p>
    <div class="btn-row"><button class="btn primary" data-act="crop-save">Brug billedet</button><button class="btn ghost" data-act="crop-cancel">Annullér</button></div>`);
  cropDraw();
  const stage = $('#crop-stage'), pts = new Map();
  let last = null;
  const pos = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  stage.addEventListener('pointerdown', (e) => { stage.setPointerCapture(e.pointerId); pts.set(e.pointerId, pos(e)); last = null; e.preventDefault(); });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId), now = pos(e); pts.set(e.pointerId, now);
    if (pts.size === 1) { crop.x += now[0] - prev[0]; crop.y += now[1] - prev[1]; cropClamp(); cropDraw(); }
    else if (pts.size === 2) {
      const [a, b] = [...pts.values()], dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (last) cropZoom(crop.scale * dist / last, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      last = dist;
    }
  });
  const up = (e) => { pts.delete(e.pointerId); last = null; };
  stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = pos(e); cropZoom(crop.scale * (e.deltaY < 0 ? 1.08 : 1 / 1.08), x, y); }, { passive: false });
  $('#crop-zoom').addEventListener('input', (e) => cropZoom(crop.min * Math.pow(5, Number(e.target.value) / 100)));
}
async function saveAvatar(data) {
  await api('save_avatar', { p_data: data });
  if (data) AVATARS[me().id] = { v: 'lokal', d: data }; else delete AVATARS[me().id];
  await syncAvatars();
  render(); sheetProfile();
}
function avatarSection() {
  const has = !!avSrc(me().id);
  return `<section class="sec" id="av-sec"><div class="av-edit">${avatar(me().id, me().name, 'av huge')}
    <div class="btn-col"><label class="btn ghost sm file-btn">${has ? 'Skift billede' : 'Vælg profilbillede'}<input type="file" accept="image/*" data-avatar hidden></label>
    ${has ? '<button class="linkbtn" data-act="avatar-del">Fjern billede</button>' : ''}</div></div><p class="err" hidden></p></section>`;
}

/* ---------- Ark (dialoger) ---------- */
let lastFocus = null;
function openSheet(kind, title, body) {
  if (!sheetEl.contains(document.activeElement)) lastFocus = document.activeElement;
  if (ui.sheetKind === 'paid') store.set('mobilepay', '');   // svaret: spørg ikke igen
  ui.sheetKind = kind;
  sheetEl.innerHTML = `<div class="sheet-bg" data-act="close-sheet"></div><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
    <div class="sheet-head"><h2 id="sheet-title">${esc(title)}</h2><button class="x" data-act="close-sheet" aria-label="Luk">×</button></div><div class="sheet-body">${body}</div></div>`;
  sheetEl.hidden = false;
  document.body.classList.add('noscroll');
  fitNumbers(sheetEl);
  playStamps(sheetEl);
  const first = $('.sheet-body input:not([type=hidden]), .sheet-body textarea, .sheet-body select', sheetEl);
  if (first && !first.readOnly && window.matchMedia('(pointer:fine)').matches) first.focus(); else $('.x', sheetEl).focus();
}
function closeSheet(silent) {
  if (sheetEl.hidden) return;
  if (ui.sheetKind === 'paid') store.set('mobilepay', '');
  sheetEl.hidden = true; sheetEl.innerHTML = ''; ui.sheetKind = '';
  document.body.classList.remove('noscroll');
  if (!silent && dirty) render();
  if (!silent) celebrate();
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
const sheetErr = (msg) => { const el = $('.sheet .err', sheetEl); if (el) { el.textContent = msg; el.hidden = !msg; } else toast(msg, 'err'); };

function sheetPay(f) {
  const s = S.settings;
  const open = myOpen();
  const amount = f ? fineToPay(f) : open;
  const msgAll = `${s.pay_note || 'Bøde'} – ${me().name}`;
  const msgText = f ? `${msgAll} – ${f.title}` : msgAll;
  const title = f ? `Betal ${f.title}` : 'Betal din bøde';
  if (!s.box && !s.link) {
    return openSheet('pay', title, `<p class="lead">Kassereren har ikke lagt MobilePay Box ind endnu. Spørg kassereren, eller betal kontant til kassereren, som så registrerer det.</p>`);
  }
  const more = f && open > amount ? `<div class="pay-choice"><div class="seg" role="radiogroup" aria-label="Hvor meget vil du betale?">
      <button type="button" class="on" role="radio" aria-checked="true" data-act="pay-amt" data-v="${amount}" data-msg="${esc(msgText)}">Denne bøde<br><b>${kr(amount)}</b></button>
      <button type="button" role="radio" aria-checked="false" data-act="pay-amt" data-v="${open}" data-msg="${esc(msgAll)}">Alt du skylder<br><b>${kr(open)}</b></button></div>
      <p class="small muted">Pengene bliver sat på dine ældste bøder først.</p></div>` : '';
  openSheet('pay', title, `${more}
    <div class="paybox"><p>MobilePay Box</p>${s.box ? `<p class="boxnr">${esc(s.box)}</p>` : ''}
      <div class="btn-row" style="justify-content:center">${s.link && /^https:\/\//.test(s.link) ? `<a class="btn dark" href="${esc(s.link)}" target="_blank" rel="noopener" data-act="open-mobilepay">Åbn MobilePay</a>` : ''}${s.box ? `<button class="btn ghost" data-act="copy" data-text="${esc(s.box)}">Kopiér nummer</button>` : ''}</div></div>
    <ol class="steps"><li>${s.link ? 'Tryk "Åbn MobilePay", eller åbn' : 'Åbn'} MobilePay, vælg <b>Box</b> og søg efter <b>${esc(s.box || 'boxen')}</b>.</li>
      <li>Betal <b id="pay-amt">${kr(amount)}</b> og skriv <b id="pay-msg">${esc(msgText)}</b> i beskeden.</li>
      <li>Kom tilbage hertil og tryk "Jeg har betalt". Kassereren bekræfter, når pengene er kommet.</li></ol>
    <form data-form="report-pay" novalidate><label class="field"><span>Beløb du har betalt</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${amount || ''}"></label>
      <p class="err" hidden></p><button class="btn primary block" type="submit">Jeg har betalt</button></form>`);
}
/* Når man trykker "Åbn MobilePay", husker telefonen beløbet. Kommer man tilbage inden for en halv time,
   spørger appen, om man har betalt, så man ikke glemmer at melde det. */
function askPaid() {
  if (!session || !S || document.visibilityState !== 'visible' || (!sheetEl.hidden && ui.sheetKind !== 'pay')) return;
  let x = null; try { x = JSON.parse(store.get('mobilepay') || 'null'); } catch (_) { /* ignorér */ }
  if (!x || Date.now() - x.at < 2000) return;
  if (x.user !== me().id || Date.now() - x.at > 30 * 60000) return store.set('mobilepay', '');
  openSheet('paid', `Har du betalt ${kr(x.amount)}?`, `<p class="lead">Så får kassereren besked og bekræfter, når pengene er kommet.</p>
    <p class="err" hidden></p><button class="btn primary block" data-act="paid-yes" data-v="${esc(x.amount)}">Ja, jeg har betalt</button>
    <div class="btn-row"><button class="btn ghost" data-act="close-sheet">Nej, ikke endnu</button><button class="btn ghost" data-act="pay">Et andet beløb</button></div>`);
}
function sheetDecide(f, ok) {
  const std = f.base_amount * f.quantity, own = f.recipient_id === me().id;
  openSheet('decide', ok ? 'Godkend bøden' : 'Afvis bøden', `${fineCard(f, { actions: false })}
    <form data-form="decide" data-id="${esc(f.id)}" data-ok="${ok ? 1 : 0}" novalidate style="margin-top:16px">
      ${ok ? `<label class="field"><span>Beløb i kr.</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${esc(f.amount)}"><small>Foreslået: ${kr(f.amount)}${f.amount !== std ? ` (standard ${kr(std)})` : ''}. ${own ? 'Bøden er til dig selv, så du kan ikke sætte beløbet ned.' : 'Ret fx til det dobbelte, hvis det er gentaget.'}</small></label>` : ''}
      <label class="field"><span>${ok ? 'Note (valgfri)' : 'Hvorfor afviser du?'}</span><textarea class="inp" name="note" maxlength="300" placeholder="${ok ? 'Fx: Tredje gang i denne måned' : 'Fx: Mødet var aflyst'}"></textarea>${ok ? '' : '<small>Kan ses af alle på bøden og i administratorens oversigt over fjernede bøder.</small>'}</label>
      <p class="err" hidden></p>
      <button class="btn ${ok ? 'ok' : 'danger'} block" type="submit">${ok ? 'Godkend' : 'Afvis'}</button></form>`);
}
/* @nævn: "@Fulde Navn", eller "@Fornavn", hvis ingen andre aktive har det fornavn (som på serveren). */
function mentionLabels() {
  const act = activePeople(), first = (n) => n.split(' ')[0], cnt = new Map();
  act.forEach(p => cnt.set(lc(first(p.name)), (cnt.get(lc(first(p.name))) || 0) + 1));
  const l = [];
  act.forEach(p => { l.push([p.name, p.id]); if (first(p.name) !== p.name && cnt.get(lc(first(p.name))) === 1) l.push([first(p.name), p.id]); });
  return l.sort((a, b) => b[0].length - a[0].length);
}
function withMentions(text) {
  const s = String(text || '');
  if (!s.includes('@')) return esc(s);
  const labels = mentionLabels();
  let out = '', i = 0, last = 0;
  while ((i = s.indexOf('@', i)) !== -1) {
    const rest = lc(s.slice(i + 1));
    const hit = labels.find(([n]) => rest.startsWith(lc(n)) && !/[\p{L}\p{N}]/u.test(rest.charAt(n.length)));
    if (hit) {
      out += esc(s.slice(last, i)) + `<b class="ment${hit[1] === me().id ? ' me' : ''}">@${esc(s.substr(i + 1, hit[0].length))}</b>`;
      i += hit[0].length + 1; last = i;
    } else i++;
  }
  return out + esc(s.slice(last));
}
/* Forslag mens man skriver: "@" + begyndelsen af et navn lige før markøren. */
function mentionQuery(ta) {
  const before = ta.value.slice(0, ta.selectionStart || 0);
  const m = before.match(/(^|\s)@([\p{L}\p{N}\- ]{0,25})$/u);
  return m ? { q: m[2], start: before.length - m[2].length - 1 } : null;
}
function mentionSuggest(ta) {
  const list = ta.parentElement && $('.ment-list', ta.parentElement);
  if (!list) return;
  const m = mentionQuery(ta), q = m ? lc(m.q) : null;
  const hits = m ? activePeople().filter(p => p.id !== me().id && (lc(p.name).startsWith(q) || lc(p.name).split(' ').some(w => w.startsWith(q)))).slice(0, 5) : [];
  list.hidden = !hits.length;
  list.innerHTML = hits.map(p => `<button type="button" class="ment-opt" role="option" data-act="mention" data-id="${esc(p.id)}">${avatar(p.id, p.name, 'av sm')}<span>${esc(p.name)}</span></button>`).join('');
}
function pickMention(el) {
  const form = el.closest('form'), ta = form && $('textarea', form), p = P.get(el.dataset.id);
  if (!ta || !p) return;
  const m = mentionQuery(ta) || { start: ta.selectionStart || ta.value.length, q: '' };
  const end = m.start + 1 + m.q.length, ins = '@' + p.name + ' ';
  ta.value = ta.value.slice(0, m.start) + ins + ta.value.slice(end);
  const pos = m.start + ins.length;
  ta.focus(); ta.setSelectionRange(pos, pos);
  mentionSuggest(ta);
}
/* Bøden i stort: knapper, reaktioner og kommentarer. */
function sheetFine(f, focus) {
  ui.sheetFine = f.id;
  const id = String(f.id), rx = RX.get(id) || [], cm = CM.get(id) || [];
  const mine = new Set(rx.filter(r => r.user_id === me().id).map(r => r.emoji));   // man kan give flere emojis
  const who = EMOJI.map(e => [e, rx.filter(r => r.emoji === e).map(r => nm(r.user_id))]).filter(([, l]) => l.length);
  const keep = focus === 'keep' ? ($('.sheet', sheetEl) || {}).scrollTop : null;
  openSheet('fine', f.title, `${fineCard(f, { inSheet: true })}
    <section class="sec"><h3 class="mini-h">Reaktioner</h3>
      <div class="rx-pick" role="group" aria-label="Reagér på bøden">${EMOJI.map(e => { const c = rx.filter(r => r.emoji === e).length; return `<button class="rx big${mine.has(e) ? ' on' : ''}" data-act="react" data-id="${esc(f.id)}" data-e="${e}" aria-pressed="${mine.has(e)}">${e}${c ? ` <b>${c}</b>` : ''}</button>`; }).join('')}</div>
      ${who.length ? `<p class="small muted" style="margin-top:8px">${who.map(([e, l]) => `${e} ${esc(l.join(', '))}`).join(' · ')}</p>` : ''}</section>
    <section class="sec" id="cmts"><h3 class="mini-h">Kommentarer${cm.length ? ` (${cm.length})` : ''}</h3>
      ${cm.length ? `<div class="cmts">${cm.map(c => `<div class="cmt">${avatar(c.user_id)}<div class="grow"><p class="cmt-h"><b>${esc(nm(c.user_id))}</b> <span class="muted">${esc(fmtWhen(c.created_at))}</span></p><p class="cmt-b">${withMentions(c.body)}</p></div>${c.user_id === me().id || me().is_admin ? `<button class="linkbtn small" data-act="hide-comment" data-id="${esc(c.id)}" data-f="${esc(f.id)}">Fjern</button>` : ''}</div>`).join('')}</div>` : '<p class="muted small">Ingen kommentarer endnu.</p>'}
      <form data-form="comment" data-id="${esc(f.id)}" class="cmt-form" novalidate><div class="cmt-box"><textarea name="body" maxlength="500" rows="2" placeholder="Skriv en kommentar. Skriv @ for at nævne nogen" aria-label="Skriv en kommentar" data-mention></textarea><div class="ment-list" role="listbox" aria-label="Nævn en kollega" hidden></div><button class="btn primary sm" type="submit">Send</button></div><p class="err" hidden></p></form></section>`);
  const box = $('.sheet', sheetEl);
  if (keep != null && box) box.scrollTop = keep;
  if (focus === 'comment' || focus === 'end') { const c = $('#cmts', sheetEl); if (c) c.scrollIntoView({ block: focus === 'end' ? 'end' : 'start' }); }
}
async function refreshFine(fid, focus) {
  while (loading) await new Promise(r => setTimeout(r, 80));
  await load({ quiet: true });
  const f = findFine(fid);
  if (f && ui.sheetKind === 'fine') sheetFine(f, focus);
}
/* Tryk på en emoji: giv den, eller fjern den igen. Man kan give flere forskellige. */
function setMyReaction(fid, e) {
  const list = S.reactions || (S.reactions = []);
  const i = list.findIndex(r => String(r.fine_id) === String(fid) && r.user_id === me().id && r.emoji === e);
  if (i >= 0) list.splice(i, 1); else list.push({ fine_id: Number(fid), user_id: me().id, emoji: e });
  index();
}
function sheetEditFine(f) {
  const approved = f.status === 'approved', paid = f.paid_amount || 0;
  openSheet('edit-fine', 'Ret bøden', `${fineCard(f, { actions: false })}
    <form data-form="edit-fine" data-id="${esc(f.id)}" novalidate style="margin-top:14px">
      <div class="grid2">
        <label class="field"><span>Antal</span><input class="inp" name="qty" type="number" inputmode="numeric" min="1" max="999" value="${esc(f.quantity)}" data-edit-qty data-base="${esc(f.base_amount)}"></label>
        <label class="field"><span>Beløb i alt (kr.)</span><input class="inp" name="amount" type="number" inputmode="numeric" min="1" max="10000" value="${esc(f.amount)}"></label>
      </div>
      <p class="small muted" style="margin:-4px 0 12px">${kr(f.base_amount)} pr. stk. Beløbet følger antallet, men du kan skrive et andet.</p>
      <label class="field"><span>Hvad skete der? <span class="muted">(valgfrit)</span></span><textarea class="inp" name="reason" maxlength="500" rows="3">${esc(f.reason || '')}</textarea></label>
      <label class="field"><span>Hvornår?</span><input class="inp" type="date" name="date" value="${esc(f.happened_on || '')}" max="${esc(S.today)}"></label>
      ${approved ? `<p class="small muted">Bøden er godkendt. ${esc(nm(f.recipient_id))} får besked, hvis beløbet ændres.${paid ? ` Der er betalt ${kr(paid)}. Sætter du beløbet lavere, bliver resten til penge til gode.` : ''}</p>` : ''}
      <p class="err" hidden></p>
      <div class="btn-row"><button class="btn primary" type="submit">Gem</button><button class="btn ghost" type="button" data-act="close-sheet">Annullér</button></div>
    </form>`);
}
function sheetObject(f) {
  const giver = f.proposer_id && f.proposer_id !== f.recipient_id ? nm(f.proposer_id) : '';
  openSheet('object', 'Gør indsigelse', `${fineCard(f, { actions: false })}
    <p class="lead" style="margin-top:14px">Mener du, at bøden er forkert? Skriv hvorfor. Ældsterådet afgør det${giver ? `, men ikke ${esc(giver)}, som gav bøden` : ''}. Mens de kigger på den, skal du ikke betale den, og den tæller ikke med i bøden for sen betaling.</p>
    <div class="tip warn"><h3>Taber du, bliver bøden dobbelt</h3><p>Får du medhold, bliver bøden slettet. Får du ikke medhold, skal du betale <b>${kr(Math.min(f.amount * 2, DOUBLE_MAX))}</b> i stedet for ${kr(f.amount)}. Du kan kun gøre indsigelse én gang.</p></div>
    <form data-form="object" data-id="${esc(f.id)}" novalidate><label class="field"><span>Hvorfor er bøden forkert?</span><textarea class="inp" name="reason" maxlength="500" placeholder="Fx: Jeg havde fri den dag"></textarea></label>
      <p class="err" hidden></p><button class="btn primary block" type="submit">Send indsigelse</button></form>`);
}
function sheetJudge(f, ok) {
  const o = objOf(f);
  openSheet('judge', ok ? 'Giv medhold' : 'Afvis indsigelsen', `${fineCard(f, { actions: false })}
    <p class="lead" style="margin-top:14px">${ok ? `Bøden bliver slettet. Har ${esc(nm(o.user_id))} betalt noget af den, bliver det til penge til gode.` : `Bøden bliver dobbelt så dyr: <b>${kr(Math.min(f.amount * 2, DOUBLE_MAX))}</b> i stedet for ${kr(f.amount)}.`}</p>
    <form data-form="judge" data-id="${esc(f.id)}" data-ok="${ok ? 1 : 0}" novalidate><label class="field"><span>Hvorfor?</span><textarea class="inp" name="note" maxlength="300" placeholder="${ok ? 'Fx: Det passer, han havde fri' : 'Fx: Radioen lå i skabet'}"></textarea><small>${esc(nm(o.user_id))} og alle andre kan se svaret på bøden.</small></label>
      <p class="err" hidden></p><button class="btn ${ok ? 'ok' : 'danger'} block" type="submit">${ok ? 'Giv medhold og slet bøden' : 'Afvis og fordobl bøden'}</button></form>`);
}
function sheetAnnul(f) {
  openSheet('annul', 'Annullér bøden', `<p class="lead">Brug det, hvis bøden var en fejl. Den tæller så ikke længere med, og betalte penge bliver til penge til gode.</p>
    <form data-form="annul" data-id="${esc(f.id)}" novalidate><label class="field"><span>Hvorfor?</span><textarea class="inp" name="note" maxlength="300" required></textarea></label>
    <p class="err" hidden></p><button class="btn danger block" type="submit">Annullér ${esc(f.title)}</button></form>`);
}
function sheetHandlePay(x) {
  const p = P.get(x.user_id) || {};
  openSheet('handle-pay', 'Tjek betaling', `<p class="lead"><b>${esc(nm(x.user_id))}</b> har meldt, at de har betalt <b>${kr(x.amount)}</b> ${esc(fmtWhen(x.created_at))}.${x.note ? ` Besked: ${esc(x.note)}` : ''}</p>
    <p class="small muted" style="margin-bottom:14px">Skylder i alt ${kr(p.balance)} før denne betaling.</p>
    <form data-form="handle-pay" data-id="${esc(x.id)}" novalidate>
      <label class="field"><span>Modtaget beløb i kr.</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${esc(x.amount)}"><small>Ret beløbet, hvis der er kommet et andet beløb ind.</small></label>
      <label class="field"><span>Note (valgfri)</span><input class="inp" name="note" maxlength="300"></label>
      <p class="err" hidden></p>
      <div class="btn-row"><button class="btn ok" type="submit" data-ok="1">Modtaget</button><button class="btn danger" type="submit" data-ok="0">Ikke modtaget</button></div></form>`);
}
function sheetRegisterPay(userId) {
  const people = S.people.filter(p => p.active || p.balance);
  openSheet('register-pay', 'Registrér en betaling', `<p class="lead">Til kontanter, eller hvis nogen har betalt uden at melde det i appen. Betalingen tæller med det samme.</p>
    <form data-form="register-pay" novalidate>
      <label class="field"><span>Hvem har betalt?</span><select class="inp" name="user"><option value="">Vælg person</option>${people.map(p => `<option value="${esc(p.id)}" ${p.id === userId ? 'selected' : ''}>${esc(p.name)}${p.balance > 0 ? ` (skylder ${kr(p.balance)})` : ''}</option>`).join('')}</select></label>
      <label class="field"><span>Beløb i kr.</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${userId && P.get(userId) && P.get(userId).balance > 0 ? esc(P.get(userId).balance) : ''}"></label>
      <div class="field"><span class="field-l">Hvordan?</span><div class="seg" role="radiogroup">${Object.entries(METHOD).map(([k, l], i) => `<button type="button" class="${i === 1 ? 'on' : ''}" data-act="seg" data-name="method" data-v="${k}">${l}</button>`).join('')}</div><input type="hidden" name="method" value="kontant"></div>
      <label class="field"><span>Note (valgfri)</span><input class="inp" name="note" maxlength="300"></label>
      <p class="err" hidden></p><button class="btn primary block" type="submit">Registrér</button></form>`);
}
function sheetCancelPay(x) {
  openSheet('cancel-pay', 'Fortryd betaling', `<p class="lead">${esc(nm(x.user_id))} · ${kr(x.amount)} · ${esc(fmtWhen(x.created_at))}. Betalingen tæller så ikke længere med.</p>
    <form data-form="cancel-pay" data-id="${esc(x.id)}" novalidate><label class="field"><span>Hvorfor?</span><input class="inp" name="note" maxlength="300" required></label>
    <p class="err" hidden></p><button class="btn danger block" type="submit">Fortryd betalingen</button></form>`);
}
function sheetPerson(id) {
  const p = P.get(id); if (!p) return;
  const fines = S.fines.filter(f => f.recipient_id === id);
  const pays = S.payments.filter(x => x.user_id === id);
  const isMe = id === me().id;
  const areas = (S.areas || []);
  let admin = '';
  if (me().is_admin) {
    admin = `<section class="sec"><div class="sec-h"><h2>Administration</h2></div>
      <form data-form="roles" data-id="${esc(id)}" novalidate><div class="switches">
        <label class="check"><input type="checkbox" name="council" ${p.is_council ? 'checked' : ''}><span><b>Bøderåd</b><br><span class="small muted">Kan godkende og afvise bøder.</span></span></label>
        <label class="check"><input type="checkbox" name="elder" ${p.is_elder ? 'checked' : ''}><span><b>Ældsteråd</b><br><span class="small muted">Afgør indsigelser mod bøder.</span></span></label>
        <label class="check"><input type="checkbox" name="cashier" ${p.is_cashier ? 'checked' : ''}><span><b>Kasserer</b><br><span class="small muted">Bekræfter betalinger og registrerer kontanter.</span></span></label>
        <label class="check"><input type="checkbox" name="admin" ${p.is_admin ? 'checked' : ''}><span><b>Administrator</b><br><span class="small muted">Har alle rettigheder, også brugere og bødeliste.</span></span></label></div>
        <label class="field"><span>Område</span><select class="inp" name="area"><option value="">Intet område</option>${areas.map(a => `<option value="${esc(a.id)}" ${String(a.id) === String(p.area_id) ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
        <label class="field"><span>Navn</span><input class="inp" name="name" value="${esc(p.name)}" maxlength="40"></label>
        <p class="err" hidden></p><button class="btn primary block" type="submit">Gem ændringer</button></form>
      ${isMe ? '' : `<div class="btn-row"><button class="btn ghost" data-act="reset-pw" data-id="${esc(id)}">Lav ny midlertidig kode</button>
        <button class="btn danger" data-act="set-active" data-id="${esc(id)}" data-v="${p.active ? 0 : 1}">${p.active ? 'Deaktivér' : 'Genaktivér'}</button></div>`}
      ${p.email ? `<p class="small muted" style="margin-top:10px">E-mail: ${esc(p.email)}</p>` : ''}</section>`;
  }
  if (me().is_admin && !isMe && avSrc(id)) admin += `<div class="btn-row"><button class="btn ghost sm" data-act="avatar-clear" data-id="${esc(id)}">Fjern profilbillede</button></div>`;
  openSheet('person', p.name, `<div class="who-head">${avatar(id, p.name, 'av huge')}<div><p class="muted">${areaDot(p.area_id)}${[areaName(p.area_id), p.active ? '' : 'Deaktiveret'].filter(Boolean).map(esc).join(' · ')}</p><p>${roleTags(p)}</p>${p.active ? streakLine(id) : ''}</div></div>${p.active ? streakBroken(id) : ''}
    <div class="stats" style="margin-top:12px"><div class="stat"><span>${p.balance < 0 ? 'Til gode' : 'Skylder'}</span><b>${kr(Math.abs(p.balance || 0))}</b></div><div class="stat"><span>Betalt i alt</span><b>${kr(p.paid)}</b></div><div class="stat"><span>Bøder i alt</span><b>${kr(p.fined)}</b></div></div>
    ${p.active && (!isMe || S.settings.allow_self_fine) ? `<button class="btn primary block give-p" data-act="give-person" data-id="${esc(id)}">${isMe ? 'Giv dig selv en bøde' : `Giv ${esc(p.name.split(' ')[0])} en bøde`}</button>` : ''}
    ${me().can_cash ? `<button class="btn ${p.active && (!isMe || S.settings.allow_self_fine) ? 'ghost' : 'primary'} block" data-act="register-pay" data-id="${esc(id)}">Registrér en betaling fra ${isMe ? 'dig selv' : esc(p.name.split(' ')[0])}</button>` : ''}
    ${trophySection(id)}
    ${admin}
    ${fineHistory(id, fines)}
    ${pays.length ? `<section class="sec"><div class="sec-h"><h2>Betalinger</h2></div><div class="rows">${pays.map(x => payRow(x, false).replace('</div>', '') + (me().can_cash && x.status === 'confirmed' ? `<button class="btn ghost sm" data-act="cancel-pay" data-id="${esc(x.id)}">Fortryd</button>` : '') + '</div>').join('')}</div></section>` : ''}`);
}
/* Trofæer (Tims ønske): regnes ud fra alle godkendte bøder og vises kun på en persons side. */
function topBy(list, keyFn, valFn = () => 1, min = 1) {
  const m = new Map();
  for (const x of list) { const k = keyFn(x); if (k) m.set(k, (m.get(k) || 0) + valFn(x)); }
  let best = 0; for (const v of m.values()) best = Math.max(best, v);
  if (best < min) return { ids: [], best: 0 };
  return { ids: [...m.entries()].filter(([, v]) => v === best).map(([k]) => k), best, m };
}
function trophies(id) {
  const ok = S.fines.filter(f => f.status === 'approved'), out = [];
  const add = (icon, title, text) => out.push({ icon, title, text });
  const colleague = ok.filter(f => f.proposer_id);
  // Flest af en bestemt bøde (mindst 2 gange, delt ved lige)
  const byType = new Map();
  for (const f of colleague) { const k = f.title; if (!byType.has(k)) byType.set(k, []); byType.get(k).push(f); }
  for (const [title, list] of byType) {
    const t = topBy(list, f => f.recipient_id, () => 1, 2);
    if (t.ids.includes(id)) add('🎯', `${title}-mester`, `Har fået "${title}" flest gange: ${t.best} gange${t.ids.length > 1 ? ' (delt)' : ''}.`);
  }
  const king = kingsOf(ok)[0];
  if (king && king.k === id) add('👑', 'Bødekonge gennem tiden', `Flest bøder i alt: ${king.n} (${kr(king.sum)})`);
  const big = ok.slice().sort((a, b) => b.amount - a.amount)[0];
  if (big && big.recipient_id === id) add('💸', 'Største enkeltbøde', `${big.title} til ${kr(big.amount)}`);
  const first = ok.filter(f => f.proposer_id).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
  if (first && first.recipient_id === id) add('🥇', 'Første offer', `Fik den allerførste bøde i bødekassen: ${first.title}.`);
  const judge = topBy(colleague.filter(f => f.proposer_id !== f.recipient_id), f => f.proposer_id, () => 1, 3);
  if (judge.ids.includes(id)) add('🔨', 'Den strenge dommer', `Har givet flest bøder til andre: ${judge.best}.`);
  const self = topBy(colleague.filter(f => f.proposer_id === f.recipient_id), f => f.recipient_id, () => 1, 1);
  if (self.ids.includes(id)) add('🙈', 'Ærlig sjæl', `Har givet sig selv flest bøder: ${self.best}.`);
  const rx = topBy(ok, f => f.recipient_id, f => (RX.get(String(f.id)) || []).length, 3);
  if (rx.ids.includes(id)) add('🎭', 'Publikumsfavorit', `Flest reaktioner på sine bøder: ${rx.best}.`);
  const talk = topBy(S.comments || [], c => c.user_id, () => 1, 3);
  if (talk.ids.includes(id)) add('💬', 'Mest snakkesalig', `Har skrevet flest kommentarer: ${talk.best}.`);
  // Månedens bødekonge i tidligere måneder, og ugens bøde i tidligere uger
  const now = new Date(), months = new Map();
  for (const f of ok) { const d = new Date(f.created_at); if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) continue;
    const key = `${d.getFullYear()}-${d.getMonth()}`; if (!months.has(key)) months.set(key, []); months.get(key).push(f); }
  const monthWins = [...months.values()].filter(list => kingsOf(list)[0].k === id).length;
  if (monthWins) add('🏆', 'Månedens bødekonge', monthWins === 1 ? 'Har vundet én måned.' : `Har vundet ${monthWins} måneder.`);
  if (ok.length) {
    const firstWeek = weekStart(new Date(Math.min(...ok.map(f => Date.parse(f.created_at))))), thisWeek = weekStart();
    let weekWins = 0;
    for (const w = new Date(firstWeek); w < thisWeek; w.setDate(w.getDate() + 7)) { const t = weekTop(new Date(w)); if (t && t.f.recipient_id === id) weekWins++; }
    if (weekWins) add('🏅', 'Ugens bøde', weekWins === 1 ? 'Har haft ugens bøde én gang.' : `Har haft ugens bøde ${weekWins} gange.`);
  }
  const objs = [...O.values()].filter(o => o.user_id === id);
  if (objs.some(o => o.status === 'accepted')) add('⚖️', 'Frikendt', 'Har vundet en indsigelse.');
  if (objs.some(o => o.status === 'rejected')) add('🤡', 'Dobbelt op', 'Tabte en indsigelse og fik bøden fordoblet.');
  if (S.settings.artig_type_id && ok.some(f => f.recipient_id === id && !f.proposer_id && String(f.fine_type_id) === String(S.settings.artig_type_id))) add('😇', 'Artig', 'Har fået Artigbøden for en måned uden bøder.');
  return out;
}
function trophySection(id) {
  const t = trophies(id);
  return `<section class="sec"><div class="sec-h"><h2>Trofæer${t.length ? ` (${t.length})` : ''}</h2></div>
    ${t.length ? `<div class="trophies">${t.map(x => `<div class="trophy-c"><span class="ti" aria-hidden="true">${x.icon}</span><span class="grow"><b>${esc(x.title)}</b><span>${esc(x.text)}</span></span></div>`).join('')}</div>`
      : '<p class="empty">Ingen trofæer endnu.</p>'}</section>`;
}
/* Bødehistorik for én person: nøgletal, værste måned og bøderne måned for måned. */
function fineHistory(id, fines) {
  const ok = fines.filter(f => f.status === 'approved');
  const monthKey = (f) => { const d = new Date(f.created_at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const monthName = (k) => { const [y, m] = k.split('-'); return `${MONTHS[Number(m) - 1]} ${y}`; };
  const byMonth = tally(ok, monthKey);
  const worst = byMonth[0];
  const fav = tally(ok, f => f.title).sort((a, b) => (b.n - a.n) || (b.sum - a.sum))[0];
  const given = S.fines.filter(f => f.proposer_id === id && f.recipient_id !== id && f.status === 'approved');
  const facts = [
    ['Godkendte bøder', `${ok.length}`],
    ['Værste måned', worst ? `${cap(monthName(worst.k))}<small>${kr(worst.sum)}</small>` : 'Ingen endnu'],
    ['Oftest', fav ? `${esc(fav.k)}<small>${fav.n} ${fav.n === 1 ? 'gang' : 'gange'}</small>` : 'Ingen endnu'],
    ['Har givet', `${nBoeder(given.length)}<small>${kr(given.reduce((t, f) => t + f.amount, 0))}</small>`]];
  const groups = new Map();
  for (const f of fines) { const k = monthKey(f); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
  const keys = [...groups.keys()].sort().reverse();
  return `<section class="sec"><div class="sec-h"><h2>Bødehistorik</h2></div>
    <div class="facts">${facts.map(([l, v]) => `<div class="fact"><span>${l}</span><b>${v}</b></div>`).join('')}</div>
    ${keys.length ? keys.map(k => { const list = groups.get(k), sum = list.filter(f => f.status === 'approved').reduce((t, f) => t + f.amount, 0);
      return `<h3 class="month-h">${cap(monthName(k))}<span>${nBoeder(list.length)}${sum ? ' · ' + kr(sum) : ''}${worst && k === worst.k && byMonth.length > 1 ? ' · værste måned' : ''}</span></h3><div class="list">${list.map(f => fineCard(f)).join('')}</div>`; }).join('')
      : '<p class="empty">Ingen bøder.</p>'}</section>`;
}
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
function sheetResetPw(id) {
  const p = P.get(id), code = newTempPassword();
  openSheet('reset-pw', 'Ny midlertidig kode', `<p class="lead">Til ${esc(p.name)}, hvis de har glemt deres kode. Den gamle kode holder op med at virke. Når de logger ind, bliver de bedt om at vælge deres egen.</p>
    <form data-form="reset-pw" data-id="${esc(id)}" novalidate><label class="field"><span>Ny kode</span><input class="inp" name="pw" value="${esc(code)}" readonly></label>
    <p class="err" hidden></p><button class="btn primary block" type="submit">Brug denne kode</button></form>`);
}
function sheetType(id) {
  const t = id ? S.fine_types.find(x => String(x.id) === String(id)) : null;
  openSheet('type', t ? 'Ret bøde' : 'Tilføj bøde', `<form data-form="type" data-id="${esc(t ? t.id : '')}" novalidate>
    <label class="field"><span>Navn</span><input class="inp" name="title" value="${esc(t ? t.title : '')}" maxlength="80" required></label>
    <label class="field"><span>Beløb i kr.</span><input class="inp" name="amount" inputmode="numeric" pattern="[0-9]*" value="${esc(t ? t.amount : '')}" required><small>Ved "pr. minut" og "pr. ting" er det beløbet for én.</small></label>
    <label class="field"><span>Forklaring (valgfri)</span><textarea class="inp" name="description" maxlength="300">${esc(t ? t.description : '')}</textarea></label>
    <label class="field"><span>Placering i listen</span><input class="inp" name="sort" inputmode="numeric" value="${esc(t ? t.sort : 100)}"><small>Lavere tal står øverst. Ellers sorteres efter navn.</small></label>
    <p class="err" hidden></p><button class="btn primary block" type="submit">Gem</button></form>
    ${t ? `<div class="btn-row">${t.active ? `<button class="btn ghost" data-act="type-active" data-id="${esc(t.id)}" data-v="0">Arkivér</button>` : `<button class="btn ghost" data-act="type-active" data-id="${esc(t.id)}" data-v="1">Genaktivér</button>`}
      ${t.used || !me().is_admin ? '' : `<button class="btn danger" data-act="type-delete" data-id="${esc(t.id)}">Slet</button>`}</div>
      <p class="small muted" style="margin-top:8px">${!me().is_admin ? 'Arkiverede bøder kan ikke vælges. Kun administratoren kan se og genaktivere dem.' : t.used ? 'Bøden er givet før, så den kan kun arkiveres, ikke slettes.' : 'Arkiverede bøder kan ikke vælges, men kan genaktiveres.'}</p>` : ''}`);
}
function sheetArea(id) {
  const a = id ? (S.areas || []).find(x => String(x.id) === String(id)) : null;
  openSheet('area', a ? 'Ret område' : 'Tilføj område', `<form data-form="area" data-id="${esc(a ? a.id : '')}" novalidate>
    <label class="field"><span>Navn</span><input class="inp" name="name" value="${esc(a ? a.name : '')}" maxlength="40" required></label>
    <label class="field"><span>Placering</span><input class="inp" name="sort" inputmode="numeric" value="${esc(a ? a.sort : 100)}"></label>
    <p class="err" hidden></p><button class="btn primary block" type="submit">Gem</button></form>
    ${a ? `<div class="btn-row"><button class="btn ghost" data-act="area-active" data-id="${esc(a.id)}" data-v="${a.active ? 0 : 1}">${a.active ? 'Arkivér' : 'Genaktivér'}</button>${a.used ? '' : `<button class="btn danger" data-act="area-delete" data-id="${esc(a.id)}">Slet</button>`}</div>` : ''}`);
}
function sheetProfile() {
  const p = mePerson();
  openSheet('profile', 'Min profil', `${avatarSection()}<p><b>${esc(me().name)}</b></p><p class="muted">${esc(me().email)}${p.area_id ? ' · ' + esc(areaName(p.area_id)) : ''}</p><p>${roleTags(p)}</p>${streakLine(me().id)}${streakBroken(me().id)}
    <a class="btn ghost block prof-guide" href="#guide">📖 Sådan virker appen</a>
    ${themeSection()}
    ${pushSection()}
    <section class="sec"><div class="sec-h"><h2>Skift navn</h2></div><form data-form="my-name" novalidate><label class="field"><input class="inp" name="name" value="${esc(me().name)}" maxlength="40" aria-label="Navn"></label><p class="err" hidden></p><button class="btn ghost block" type="submit">Gem navn</button></form></section>
    <section class="sec"><div class="sec-h"><h2>Skift kode</h2></div><form data-form="my-pw" novalidate>
      <label class="field"><span>Ny kode</span><input class="inp" name="pw" type="password" autocomplete="new-password" minlength="8"></label>
      <label class="field"><span>Gentag koden</span><input class="inp" name="pw2" type="password" autocomplete="new-password" minlength="8"></label>
      <p class="err" hidden></p><button class="btn ghost block" type="submit">Gem ny kode</button></form></section>
    <section class="sec"><button class="btn danger block" data-act="logout">Log ud</button></section>
    <p class="foot-note">${APP_NAME} ${VERSION}</p>`);
}
function sheetChangePassword(forced) {
  openSheet('pw', 'Vælg din egen kode', `<p class="lead">${forced ? 'Du er logget ind med en midlertidig kode. Vælg din egen, så kun du kender den.' : ''}</p>
    <form data-form="my-pw" novalidate><label class="field"><span>Ny kode</span><input class="inp" name="pw" type="password" autocomplete="new-password" minlength="8"><small>Mindst 8 tegn.</small></label>
    <label class="field"><span>Gentag koden</span><input class="inp" name="pw2" type="password" autocomplete="new-password" minlength="8"></label>
    <p class="err" hidden></p><button class="btn primary block" type="submit">Gem kode</button></form>`);
}
function sheetConfirm(title, text, act, id, v, label) {
  openSheet('confirm', title, `<p class="lead">${esc(text)}</p><p class="err" hidden></p><div class="btn-row"><button class="btn danger" data-act="${act}" data-id="${esc(id)}" data-v="${esc(v)}" data-confirmed="1">${esc(label)}</button><button class="btn ghost" data-act="close-sheet">Annullér</button></div>`);
}

/* ---------- Beskeder og kopiering ---------- */
function toast(msg, kind) {
  toastEl.textContent = msg;
  toastEl.className = 'toast show' + (kind ? ' ' + kind : '');
  clearTimeout(toastEl._t);
  toastEl._t = setTimeout(() => { toastEl.className = 'toast'; }, kind === 'err' ? 6000 : 3200);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Kopieret'); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Kopieret'); } catch { toast('Kunne ikke kopiere. Markér teksten og kopiér selv.', 'err'); }
    ta.remove();
  }
}

/* ---------- Handlinger ---------- */
async function busy(btn, fn) {
  if (btn && btn.disabled) return;
  const old = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = 'Vent …'; }
  try { await fn(); }
  catch (e) {
    if (e && e.auth) return load();
    const msg = (e && e.message) || 'Noget gik galt.';
    if (!sheetEl.hidden) sheetErr(msg); else toast(msg, 'err');
  } finally { if (btn && document.contains(btn)) { btn.disabled = false; btn.innerHTML = old; } }
}
async function after(msg) { closeSheet(true); toast(msg); await load(); }
async function reportPaid(a) {
  await api('report_payment', { p_amount: a, p_note: '' });
  store.set('mobilepay', '');
  await after('Tak! Kassereren bekræfter, når pengene er kommet');
}
/* Beløbet er rettet efter advarslen om, at det er mere, end man skylder: start forfra. */
function unsure(form) {
  if (!form || !form.dataset.sure) return;
  delete form.dataset.sure;
  $('button[type=submit]', form).textContent = 'Jeg har betalt'; $('.err', form).hidden = true;
}
const findFine = (id) => S.fines.find(f => String(f.id) === String(id));
const findPay = (id) => S.payments.find(x => String(x.id) === String(id));
const intOf = (v) => { const n = parseInt(String(v || '').replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : NaN; };

// Tryk på et navn i @-listen må ikke lukke tastaturet.
document.addEventListener('mousedown', (ev) => { if (ev.target.closest && ev.target.closest('.ment-list')) ev.preventDefault(); });
document.addEventListener('click', (ev) => {
  if (ev.target.matches('.cmt-box')) return $('textarea', ev.target).focus();   // den tomme plads ved siden af Send hører til feltet
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act, id = el.dataset.id;
  if (el.tagName === 'A' && !['filter-link', 'open-mobilepay'].includes(act)) ev.preventDefault();
  switch (act) {
    case 'close-sheet': return closeSheet();
    case 'retry': S = null; render(); return load();
    case 'logout': return busy(el, async () => { await pushDisable().catch(() => {}); pushState.checked = false; await sb.auth.signOut().catch(() => {}); session = null; S = null; ui.give = null; updateBadge(); closeSheet(true); render(); });
    case 'push-on': return busy(el, async () => {
      try { await pushEnable(); } catch (e) { if (ui.sheetKind === 'profile') { const er = $('#push-sec .err'); if (er) { er.textContent = e.message; er.hidden = false; return; } } throw e; }
      toast('Notifikationer er slået til');
      if (ui.sheetKind === 'profile') sheetProfile(); else render();
    });
    case 'push-off': return busy(el, async () => { await pushDisable(); toast('Notifikationer er slået fra på denne telefon'); if (ui.sheetKind === 'profile') sheetProfile(); else render(); });
    case 'push-test': return busy(el, async () => { await api('push_test'); toast('Prøvebeskeden er sendt. Den kommer om et øjeblik.'); });
    case 'tip-push-close': store.set('tip-push', 'luk'); return render();
    case 'auth-mode': ui.auth = el.dataset.mode; ui.authMsg = ''; return renderAuth();
    case 'profile': return sheetProfile();
    case 'tip-guide-close': store.set('tip-guide', 'luk'); return render();
    case 'tip-close': store.set('tip-install', 'luk'); return render();
    case 'ios-guide': store.set('tip-ios', ''); ui.iosGuideHidden = false; if (ui.sheetKind) closeSheet(); return showIosGuide();
    case 'ios-guide-close': store.set('tip-ios', 'luk'); ui.iosGuideHidden = true; return showIosGuide();
    case 'pay': return sheetPay();
    case 'open-mobilepay': {
      const a = amountOf(($('.sheet input[name=amount]') || {}).value);
      if (a > 0) store.set('mobilepay', JSON.stringify({ user: me().id, amount: a, at: Date.now() }));
      return;
    }
    case 'paid-yes': return busy(el, () => reportPaid(Number(el.dataset.v)));
    case 'pay-amt': {
      const v = Number(el.dataset.v), inp = $('.sheet input[name=amount]'), t = $('#pay-amt'), m = $('#pay-msg');
      if (inp) { inp.value = v; unsure(inp.form); } if (t) t.textContent = kr(v); if (m) m.textContent = el.dataset.msg;
      el.parentElement.querySelectorAll('button').forEach(b => { b.classList.toggle('on', b === el); b.setAttribute('aria-checked', b === el); });
      return;
    }
    case 'open-fine': { const f = findFine(id); if (f) sheetFine(f, el.dataset.focus); return; }
    case 'react': {
      const f = findFine(id); if (!f) return;
      setMyReaction(id, el.dataset.e);
      if (ui.sheetKind === 'fine') sheetFine(f, 'keep'); else render();
      api('react_fine', { p_fine: Number(id), p_emoji: el.dataset.e })
        .then(() => ui.sheetKind === 'fine' ? refreshFine(id, 'keep') : load({ quiet: true }))
        .catch(e => { toast(e.message, 'err'); load({ quiet: true }); });
      return;
    }
    case 'hide-comment': return busy(el, async () => { await api('hide_comment', { p_id: Number(id) }); toast('Kommentaren er fjernet'); await refreshFine(el.dataset.f, 'keep'); });
    case 'object': { const f = findFine(id); if (f) sheetObject(f); return; }
    case 'withdraw-obj': return sheetConfirm('Træk indsigelsen tilbage?', 'Bøden skal så betales som normalt. Du kan ikke gøre indsigelse mod den igen.', 'do-withdraw-obj', id, '', 'Træk tilbage');
    case 'do-withdraw-obj': return busy(el, async () => { await api('withdraw_objection', { p_id: Number(id) }); await after('Indsigelsen er trukket tilbage'); });
    case 'judge': { const f = findFine(id); if (f && objOf(f)) sheetJudge(f, el.dataset.ok === '1'); return; }
    case 'pay-fine': { const f = S.fines.find(x => String(x.id) === String(id)); return f && fineToPay(f) ? sheetPay(f) : sheetPay(); }
    case 'filter': ui.filter = el.dataset.f; ui.limit = 40; return render();
    case 'filter-link': ui.filter = el.dataset.f; ui.limit = 40; return;
    case 'more': ui.limit += 40; return render();
    case 'saldo-area': ui.saldoArea = el.dataset.a; return render();
    case 'theme': {
      const t = el.dataset.v; store.set('theme', t); applyTheme(t);
      el.parentElement.querySelectorAll('.chip').forEach(c => { const on = c === el; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); });
      return;
    }
    case 'stat-period': ui.statPeriod = el.dataset.p; return render();
    case 'fines-reset': ui.fq = ''; ui.fwho = ''; ui.ftype = ''; ui.fperiod = 'alt'; ui.filter = 'alle'; ui.limit = 40; return render();
    case 'filters-toggle': ui.fOpen = !ui.fOpen; return render();
    case 'edit-fine': { const f = findFine(id); if (f) sheetEditFine(f); return; }
    case 'avatar-del': return busy(el, () => saveAvatar(null));
    case 'crop-save': return busy(el, async () => { try { await saveAvatar(cropData()); crop = null; toast('Profilbilledet er gemt'); } catch (e) { sheetErr(e.message); } });
    case 'crop-cancel': crop = null; return sheetProfile();
    case 'avatar-clear': return busy(el, async () => { await api('admin_clear_avatar', { p_user: id }); delete AVATARS[id]; await syncAvatars(); toast('Billedet er fjernet'); sheetPerson(id); });
    case 'person': return sheetPerson(id);
    case 'copy': return copy(el.dataset.text || '');
    case 'give-person':
      ui.giveDone = null; if (!ui.give) ui.give = newDraft();
      ui.give.to = id; ui.give.more = (ui.give.more || []).filter(x => x !== id); ui.give.approve = true;
      closeSheet(true); go('giv'); setTimeout(() => scrollToStep(2), 80); return;
    case 'mention': return pickMention(el);
    case 'give-to': ui.give.to = id; ui.give.more = (ui.give.more || []).filter(x => x !== id); ui.give.approve = true; render(); return scrollToStep(2);
    case 'give-type': ui.give.type = Number(id); ui.give.qty = 1; ui.give.custom = false; ui.give.amount = ''; render(); return scrollToStep(3);
    case 'give-clear': ui.give[el.dataset.k] = null; if (el.dataset.k === 'to') ui.give.more = []; return render();
    case 'give-more-del': ui.give.more = (ui.give.more || []).filter(x => x !== id); return render();
    case 'give-again': ui.giveDone = null; return render();
    case 'confirm-all': return sheetConfirmAll();
    case 'confirm-all-go': return busy(el, async () => {
      const ids = S.payments.filter(x => x.status === 'reported').map(x => Number(x.id));
      try { const n = await api('confirm_payments', { p_ids: ids }); closeSheet(true); toast(`${n} betalinger er godkendt`); await load(); } catch (e) { sheetErr(e.message); } });
    case 'give-undo': return busy(el, () => undoGive().catch(e => { toast(e.message, 'err'); ui.giveDone.ids = []; render(); }));
    case 'give-custom': ui.give.custom = el.dataset.on === '1'; if (ui.give.custom && !ui.give.amount) ui.give.amount = String(draftAmountFor(1)); return render();
    case 'qty': { const q = Math.min(999, Math.max(1, (parseInt(ui.give.qty, 10) || 1) + Number(el.dataset.d))); ui.give.qty = q; const i = $('input[name=qty]'); if (i) i.value = q; return updateTotal(); }
    case 'withdraw-fine': return sheetConfirm('Træk forslaget tilbage?', 'Forslaget forsvinder fra bøderådets liste.', 'do-withdraw-fine', id, '', 'Træk tilbage');
    case 'do-withdraw-fine': return busy(el, async () => { await api('withdraw_fine', { p_id: Number(id) }); await after('Forslaget er trukket tilbage'); });
    case 'withdraw-pay': return busy(el, async () => { await api('withdraw_payment', { p_id: Number(id) }); await after('Betalingen er trukket tilbage'); });
    case 'decide': { const f = findFine(id); if (f) sheetDecide(f, el.dataset.ok === '1'); return; }
    case 'annul': { const f = findFine(id); if (f) sheetAnnul(f); return; }
    case 'handle-pay': { const x = findPay(id); if (x) sheetHandlePay(x); return; }
    case 'register-pay': return sheetRegisterPay(id);
    case 'cancel-pay': { const x = findPay(id); if (x) sheetCancelPay(x); return; }
    case 'seg': { const box = el.parentElement; $$('button', box).forEach(b => b.classList.toggle('on', b === el)); const h = $(`input[name=${el.dataset.name}]`, box.parentElement); if (h) h.value = el.dataset.v; return; }
    case 'reset-pw': return sheetResetPw(id);
    case 'set-active': {
      if (!el.dataset.confirmed && el.dataset.v === '0') return sheetConfirm('Deaktivér ' + nm(id) + '?', 'De kan ikke længere bruge appen, og man kan ikke give dem bøder. Deres bøder og saldo bliver stående.', 'set-active', id, '0', 'Deaktivér');
      return busy(el, async () => { await api('admin_set_active', { p_user: id, p_active: el.dataset.v === '1' }); await after(el.dataset.v === '1' ? 'Genaktiveret' : 'Deaktiveret'); });
    }
    case 'edit-type': return sheetType(id);
    case 'type-active': return busy(el, async () => {
      const t = S.fine_types.find(x => String(x.id) === String(id));
      await api('admin_save_fine_type', { p_id: t.id, p_title: t.title, p_description: t.description, p_amount: t.amount, p_active: el.dataset.v === '1', p_sort: t.sort });
      await after(el.dataset.v === '1' ? 'Bøden er genaktiveret' : 'Bøden er arkiveret');
    });
    case 'type-delete': if (!el.dataset.confirmed) return sheetConfirm('Slet bøden?', 'Den forsvinder fra bødelisten.', 'type-delete', id, '', 'Slet');
      return busy(el, async () => { await api('admin_delete_fine_type', { p_id: Number(id) }); await after('Bøden er slettet'); });
    case 'remove-examples': return busy(el, async () => { const n = await api('admin_remove_examples'); await after(`${n} eksempler fjernet`); });
    case 'edit-area': return sheetArea(id);
    case 'area-active': return busy(el, async () => {
      const a = S.areas.find(x => String(x.id) === String(id));
      await api('admin_save_area', { p_id: a.id, p_name: a.name, p_active: el.dataset.v === '1', p_sort: a.sort });
      await after('Området er gemt');
    });
    case 'area-delete': return busy(el, async () => { await api('admin_delete_area', { p_id: Number(id) }); await after('Området er slettet'); });
    case 'export': return exportCsv(el.dataset.k);
    case 'export-snooze': return busy(el, () => snoozeExport(Number(el.dataset.d)).catch(e => toast(e.message, 'err')));
    case 'season': {
      const pause = el.dataset.v === '1';
      if (!el.dataset.confirmed) return pause
        ? sheetConfirm('Slå sæsonpause til?', 'Der kommer ingen automatiske bøder, påmindelser, opgørelser eller backup-beskeder, før du starter sæsonen igen. Alt andet virker som normalt.', 'season', '', '1', 'Slå pause til')
        : sheetConfirm('Start sæsonen?', firstFees(), 'season', '', '0', 'Start sæsonen');
      return busy(el, async () => { await api('admin_set_season', { p_paused: pause }); await after(pause ? 'Sæsonpausen er slået til' : 'Sæsonen er startet'); });
    }
    case 'run-late-fee': if (!el.dataset.confirmed) return sheetConfirm('Giv bøden for sen betaling nu?', 'Alle, der skylder penge lige nu, får bøden. Det sker kun én gang pr. måned.', 'run-late-fee', '', '', 'Giv bøden');
      return busy(el, async () => { const n = await api('admin_run_late_fees'); await after(n ? `${plural(n, 'bøde', 'bøder')} givet` : 'Ingen skyldte penge'); });
    case 'run-artig': if (!el.dataset.confirmed) return sheetConfirm('Giv Artigbøden nu?', 'Alle, der ikke fik nogen bøde af en kollega i sidste måned, får Artigbøden. Det sker kun én gang pr. måned.', 'run-artig', '', '', 'Giv bøden');
      return busy(el, async () => { const n = await api('admin_run_artig'); await after(n ? `${plural(n, 'Artigbøde', 'Artigbøder')} givet` : 'Ingen skulle have Artigbøden'); });
    case 'new-invite': { const i = $('input[name=code]'); if (i) { i.value = newInviteCode(); i.focus(); } toast('Ny kode lavet. Husk at gemme.'); return; }
  }
});
function draftAmountFor(q) { const t = S.fine_types.find(x => x.id === ui.give.type); return t ? t.amount * q : 0; }
function updateTotal() { const t = $('#give-total'); if (t) t.textContent = kr(draftAmount()); }
function scrollToStep(n) { const el = $$('.step')[n - 1]; if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }

document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (el.dataset.fsearch !== undefined) {
    ui.fq = el.value; ui.limit = 40;
    const box = $('#fine-results'); if (box) box.innerHTML = fineResults(applyFineQuery(filterFines(ui.filter)));
    return;
  }
  if (el.dataset.mention !== undefined) { mentionSuggest(el); return; }
  if (el.name === 'amount' && el.form && el.form.dataset.form === 'report-pay') return unsure(el.form);
  if (el.dataset.editQty !== undefined) {
    const n = amountOf(el.value), a = el.form && el.form.elements.amount;
    if (a && n > 0) a.value = n * Number(el.dataset.base);
    return;
  }
  if (el.dataset.filter) return filterRows(el);
  if (el.dataset.draft && ui.give) {
    const k = el.dataset.draft;
    ui.give[k] = el.type === 'checkbox' ? el.checked : el.value;
    if (k === 'qty' || k === 'amount') updateTotal();
    if (k === 'approve') { const b = $('form[data-form=give] button[type=submit]'); if (b) b.textContent = el.checked ? 'Giv bøden' : 'Send forslag til bøderådet'; }
  }
});
document.addEventListener('change', (ev) => {
  if (ev.target.dataset && ev.target.dataset.giveAdd !== undefined) {
    const v = ev.target.value; if (v && ui.give) { ui.give.more = [...(ui.give.more || []), v]; ev.target.blur(); render(); }
    return;
  }
  if (ev.target.dataset && ev.target.dataset.ff) { ui[ev.target.dataset.ff] = ev.target.value; ui.limit = 40; ev.target.blur(); return render(); }
  if (ev.target.dataset && ev.target.dataset.avatar !== undefined && ev.target.files) {
    const f = ev.target.files[0], sec = $('#av-sec'), err = sec && $('.err', sec);
    if (err) err.hidden = true;
    loadImage(f).then(sheetCrop).catch(e => { const m = e.message || 'Billedet kunne ikke gemmes.'; if (err) { err.textContent = m; err.hidden = false; } else toast(m, 'err'); });
    return;
  }
  const k = ev.target.dataset && ev.target.dataset.pref;
  if (k) {
    const on = ev.target.checked; pushState.prefs[k] = on;
    api('save_push_prefs', { p_prefs: { [k]: on } }).then(() => toast('Gemt')).catch(e => { ev.target.checked = !on; pushState.prefs[k] = !on; toast(e.message, 'err'); });
    return;
  } if (ev.target.dataset.draft === 'approve') ev.target.dispatchEvent(new Event('input', { bubbles: true })); });
document.addEventListener('focusout', (ev) => {
  const el = ev.target;
  if (el.dataset && el.dataset.actBlur === 'check-code') checkCode(el.value);
  if (dirty && sheetEl.hidden) setTimeout(() => { if (dirty && !busyUI()) render(); }, 150);
});
document.addEventListener('toggle', (ev) => {
  const d = ev.target;
  if (d && d.dataset && d.dataset.fold) store.set('fold-' + d.dataset.fold, d.open ? '1' : '0');
  if (d && d.dataset && d.dataset.guide) { if (d.open) guideOpen.add(d.dataset.guide); else guideOpen.delete(d.dataset.guide); }
}, true);
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !sheetEl.hidden) closeSheet(); });

document.addEventListener('submit', (ev) => {
  const form = ev.target.closest('form[data-form]');
  if (!form) return;
  ev.preventDefault();
  const kind = form.dataset.form, id = form.dataset.id;
  const btn = ev.submitter || $('button[type=submit]', form);
  const d = Object.fromEntries(new FormData(form));
  const fail = (m) => { const e = $('.err', form); if (e) { e.textContent = m; e.hidden = false; } else toast(m, 'err'); };
  switch (kind) {
    case 'login': return busy(btn, () => doLogin(form));
    case 'signup': return busy(btn, () => doSignup(form, btn));
    case 'give': return busy(btn, async () => { try { await submitGive(); } catch (e) { const er = $('#give-err'); if (er && !e.auth) { er.textContent = e.message; er.hidden = false; } else throw e; } });
    case 'report-pay': { const a = amountOf(d.amount), open = myOpen();
      if (!(a > 0)) return fail(amountHint(d.amount, 'Skriv beløbet.'));
      if (a > open && form.dataset.sure !== String(a)) {   // mere end man skylder: spørg én gang
        form.dataset.sure = a; btn.textContent = `Ja, jeg har betalt ${kr(a)}`;
        return fail(`${open ? `Du skylder ${kr(open)}` : 'Du skylder ikke noget lige nu'}, men er ved at melde ${kr(a)} Er det rigtigt?`);
      }
      return busy(btn, () => reportPaid(a)); }
    case 'decide': { const ok = form.dataset.ok === '1', a = ok ? amountOf(d.amount) : null;
      if (ok && !(a > 0)) return fail(amountHint(d.amount, 'Skriv et beløb.'));
      if (!ok && String(d.note || '').trim().length < 3) return fail('Skriv kort, hvorfor bøden afvises.');
      return busy(btn, async () => { await api('decide_fine', { p_id: Number(id), p_approve: ok, p_amount: a, p_note: d.note || '' });
        await stampSheet(id, ok ? 'approved' : 'rejected', ok ? 'Godkendt' : 'Afvist'); await after(ok ? 'Bøden er godkendt' : 'Bøden er afvist'); }); }
    case 'object': if (String(d.reason || '').trim().length < 3) return fail('Skriv, hvorfor du mener, bøden er forkert.');
      return busy(btn, async () => { await api('object_fine', { p_id: Number(id), p_reason: d.reason }); await after('Indsigelsen er sendt til ældsterådet'); });
    case 'judge': { const ok = form.dataset.ok === '1';
      if (String(d.note || '').trim().length < 3) return fail('Skriv kort, hvorfor.');
      return busy(btn, async () => { await api('decide_objection', { p_id: Number(id), p_accept: ok, p_note: d.note });
        await stampSheet(id, ok ? 'deleted' : 'approved', ok ? 'Slettet' : 'Godkendt'); await after(ok ? 'Medhold givet. Bøden er slettet' : 'Indsigelsen er afvist. Bøden er fordoblet'); }); }
    case 'edit-fine': { const n = amountOf(d.qty), a = amountOf(d.amount);
      if (!(n >= 1 && n <= 999)) return fail('Antal skal være mellem 1 og 999.');
      if (!(a >= 1 && a <= 10000)) return fail('Beløbet skal være mellem 1 og 10.000 kr.');
      return busy(btn, async () => { await api('edit_fine', { p_id: Number(id), p_quantity: n, p_amount: a, p_reason: String(d.reason || '').trim(), p_date: d.date || null }); await after('Bøden er rettet'); }); }
    case 'box-count': { const a = amountOf(d.amount);
      if (!(a >= 0)) return fail(amountHint(d.amount, 'Skriv beløbet, der står i MobilePay Box.'));
      return busy(btn, async () => { await api('save_box_count', { p_amount: a }); await load(); toast('Kassen er afstemt'); }); }
    case 'comment': if (!String(d.body || '').trim()) return fail('Skriv en kommentar først.');
      return busy(btn, async () => { await api('add_comment', { p_fine: Number(id), p_body: d.body }); await refreshFine(id, 'end'); });
    case 'annul': if (String(d.note || '').trim().length < 3) return fail('Skriv kort, hvorfor.');
      return busy(btn, async () => { await api('annul_fine', { p_id: Number(id), p_note: d.note }); const ff = S.fines.find(x => String(x.id) === String(id)); await after(ff && ff.proposer_id === me().id ? 'Bøden er annulleret' : 'Bøden er slettet'); });
    case 'handle-pay': { const ok = !btn || btn.dataset.ok !== '0', a = amountOf(d.amount);
      if (ok && !(a > 0)) return fail(amountHint(d.amount, 'Skriv beløbet.'));
      return busy(btn, async () => { await api('handle_payment', { p_id: Number(id), p_confirm: ok, p_amount: ok ? a : null, p_note: d.note || '' }); await after(ok ? 'Betalingen er bekræftet' : 'Markeret som ikke modtaget'); }); }
    case 'register-pay': { const a = amountOf(d.amount);
      if (!d.user) return fail('Vælg hvem der har betalt.');
      if (!(a > 0)) return fail(amountHint(d.amount, 'Skriv beløbet.'));
      return busy(btn, async () => { await api('register_payment', { p_user: d.user, p_amount: a, p_method: d.method || 'kontant', p_note: d.note || '' }); await after('Betalingen er registreret'); }); }
    case 'cancel-pay': if (String(d.note || '').trim().length < 3) return fail('Skriv kort, hvorfor.');
      return busy(btn, async () => { await api('cancel_payment', { p_id: Number(id), p_note: d.note }); await after('Betalingen er fortrudt'); });
    case 'late-fee': { const on = !!d.enabled, type = d.type ? Number(d.type) : null;
      if (on && !type) return fail('Vælg hvilken bøde der skal gives.');
      return busy(btn, async () => { await api('admin_save_late_fee', { p_enabled: on, p_type: type }); await after('Gemt'); }); }
    case 'artig': { const on = !!d.enabled, type = d.type ? Number(d.type) : null;
      if (on && !type) return fail('Vælg hvilken bøde der skal gives.');
      return busy(btn, async () => { await api('admin_save_artig', { p_enabled: on, p_type: type }); await after('Gemt'); }); }
    case 'roles': return busy(btn, async () => {
      const p = P.get(id);
      const roles = { admin: !!d.admin, council: !!d.council, cashier: !!d.cashier };
      if (roles.admin !== p.is_admin || roles.council !== p.is_council || roles.cashier !== p.is_cashier)
        await api('admin_set_roles', { p_user: id, p_admin: roles.admin, p_council: roles.council, p_cashier: roles.cashier });
      if (!!d.elder !== !!p.is_elder) await api('admin_set_elder', { p_user: id, p_elder: !!d.elder });
      const area = d.area ? Number(d.area) : null;
      if (String(area || '') !== String(p.area_id || '')) await api('admin_set_area', { p_user: id, p_area: area });
      if (String(d.name || '').trim() && String(d.name).trim() !== p.name) await api('admin_rename', { p_user: id, p_name: d.name });
      await after('Gemt');
    });
    case 'reset-pw': return busy(btn, async () => {
      await api('admin_reset_password', { p_user: id, p_password: d.pw });
      openSheet('pw-done', 'Koden er skiftet', `<p class="lead">Giv koden til ${esc(nm(id))}. Den vises kun her.</p><p class="code-show">${esc(d.pw)}</p>
        <div class="btn-row"><button class="btn dark" data-act="copy" data-text="${esc(d.pw)}">Kopiér kode</button><button class="btn ghost" data-act="close-sheet">Færdig</button></div>`);
      load({ quiet: true });
    });
    case 'type': { const a = amountOf(d.amount);
      if (String(d.title || '').trim().length < 2) return fail('Skriv et navn.');
      if (!(a > 0)) return fail(amountHint(d.amount, 'Skriv et beløb.'));
      return busy(btn, async () => {
        const t = id ? S.fine_types.find(x => String(x.id) === String(id)) : null;
        await api('admin_save_fine_type', { p_id: id ? Number(id) : null, p_title: d.title, p_description: d.description || '', p_amount: a, p_active: t ? t.active : true, p_sort: intOf(d.sort) || 100 });
        await after('Bødelisten er gemt');
      }); }
    case 'area': return busy(btn, async () => {
      const a = id ? S.areas.find(x => String(x.id) === String(id)) : null;
      await api('admin_save_area', { p_id: id ? Number(id) : null, p_name: d.name, p_active: a ? a.active : true, p_sort: intOf(d.sort) || 100 });
      await after('Området er gemt');
    });
    case 'settings': return busy(btn, async () => {
      try {
        await api('admin_save_settings', { p_invite_code: d.code, p_box: d.box, p_link: d.link, p_pay_note: d.pay_note, p_allow_self_fine: !!d.self });
      } catch (e) { const er = $('#settings-err'); if (er && !e.auth) { er.textContent = e.message; er.hidden = false; return; } throw e; }
      const er = $('#settings-err'); if (er) er.hidden = true;
      toast('Indstillingerne er gemt'); await load();
    });
    case 'my-name': return busy(btn, async () => { await api('update_my_name', { p_name: d.name }); await after('Navnet er gemt'); });
    case 'my-pw': {
      if (String(d.pw || '').length < 8) return fail('Koden skal være mindst 8 tegn.');
      if (d.pw !== d.pw2) return fail('De to koder er ikke ens.');
      return busy(btn, async () => {
        const { error } = await sb.auth.updateUser({ password: d.pw });
        if (error) throw new AppError(authErr(error));
        await api('password_changed');
        await after('Din nye kode er gemt');
      });
    }
  }
});

/* ---------- Opdatering i baggrunden ---------- */
document.addEventListener('visibilitychange', () => {
  askPaid();
  if (document.visibilityState === 'visible' && session && S && Date.now() - lastLoad > 15000) load({ quiet: true });
});
setInterval(() => { if (document.visibilityState === 'visible' && session && S && Date.now() - lastLoad > 60000) load({ quiet: true }); }, 15000);

/* Live: databasen sender et lille signal (uden indhold) på den private kanal "bk-live",
   når bøder, betalinger, kommentarer, reaktioner eller indsigelser ændrer sig.
   Så henter appen de nye data med det samme i stedet for at vente op til et minut. */
let live = null, liveT = 0;
function liveStart() {
  if (live || !sb || !session || cfg.live === false) return;
  try {
    live = sb.channel('bk-live', { config: { private: true } })
      .on('broadcast', { event: 'change' }, liveChange)
      .subscribe();
  } catch (_) { live = null; }
}
function liveStop() { if (live) { try { sb.removeChannel(live); } catch (_) { /* ligegyldigt */ } live = null; } }
function liveChange() {
  clearTimeout(liveT);
  liveT = setTimeout(async () => {
    if (!session || !S || document.visibilityState !== 'visible' || Date.now() - lastLoad < 800) return;
    await load({ quiet: true });
    // Er en bøde åben, og er man ikke i gang med at skrive en kommentar, opdateres den også.
    if (ui.sheetKind === 'fine' && ui.sheetFine) {
      const ta = $('.cmt-form textarea', sheetEl);
      if (!ta || (!ta.value && document.activeElement !== ta)) { const f = findFine(ui.sheetFine); if (f) sheetFine(f, 'keep'); }
    }
  }, 500);
}

/* ---------- Start ---------- */
async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.get('kode')) {
    ui.invite = params.get('kode').trim().slice(0, 40); ui.auth = 'signup';
    params.delete('kode');
    const q = params.toString();
    history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
  }
  if (!cfg.url || !cfg.key || !window.supabase) {
    appEl.innerHTML = `<div class="auth"><div class="auth-hero awning"><h1>${APP_NAME}</h1><p>Appen er ikke sat op endnu. Der mangler forbindelse til databasen (config.js).</p></div></div>`;
    return;
  }
  sb = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'bodekasse-auth' }
  });
  readHash();
  const { data } = await sb.auth.getSession();
  session = data.session;
  sb.auth.onAuthStateChange((event, s) => {
    session = s;
    if (event === 'SIGNED_OUT') { S = null; liveStop(); setTimeout(render, 0); }
  });
  if (session) { render(); await load(); askPaid(); }
  else render();
}
boot();
})();
