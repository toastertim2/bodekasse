// Gennemspiller v1.16 i en telefon-browser: områdefarver, profilbilleder, podie og samme bødekonge,
// stempler, der slår ned, konfetti, når man er gældfri, og guiden "Sådan virker appen".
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

const code = (await one('select invite_code from bk.settings')).invite_code;
const area = Object.fromEntries((await q('select id, name from bk.areas')).map(a => [a.name, a.id]));
const AREA = { Tim: 'Cowboy/Asia', Anders: 'Pirat/bonde', Mette: 'Bagland', Kasper: 'Cowboy/Asia', Lone: 'Pirat/bonde', Sofie: 'Bagland' };
const id = {};
for (const [name, a] of Object.entries(AREA)) {
  id[name] = randomUUID();
  await q(`insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
           values ($1, $2, extensions.crypt('hemmelig123', extensions.gen_salt('bf')), now(), $3)`,
    [id[name], `${name.toLowerCase()}@test.dk`, { name, invite_code: code, area_id: String(area[a]) }]);
}
await q('update bk.profiles set is_council = true where id = $1', [id.Mette]);
await q('update bk.profiles set is_cashier = true where id = $1', [id.Kasper]);
await q(`update bk.settings set mobilepay_box = '1234AB', mobilepay_link = 'https://qr.mobilepay.dk/box/test/pay-in'`);
const type = await one('select id, title, amount from bk.fine_types where active and amount = 50 order by id limit 1');
const fine = async (to, by, amount, status = 'approved') => (await one(
  `insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason, happened_on, status, decided_by, decided_at)
   values ($1, $2, $3, 1, $4, $5, $6, '', current_date, $7, case when $7 = 'approved' then $6::uuid end, case when $7 = 'approved' then now() end) returning id`,
  [type.id, type.title, type.amount, amount, id[to], id[by], status])).id;
const paid = (who, amount) => q(`insert into bk.payments (user_id, amount, status, created_by, handled_by, handled_at) values ($1, $2, 'confirmed', $1, $3, now())`, [id[who], amount, id.Kasper]);

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--font-render-hinting=none'] });
const errors = [];
async function phone(name, { width = 390, ...opts } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'da-DK', timezoneId: 'Europe/Copenhagen', ...opts });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(`${name}: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  await page.goto(BASE);
  await page.fill('form[data-form=login] input[name=email]', `${name.toLowerCase()}@test.dk`);
  await page.fill('form[data-form=login] input[name=password]', 'hemmelig123');
  await page.click('form[data-form=login] button[type=submit]');
  await page.waitForSelector('.page-title');
  return page;
}
const tab = async (p, h) => { await p.evaluate(x => { location.hash = x; }, '#' + h); await p.waitForTimeout(150); };
const shot = (p, label) => p.waitForTimeout(250).then(() => p.screenshot({ path: `${OUT}v116-${label}.png` }));
// Hvor meget siden er bredere end telefonen (innerWidth kan ikke bruges: den vokser med, når siden er for bred)
const tooWide = async (p) => await p.evaluate(() => document.documentElement.scrollWidth) - p.viewportSize().width;
const again = async (p) => { await p.reload(); await p.waitForSelector('.page-title'); await p.waitForTimeout(350); };

// 1. Områdefarver: Cowboy/Asia gul, Bagland rød, Pirat/bonde blå, og profilbilleder på kort, i kommentarer og i Kasse
const COLOR = { 'Cowboy/Asia': ['ar-gul', 'rgb(245, 189, 0)'], Bagland: ['ar-roed', 'rgb(217, 58, 38)'], 'Pirat/bonde': ['ar-blaa', 'rgb(27, 127, 198)'] };
async function colours() {
  const f = await fine('Anders', 'Tim', 10);
  await q(`insert into bk.fine_comments (fine_id, user_id, body) values ($1, $2, 'Det var mig'), ($1, $3, 'Haha')`, [f, id.Anders, id.Sofie]);
  await q(`insert into bk.payments (user_id, amount, status, created_by) values ($1, 5, 'reported', $1)`, [id.Anders]);
  const tim = await phone('Tim');
  const jpg = await tim.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 24; const g = c.getContext('2d'); g.fillStyle = '#88aaff'; g.fillRect(0, 0, 24, 24); return c.toDataURL('image/jpeg', .7); });
  const an = await phone('Anders');
  await an.evaluate(async (d) => { const s = JSON.parse(localStorage.getItem('bodekasse-auth')); const r = await fetch('/rest/v1/rpc/save_avatar', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.access_token }, body: JSON.stringify({ p_data: d }) }); if (!r.ok) throw new Error(await r.text()); }, jpg);
  await an.context().close();
  await tab(tim, 'saldo'); await again(tim); await tim.waitForSelector('#saldo-list .av.pic');
  const seen = await tim.$$eval('#saldo-list .row', rs => rs.map(r => [r.querySelector('.t').textContent.trim(), r.querySelector('.av').className, getComputedStyle(r.querySelector('.av')).boxShadow]));
  assert.equal(seen.length, 6);
  for (const [n, cls, ring] of seen) { const [c, rgb] = COLOR[AREA[n]]; assert.ok(cls.split(' ').includes(c), `${n}: ${cls}`); assert.ok(ring.includes(rgb), `${n}: ${ring}`); }
  assert.equal(await tim.locator('.chips .ar-dot').count(), 3, 'prikker på områdeknapperne');
  await shot(tim, 'farver');
  await tab(tim, 'boeder');
  assert.equal(await tim.locator('.slip .stub .av.pic.ar-blaa img').count(), 1, 'profilbillede på bødekortet');
  await tim.click('.slip .slip-title'); await tim.waitForSelector('.sheet .cmt');
  assert.deepEqual(await tim.$$eval('.sheet .cmt .av', a => a.map(x => x.className)), ['av pic ar-blaa', 'av ar-roed'], 'profilbilleder ved kommentarer');
  await shot(tim, 'kommentarer');
  await tim.click('.sheet .x');
  await tab(tim, 'styring-kasse');
  assert.equal(await tim.locator('.row:has-text("Anders") .av.pic').count(), 1, 'profilbillede i Kasse');
  await tab(tim, 'styring-brugere');
  assert.equal(await tim.locator('#user-list .av.pic').count(), 1, 'profilbillede under Invitér og roller');
  // Et område uden for listen får ingen farve, og et omdøbt område beholder sin
  await q(`update bk.areas set name = 'Kontoret' where id = $1`, [area.Bagland]); await q(`update bk.areas set name = 'Cowboybyen' where id = $1`, [area['Cowboy/Asia']]);
  await tab(tim, 'saldo'); await again(tim);
  assert.equal(await tim.locator('#saldo-list .row:has-text("Sofie") .av').getAttribute('class'), 'av');
  assert.equal(await tim.locator('#saldo-list .row:has-text("Kasper") .av').getAttribute('class'), 'av ar-gul');
  await q(`update bk.areas set name = 'Bagland' where id = $1`, [area.Bagland]); await q(`update bk.areas set name = 'Cowboy/Asia' where id = $1`, [area['Cowboy/Asia']]);
  await q('delete from bk.payments'); await tim.context().close();
  step('Områdefarver og profilbilleder på bødekort, i kommentarer, i Kasse og under Invitér');
}

// 2. Bødekongen er den med flest bøder, både på Hjem, på podiet og i trofæerne
async function kings() {
  await fine('Mette', 'Tim', 500);   // flest kroner, men kun én bøde
  const tim = await phone('Tim');
  await tab(tim, 'saldo-rangliste');
  assert.equal(await tim.locator('.podium').count(), 0, 'med to personer er der ikke noget podie');
  assert.match(await tim.textContent('#kings-n .row.rank'), /Mette.*Månedens bødekonge/s, 'lige mange bøder: flest kroner vinder');
  await fine('Anders', 'Tim', 10); await fine('Anders', 'Tim', 10); await fine('Lone', 'Tim', 20); await fine('Lone', 'Tim', 20); await fine('Kasper', 'Tim', 30);
  await again(tim);
  await tab(tim, 'hjem');
  assert.match(await tim.textContent('.king'), /Anders.*30 kr\. i .*3.*bøder/s);
  await tab(tim, 'saldo-rangliste');
  const pods = await tim.$$eval('.podium .pod', ps => ps.map(p => [p.className, p.querySelector('.pod-n').textContent.trim(), p.querySelector('.pod-b span').textContent, p.getBoundingClientRect().left]));
  assert.deepEqual(pods.map(p => p.slice(0, 3)), [['pod p1', 'Anders', '3 bøder'], ['pod p2', 'Lone', '2 bøder'], ['pod p3', 'Mette', '1 bøde']]);
  assert.ok(pods[1][3] < pods[0][3] && pods[0][3] < pods[2][3], 'nr. 1 står i midten, nr. 2 til venstre');
  assert.match(await tim.textContent('.pod.p1'), /Månedens bødekonge/);
  assert.deepEqual(await tim.$$eval('#kings-n .row.rank .rk', r => r.map(x => x.textContent)), ['4'], 'nr. 4 står i listen under podiet');
  assert.match(await tim.textContent('#kings-kr .row.rank'), /Mette/, 'listen med kroner er stadig efter kroner');
  assert.ok(!(await tim.textContent('#kings-kr')).includes('bødekonge'), 'kun én bødekonge på siden');
  await shot(tim, 'podie');
  await tim.click('.pod.p1'); await tim.waitForSelector('.sheet .trophies');
  assert.match(await tim.textContent('.sheet .trophies'), /Bødekonge gennem tiden.*Flest bøder i alt: 3/s);
  await tim.context().close();
  step('Samme bødekonge på Hjem, podiet og i trofæerne');
}

// 3. Stempler: de slår ned, når bøden får et nyt, og kun én gang
async function stamps() {
  const own = await fine('Lone', 'Tim', 15, 'pending');
  const lone = await phone('Lone');
  await tab(lone, 'boeder');
  const mark = `.stamp[data-stamp="${own}"]`;
  assert.equal(await lone.locator('.stamp.slam').count(), 0, 'første besøg: ingen bevægelse');
  await q(`update bk.fines set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [own, id.Mette]);
  await lone.addInitScript(() => { window.widest = 0; (function look() { if (document.documentElement) window.widest = Math.max(window.widest, document.documentElement.scrollWidth); requestAnimationFrame(look); })(); });
  await lone.goto('about:blank'); await lone.goto(`${BASE}/#boeder`); await lone.waitForSelector(mark + '.slam');
  assert.equal(await lone.textContent(mark), 'Godkendt');
  assert.equal(await lone.locator('.stamp.slam').count(), 1, 'kun den bøde, der er ændret');
  await lone.waitForTimeout(600);
  assert.equal(await lone.evaluate(() => window.widest), 390, 'siden bliver ikke bredere, mens stemplet slår ned');
  await again(lone);
  assert.equal(await lone.locator('.stamp.slam').count(), 0, 'kun første gang');
  await lone.context().close();

  const wait = await fine('Kasper', 'Tim', 25, 'pending');
  const mette = await phone('Mette');
  await tab(mette, 'styring-raad');
  await mette.click(`[data-act=decide][data-id="${wait}"][data-ok="1"]`);
  await mette.click('.sheet form[data-form=decide] button[type=submit]');
  await mette.waitForSelector('.sheet .stamp.approved.slam:has-text("Godkendt")');
  await shot(mette, 'stempel');
  await mette.waitForSelector('.toast.show:has-text("Bøden er godkendt")');
  await mette.waitForSelector('.sheet', { state: 'detached' });
  assert.equal(await mette.locator('main .stamp.slam').count(), 0, 'den slår ikke ned igen på listen');
  // Giver man en bøde, slår stemplet ned på kvitteringen
  await tab(mette, 'giv');
  await mette.click('#give-people [data-act=give-to]:has-text("Tim")'); await mette.click('#give-types .row >> nth=0');
  await mette.click('form[data-form=give] button[type=submit]');
  await mette.waitForSelector('.done .stamp.approved.slam');
  await shot(mette, 'kvittering');
  await mette.context().close();
  step('Stemplet slår ned på kortet, når man godkender, og når man giver en bøde');
}

// 4. Konfetti: kun når man har betalt det sidste
async function debt() {
  const confetti = (p) => p.locator('.confetti').count();
  await fine('Sofie', 'Tim', 40);
  const sofie = await phone('Sofie');
  assert.equal(await confetti(sofie), 0);
  await paid('Sofie', 15); await again(sofie);
  assert.equal(await confetti(sofie), 0, 'skylder stadig 25 kr.');
  await paid('Sofie', 25);
  await sofie.reload(); await sofie.waitForSelector('.confetti', { state: 'attached' });
  await sofie.waitForSelector('.toast.show:has-text("Du er gældfri!")');
  await sofie.waitForTimeout(500); await shot(sofie, 'konfetti');
  assert.equal(await sofie.evaluate(() => { const c = document.querySelector('.confetti'); return !c || getComputedStyle(c).pointerEvents; }), 'none', 'man kan trykke igennem den');
  await sofie.waitForSelector('.confetti', { state: 'detached' });
  await again(sofie);
  assert.equal(await confetti(sofie), 0, 'kun én gang');
  // Slettes den sidste bøde, eller er den sat på pause, er der ingen fest
  const f = await fine('Sofie', 'Tim', 60); await again(sofie);
  await q(`insert into bk.objections (fine_id, user_id, reason, old_amount) values ($1, $2, 'Det var ikke mig', 60)`, [f, id.Sofie]); await again(sofie);
  assert.equal(await confetti(sofie), 0, 'indsigelse');
  await q(`update bk.fines set status = 'annulled', decided_by = $2, decision_note = 'Fejl' where id = $1`, [f, id.Mette]); await again(sofie);
  assert.equal(await confetti(sofie), 0, 'slettet');
  assert.equal(await sofie.locator('.toast.show').count(), 0);
  await sofie.context().close();
  // Har man slået bevægelser fra på telefonen, kommer kun beskeden
  await fine('Sofie', 'Tim', 10);
  const rolig = await phone('Sofie', { reducedMotion: 'reduce' });
  await paid('Sofie', 10); await rolig.reload();
  await rolig.waitForSelector('.toast.show:has-text("Du er gældfri!")');
  assert.equal(await confetti(rolig), 0);
  await rolig.context().close();
  step('Konfetti kun, når man har betalt det sidste, og kun én gang');
}

// 5. Guiden: åbnes fra Hjem og Min profil, og alt, den nævner, findes i appen
async function guide() {
  const late = await one(`select id, title, amount from bk.fine_types where title ilike 'For sen betaling%'`);
  await q('update bk.settings set late_fee_enabled = true, late_fee_type_id = $1, artig_enabled = false', [late.id]);
  const lone = await phone('Lone');
  await lone.waitForSelector('.tip:has-text("Er du ny i bødekassen?")');
  await lone.click('.guide-link'); await lone.waitForSelector('.guide');
  assert.equal(new URL(lone.url()).hash, '#guide');
  assert.equal(await lone.locator('.guide details[open]').count(), 0);
  await shot(lone, 'guide');
  await lone.click('[data-guide=betal] summary');
  assert.match(await lone.textContent('[data-guide=betal] .fold-b'), /1234AB/);
  await lone.locator('[data-guide=betal]').scrollIntoViewIfNeeded(); await shot(lone, 'guide-betal');
  // Det, man har åbnet, bliver ved med at være åbent, når appen henter nyt i baggrunden
  await lone.evaluate(() => { const t = Date.now; Date.now = () => t() + 60000; document.dispatchEvent(new Event('visibilitychange')); });
  await lone.waitForTimeout(700);
  assert.deepEqual(await lone.$$eval('.guide details[open]', d => d.map(x => x.dataset.guide)), ['betal']);
  await lone.evaluate(() => document.querySelectorAll('.guide details').forEach(d => { d.open = true; }));
  const text = await lone.textContent('main');
  assert.ok(text.includes(`${late.title}: ${late.amount} kr.`), 'beløbet kommer fra bødelisten');
  assert.ok(!/Artig/.test(text), 'en automatisk bøde, der er slået fra, er ikke med');
  assert.ok(!/Styring|Afstem|Registrér|Annullér bøden|Indstillinger/.test(text), 'kun det, en almindelig bruger kan');
  for (const [n, a] of [['Mette', 'Bøderådet'], ['Kasper', 'Kasserer'], ['Tim', 'Administrator']]) assert.match(text, new RegExp(`${a}[^]*?${n}`));
  assert.equal(await tooWide(lone), 0);
  // Knapperne, som guiden nævner, findes med præcis de navne
  await fine('Lone', 'Tim', 35);
  const wait = await fine('Sofie', 'Lone', 35, 'pending');
  await q(`insert into bk.payments (user_id, amount, status, created_by) values ($1, 5, 'reported', $1)`, [id.Lone]);
  await tab(lone, 'hjem'); await again(lone);
  assert.equal(await lone.locator('.tip:has-text("Er du ny")').count(), 0, 'når man har set guiden, er tippet væk');
  const has = async (sel, t) => assert.ok(await lone.locator(sel).filter({ hasText: t }).count(), `${t} findes`);
  for (const t of ['Mine bøder', 'Bøder jeg har givet', 'Mine betalinger']) await has('.fold h2', t);
  await has('.todo-card', 'Venter på dig'); await has('.sec-h h2', 'Bødekassen'); await has('.sec-h h2', 'Månedens bødekonge');
  await has('[data-act=withdraw-pay]', 'Træk tilbage');
  await lone.click('.balance [data-act=pay]'); await has('.sheet a.btn', 'Åbn MobilePay'); await has('.sheet button', 'Jeg har betalt'); await lone.click('.sheet .x');
  await tab(lone, 'boeder'); await has('.fbtn', 'Filtre'); await has('.slip .linkbtn', 'Gør indsigelse');
  await has(`.slip:has([data-stamp="${wait}"]) .btn`, 'Ret'); await has(`.slip:has([data-stamp="${wait}"]) .btn`, 'Træk tilbage');
  await tab(lone, 'giv'); await lone.click('#give-people .row >> nth=0'); await has('.add-more option', '+ Tilføj en person mere');
  await lone.click('#give-types .row >> nth=0'); await has('button[type=submit]', 'Send forslag til bøderådet');
  await lone.click('form[data-form=give] button[type=submit]'); await lone.waitForSelector('.done .stamp.pending.slam'); await has('[data-act=give-undo]', 'Fortryd');
  await tab(lone, 'hjem'); await lone.click('.me-btn'); await lone.click('.sheet .prof-guide'); await lone.waitForSelector('.guide');
  assert.equal(await lone.locator('.sheet').count(), 0, 'Min profil lukker, når guiden åbner');
  await lone.click('.back'); await lone.waitForSelector('.balance');
  await lone.context().close();
  step('Guiden kan åbnes fra Hjem og Min profil, og knapperne, den nævner, findes');
}

// 6. Intet stikker ud til siden på en lille telefon, heller ikke i mørkt tema
async function small() {
  const p = await phone('Tim', { width: 320, colorScheme: 'dark' });
  for (const v of ['hjem', 'boeder', 'saldo', 'saldo-rangliste', 'saldo-statistik', 'styring-kasse', 'styring-brugere', 'guide']) {
    await tab(p, v); await p.evaluate(() => document.querySelectorAll('details').forEach(d => { d.open = true; }));
    assert.equal(await tooWide(p), 0, v);
    const out = await p.$$eval('.pod-b > *, .slip-title, .g-b p', els => els.filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map(e => e.textContent));
    assert.deepEqual(out, [], v);
  }
  await tab(p, 'saldo-rangliste'); await shot(p, 'podie-320');
  await p.context().close();
  step('Passer på en telefon, der er 320 punkter bred');
}

try {
  for (const run of [colours, kings, stamps, debt, guide, small]) await run();
  assert.deepEqual(errors, []);
  console.log('Alt i orden');
} finally { await browser.close(); await db.end(); }
