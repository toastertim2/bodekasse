// Gennemspiller v1.15 i en telefon-browser: sæsonpause, beløb med komma og punktum, advarsel ved for store beløb,
// fortryd og send igen, afstemning, dagens dato, opdatering i baggrunden, store beløb og "Har du betalt?".
// Kræver: test/reset-db.sh rigtig  og  node test/mock-supabase.mjs 54321
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const BASE = 'http://localhost:54321';
const OUT = new URL('./out/', import.meta.url).pathname;
await mkdir(OUT, { recursive: true });
const db = new pg.Pool({ host: '127.0.0.1', user: 'postgres', password: 'postgres', database: 'bktest' });
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
const step = (t) => console.log('•', t);

// Brugere og roller direkte i databasen
const code = (await one('select invite_code from bk.settings')).invite_code;
const areas = await q('select id from bk.areas order by id');
const id = {};
for (const [i, name] of ['Tim', 'Anders', 'Mette', 'Kasper', 'Lone', 'Sofie'].entries()) {
  id[name] = randomUUID();
  await q(`insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
           values ($1, $2, extensions.crypt('hemmelig123', extensions.gen_salt('bf')), now(), $3)`,
    [id[name], `${name.toLowerCase()}@test.dk`, { name, invite_code: code, area_id: String(areas[i % areas.length].id) }]);
}
await q('update bk.profiles set is_council = true where id = $1', [id.Mette]);
await q('update bk.profiles set is_cashier = true where id = $1', [id.Kasper]);
await q(`update bk.settings set mobilepay_box = '1234AB', mobilepay_link = 'https://qr.mobilepay.dk/box/test/pay-in'`);
const type = await one('select id, title, amount from bk.fine_types where active and amount = 50 order by id limit 1');
const fine = (to, by, amount) => q(
  `insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason, happened_on, status, decided_by, decided_at)
   values ($1, $2, $3, 1, $4, $5, $6, '', current_date, 'approved', $6, now())`, [type.id, type.title, type.amount, amount, id[to], id[by]]);
const pays = (who) => q('select amount, status from bk.payments where user_id = $1 order by id', [id[who]]);

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--font-render-hinting=none'] });
const errors = [];
async function phone(name, { width = 390, clock = false, state } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'da-DK', timezoneId: 'Europe/Copenhagen' });
  await ctx.route('https://qr.mobilepay.dk/**', r => r.fulfill({ contentType: 'text/html', body: 'MobilePay' }));
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(`${name}: ${e.message}`));
  if (clock) await page.clock.install({ time: new Date() });
  if (state) await page.route('**/rpc/app_state', async r => { const res = await r.fetch(), j = await res.json(); state(j); await r.fulfill({ response: res, json: j }); });
  await page.goto(BASE);
  await page.fill('form[data-form=login] input[name=email]', `${name.toLowerCase()}@test.dk`);
  await page.fill('form[data-form=login] input[name=password]', 'hemmelig123');
  await page.click('form[data-form=login] button[type=submit]');
  await page.waitForSelector('.page-title');
  return page;
}
const tab = async (p, h) => { await p.evaluate(x => { location.hash = x; }, '#' + h); await p.waitForTimeout(150); };
const toast = (p, t) => p.waitForSelector(`.toast.show:has-text("${t}")`);
const shot = (p, label) => p.waitForTimeout(250).then(() => p.screenshot({ path: `${OUT}v115-${label}.png` }));
const amountIn = '.sheet form[data-form=report-pay] input[name=amount]', payBtn = '.sheet form[data-form=report-pay] button[type=submit]';

async function season() {
  await fine('Sofie', 'Tim', 40);
  const tim = await phone('Tim');
  await tab(tim, 'styring-indstillinger');
  await tim.click('#season [data-act=season]');
  await tim.click('.sheet [data-act=season][data-confirmed="1"]');
  await toast(tim, 'Sæsonpausen er slået til');
  assert.equal((await one('select season_paused p from bk.settings')).p, true);
  await tim.waitForSelector('#season :text("Sæsonpausen er slået til")');
  await shot(tim, 'saesonpause');
  await tab(tim, 'hjem');
  await tim.waitForSelector('.tip:has-text("Sæsonpausen er slået til")');
  // Påmindelsen dagen før den 1. vises kun, når sæsonen er i gang
  const last = (paused) => (j) => { j.today = '2027-01-31'; j.settings.late_fee_enabled = true; j.settings.season_paused = paused; };
  const [on, off] = await Promise.all([phone('Sofie', { state: last(false) }), phone('Sofie', { state: last(true) })]);
  assert.equal(await on.locator('.remind').count(), 1);
  assert.equal(await off.locator('.remind').count(), 0);
  assert.equal(await off.locator('.tip:has-text("Sæsonpausen")').count(), 0, 'kun administratoren får tippet');
  await tab(tim, 'styring-indstillinger');
  await tim.click('#season [data-act=season]');
  await tim.click('.sheet [data-act=season][data-confirmed="1"]');
  await toast(tim, 'Sæsonen er startet');
  assert.equal((await one('select season_paused p from bk.settings')).p, false);
  step('Sæsonpause slås til og fra, og påmindelsen tier i pausen');
}

async function amounts() {
  await fine('Anders', 'Tim', 1500);
  const p = await phone('Anders');
  const report = async (v) => { await p.click('[data-act=pay]'); await p.fill(amountIn, v); await p.click(payBtn); };
  await report('50,00'); await toast(p, 'Tak!');
  await report('1.000'); await toast(p, 'Tak!');
  await p.waitForTimeout(300);
  await report('100,00 kr.'); await p.waitForTimeout(600);
  assert.deepEqual((await pays('Anders')).map(x => x.amount), [50, 1000, 100]);
  await p.click('[data-act=pay]');
  for (const v of ['12,50', '1,000', '-5', 'halvtreds']) {
    await p.fill(amountIn, v); await p.click(payBtn);
    assert.match(await p.textContent('.sheet form .err'), /hele kroner/, v);
  }
  await p.fill(amountIn, ''); await p.click(payBtn);
  assert.equal(await p.textContent('.sheet form .err'), 'Skriv beløbet.');

  // Mere, end man skylder (350 kr. mangler): advarsel, der forsvinder, når beløbet rettes
  await p.fill(amountIn, '3500'); await p.click(payBtn);
  assert.match(await p.textContent('.sheet form .err'), /Du skylder 350 kr\., men er ved at melde 3\.500 kr\. Er det rigtigt\?/);
  assert.equal(await p.textContent(payBtn), 'Ja, jeg har betalt 3.500 kr.');
  await shot(p, 'for-stort-beloeb');
  await p.fill(amountIn, '351');
  assert.equal(await p.textContent(payBtn), 'Jeg har betalt');
  assert.ok(await p.isHidden('.sheet form .err'));
  await p.click(payBtn); assert.equal(await p.textContent(payBtn), 'Ja, jeg har betalt 351 kr.');
  assert.equal((await pays('Anders')).length, 3, 'intet er meldt endnu');
  await p.click(payBtn); await toast(p, 'Tak!');
  assert.equal((await pays('Anders')).at(-1).amount, 351);
  step('Beløb med komma og punktum, og advarsel ved mere, end man skylder');
}

async function giveAgain() {
  let day = 0;   // første hentning: appen blev åbnet i går
  const p = await phone('Mette', { clock: true, state: (j) => { if (!day++) { const d = new Date(j.today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); j.today = d.toISOString().slice(0, 10); } } });
  const today = (await one('select bk.today()::text d')).d;
  await p.clock.runFor(80000); await p.waitForTimeout(600);
  await tab(p, 'giv');

  // Søgning, udfoldede lister og hvor langt man har rullet, overlever, at appen henter nyt i baggrunden
  await p.fill('[data-filter="#give-people"]', 'lon');
  await p.evaluate(() => document.activeElement.blur());
  let n = day; await p.clock.runFor(80000); await p.waitForTimeout(600);
  assert.ok(day > n, 'appen har hentet nyt');
  assert.equal(await p.inputValue('[data-filter="#give-people"]'), 'lon');
  assert.equal(await p.locator('#give-people .row:visible').count(), 1);
  await p.click(`#give-people [data-id="${id.Lone}"]`);
  await p.click('#give-types .show-all'); await p.waitForTimeout(700);
  await p.evaluate(() => window.scrollTo(0, 900));
  n = day; await p.clock.runFor(80000); await p.waitForTimeout(600);
  assert.ok(day > n);
  assert.equal(await p.evaluate(() => window.scrollY), 900);
  assert.equal(await p.textContent('#give-types .show-all'), 'Vis færre', 'listen er stadig foldet ud');

  // Dagens dato, også når appen har stået åben siden i går
  await p.click(`#give-types [data-act=give-type][data-id="${type.id}"]`);
  assert.equal(await p.inputValue('input[name=date]'), today);
  await p.click('[data-act=give-custom]');
  await p.fill('input[name=amount]', '1.000');
  assert.equal(await p.textContent('#give-total'), '1.000 kr.');
  await p.fill('input[name=amount]', '7,5'); await p.click('form[data-form=give] button[type=submit]');
  assert.match(await p.textContent('#give-err'), /hele kroner/);

  // Fortryd, ret beløbet, og send igen med det samme
  await p.fill('input[name=amount]', '20'); await p.click('form[data-form=give] button[type=submit]');
  await p.click('[data-act=give-undo]'); await toast(p, 'fortrudt');
  await p.fill('input[name=amount]', '40'); await p.click('form[data-form=give] button[type=submit]');
  await p.waitForSelector('.done');
  const got = await q('select amount, happened_on::text d, undone from bk.fines where recipient_id = $1 order by id', [id.Lone]);
  assert.deepEqual(got, [{ amount: 20, d: today, undone: true }, { amount: 40, d: today, undone: false }]);
  step('Søgning og rulning bevares, dagens dato, og fortryd og send igen');
}

async function settingsKept() {
  let n = 0;
  const p = await phone('Tim', { clock: true, state: () => { n++; } });
  await tab(p, 'styring-indstillinger');
  await p.fill('input[name=pay_note]', 'Min nye tekst');
  await p.evaluate(() => document.activeElement.blur());
  const k = n; await p.clock.runFor(80000); await p.waitForTimeout(600);
  assert.ok(n > k, 'appen har hentet nyt');
  assert.equal(await p.inputValue('input[name=pay_note]'), 'Min nye tekst');
  await p.click('form[data-form=settings] button[type=submit]'); await toast(p, 'gemt');
  assert.equal((await one('select pay_note from bk.settings')).pay_note, 'Min nye tekst');
  step('Indstillinger, der ikke er gemt, bliver stående');
}

async function mobilePay() {
  await fine('Lone', 'Tim', 80);
  const p = await phone('Lone');
  const owed = Number((await one('select bk.late_owed($1) o', [id.Lone])).o);
  const away = async () => {   // telefonen skifter til MobilePay og tilbage igen
    const [pop] = await Promise.all([p.waitForEvent('popup'), p.click('[data-act=open-mobilepay]')]);
    await pop.close(); await p.waitForTimeout(2100);
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  await p.click('[data-act=pay]'); await away();
  await p.waitForSelector(`.sheet h2:has-text("Har du betalt ${owed} kr.?")`);
  await shot(p, 'har-du-betalt');
  await p.click('.sheet .btn:has-text("Nej, ikke endnu")');
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await p.waitForTimeout(200);
  assert.ok(await p.isHidden('#sheet'), 'der spørges ikke igen');
  assert.equal((await pays('Lone')).length, 0);
  // Telefonen lukkede appen imens: der spørges, når den åbnes igen
  await p.click('[data-act=pay]');
  const [pop] = await Promise.all([p.waitForEvent('popup'), p.click('[data-act=open-mobilepay]')]);
  await pop.close(); await p.waitForTimeout(2100); await p.reload();
  await p.click('.sheet [data-act=paid-yes]'); await toast(p, 'Tak!');
  assert.deepEqual(await pays('Lone'), [{ amount: owed, status: 'reported' }]);
  await p.reload(); await p.waitForSelector('.page-title'); await p.waitForTimeout(300);
  assert.ok(await p.isHidden('#sheet'), 'intet spørgsmål, når betalingen er meldt');
  step('"Har du betalt?" efter MobilePay');
}

async function boxCount() {
  await q(`insert into bk.payments (user_id, amount, method, status, created_by, handled_by, handled_at) values ($1, 200, 'mobilepay', 'confirmed', $1, $2, now())`, [id.Sofie, id.Kasper]);
  const sum = async (w) => (await one(`select coalesce(sum(amount), 0)::int s from bk.payments where ${w}`)).s;
  const conf = await sum(`status = 'confirmed' and method = 'mobilepay'`), rep = await sum(`status = 'reported'`);
  const p = await phone('Kasper');
  await tab(p, 'styring-kasse');
  const count = async (v) => { await p.fill('form[data-form=box-count] input[name=amount]', v); await p.click('form[data-form=box-count] button[type=submit]'); await toast(p, 'afstemt'); await p.waitForTimeout(300); };
  const verdict = () => p.textContent('#box-check .box-ok, #box-check .box-off');
  await count(`${conf + rep},00`);
  assert.equal((await one('select box_count_amount a from bk.settings')).a, conf + rep);
  assert.match(await verdict(), /stemmer med alle de meldte/);
  assert.equal(await p.locator('#box-check [data-act=confirm-all]').count(), 1);
  await count(String(conf));
  assert.match(await verdict(), /stemmer med de bekræftede/);
  await q(`insert into bk.payments (user_id, amount, method, status, created_by, handled_by, handled_at) values ($1, 75, 'mobilepay', 'confirmed', $1, $2, now())`, [id.Sofie, id.Kasper]);
  await p.reload(); await p.waitForSelector('#box-check');
  assert.match(await verdict(), /stemte med de bekræftede/, 'en ny betaling ligner ikke penge, der mangler');
  assert.match(await p.textContent('#box-check'), /Der er kommet ændringer siden/);
  await p.locator('#box-check').scrollIntoViewIfNeeded(); await shot(p, 'afstemning');
  await count(String(conf));
  assert.match(await verdict(), /der manglede [\d.]+ kr\. i boksen/);
  step('Afstemningen bliver stående, som da der blev talt');
}

async function bigNumbers() {
  await fine('Sofie', 'Tim', 9999); await q('update bk.fines set amount = 19999 where recipient_id = $1 and amount = 9999', [id.Sofie]);
  for (let i = 0; i < 6; i++) await fine('Sofie', 'Mette', 9998);
  await Promise.all([390, 320].map(async (width) => {
    const p = await phone('Mette', { width });
    await q(`insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason, happened_on) values ($1, $2, 50, 1, 50, $3, $4, 'venter', current_date)`, [type.id, type.title, id.Kasper, id.Anders]);
    await p.reload(); await p.waitForSelector('.tab .badge');
    const over = () => p.evaluate(() => {
      const w = document.documentElement.clientWidth, bad = [];
      document.querySelectorAll('.stat b').forEach(b => { if (b.scrollWidth > b.clientWidth) bad.push('stat ' + b.textContent); });
      document.querySelectorAll('.king .num').forEach(b => { if (b.getBoundingClientRect().right > b.closest('.king').getBoundingClientRect().right - 10) bad.push('king ' + b.textContent); });
      document.querySelectorAll('.tab .badge').forEach(b => { if (b.getBoundingClientRect().right > w) bad.push('badge'); });
      if (document.documentElement.scrollWidth > w) bad.push('siden er for bred');
      return bad;
    });
    assert.equal(await p.locator('.king').count() > 0, true);
    for (const h of ['hjem', 'saldo', 'saldo-statistik', 'styring-raad']) { await tab(p, h); assert.deepEqual(await over(), [], `${width} ${h}`); if (width === 390) await shot(p, `store-beloeb-${h}`); }
    await tab(p, 'saldo'); await p.locator('#saldo-list .row').first().click(); await p.waitForSelector('.sheet .stat');
    assert.deepEqual(await over(), [], `${width} person`);
  }));
  step('Store beløb og det røde tal passer på små telefoner');
}

// Listerne på "Giv bøde": kun siden ruller, resten foldes ud med "Vis alle", og de 5 senest brugte bøder står øverst med et ur.
async function typeListOnce() {
  const all = (await q('select id, title, sort from bk.fine_types where active')).sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title, 'da'));
  const used = [3, 40, 11, 25, 3, 50, 18, 7].map(i => all[i]);   // nr. 3 er brugt to gange
  for (const [i, t] of used.entries()) await q(`insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason, happened_on, created_at)
    values ($1, $2, 5, 1, 5, $3, $4, '', current_date, now() + $5 * interval '1 second')`, [t.id, t.title, id.Sofie, id.Lone, i]);
  const recent = [7, 18, 50, 3, 25].map(i => all[i].title);
  // Så mange kolleger, som der ventes i april
  for (let i = 1; i <= 34; i++) await q(`insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data) values ($1, $2, 'x', now(), $3)`,
    [randomUUID(), `kollega${i}@test.dk`, { name: `Kollega ${i}`, invite_code: code, area_id: String(areas[i % areas.length].id) }]);
  await Promise.all([390, 320].map(async (width) => {
    const p = await phone('Lone', { width });
    const shown = (l) => p.locator(`${l} .row:visible`).count();
    // Et rigtigt swipe med fingeren midt på listen skal flytte siden, og listen må aldrig rulle for sig selv
    const cdp = await p.context().newCDPSession(p);
    const swipe = async (l, dy) => {
      const b = await p.locator(l).boundingBox(), from = await p.evaluate(() => window.scrollY);
      const x = width / 2, y = Math.round(Math.min(Math.max(b.y + 60, 640), b.y + b.height - 10, 720));
      const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
      await touch('touchStart', { x, y });
      for (let i = 1; i <= 12; i++) { await touch('touchMove', { x, y: y + dy * i / 12 }); await p.waitForTimeout(16); }
      await p.waitForTimeout(80); await touch('touchEnd'); await p.waitForTimeout(150);
      assert.equal(await p.$eval(l, e => e.scrollTop), 0, 'listen ruller ikke for sig selv');
      return await p.evaluate(() => window.scrollY) - from;
    };
    const stepTop = (i) => p.evaluate(n => Math.round(document.querySelectorAll('.step-h')[n].getBoundingClientRect().top), i);
    await tab(p, 'giv');
    assert.equal(await shown('#give-people'), 5);
    // Chrome viser ikke fejlen: på iPhone kunne siden slet ikke rulle, da hjemmeskærm-appen havde overscroll-behavior på html (v1.15.3)
    const locks = await p.evaluate(() => {
      const root = document.documentElement; root.classList.add('ios-app');
      const r = [root, document.body].flatMap(e => { const c = getComputedStyle(e); return [c.overscrollBehaviorY, c.touchAction, c.overflowY === 'hidden' ? 'hidden' : 'auto']; });
      root.classList.remove('ios-app'); return r;
    });
    assert.ok(locks.every(v => v === 'auto'), 'intet må låse rulningen på iPhone: ' + locks);
    const n = (await one('select count(*)::int n from bk.profiles where active')).n;
    const people = await p.locator('#give-people .row').count();
    assert.ok(people >= n - 1 && people >= 39, 'alle kolleger er i listen: ' + people);
    assert.equal(await p.textContent('#give-people .show-all'), `Vis alle ${people} personer`);
    await shot(p, `giv-foldet-${width}`);
    assert.ok(await swipe('#give-people', -300) > 200, 'siden ruller, når man swiper på navnene');
    await p.click('#give-people .show-all');
    assert.equal(await shown('#give-people'), people);
    for (let i = 0; i < 3; i++) assert.ok(await swipe('#give-people', -500) > 350, 'siden ruller hele vejen gennem den lange liste');
    await p.click('#give-people .show-all'); await p.waitForTimeout(700);
    assert.equal(await shown('#give-people'), 5, 'Vis færre');
    await p.fill('[data-filter="#give-people"]', 'kollega 34');
    assert.equal(await shown('#give-people'), 1, 'søgning finder også dem, der ikke vises');
    assert.equal(await p.isVisible('#give-people .show-all'), false);
    await p.fill('[data-filter="#give-people"]', ''); assert.equal(await shown('#give-people'), 5);
    await p.click('#give-people .show-all'); await p.click(`#give-people [data-id="${id.Sofie}"]`); await p.waitForSelector('.picked'); await p.waitForTimeout(700);
    assert.ok(await stepTop(1) >= 18, 'overskriften "Hvilken bøde?" er ikke gemt under den grønne kant: ' + await stepTop(1));
    assert.equal(await shown('#give-types'), 8);
    await shot(p, `boedeliste-foldet-${width}`);
    await p.click('#give-types .show-all');
    assert.equal(await shown('#give-types'), all.length);
    const rows = await p.$$eval('#give-types .row', rs => rs.map(r => ({ t: r.querySelector('.t').textContent, clock: !!r.querySelector('.ico-clock'), h: r.offsetHeight })));
    assert.deepEqual(rows.filter(r => r.clock).map(r => r.t), recent, 'de 5 senest brugte, nyeste først');
    assert.deepEqual(rows.map(r => r.t), [...recent, ...all.map(t => t.title).filter(t => !recent.includes(t))], 'resten står i den faste rækkefølge');
    assert.ok(rows.every(r => r.h >= 44 && r.h < 62), 'rækkerne er lave, men til at ramme');
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'siden er ikke for bred');
    for (let i = 0; i < 3; i++) assert.ok(await swipe('#give-types', -500) > 350, 'siden ruller hele vejen gennem bødelisten');
    await shot(p, `boedeliste-${width}`);
    await p.click('#give-types .row >> nth=-1'); await p.waitForSelector('#give-total'); await p.waitForTimeout(700);
    assert.ok(await stepTop(2) >= 18 && await stepTop(2) < 700, 'man lander ved "Antal": ' + await stepTop(2));
    await p.click('[data-act=give-clear][data-k=type]');
    assert.equal(await shown('#give-types'), 8, 'listen er foldet sammen igen efter et valg');
  }));
  step('Giv bøde med 40 personer og hele bødelisten: kun siden ruller, "Vis alle", søgning, og de senest brugte øverst');
}

// Uafhængige dele samtidig; afstemningen og de store beløb tæller alles betalinger og bøder, så de kommer til sidst.
await Promise.all([season().then(settingsKept), amounts(), giveAgain().then(mobilePay)]);
await boxCount();
await bigNumbers();
await typeListOnce();
await browser.close(); await db.end();
assert.deepEqual(errors, [], 'fejl i appen');
console.log('E2E OK');
