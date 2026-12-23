// Gennemspiller appen i en rigtig browser på telefonstørrelse med flere brugere.
// Kræver: test/reset-db.sh rigtig  og  node test/mock-supabase.mjs 54321
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import pg from 'pg';

const BASE = 'http://localhost:54321';
const OUT = new URL('./out/', import.meta.url).pathname;
await mkdir(OUT, { recursive: true });
const db = new pg.Pool({ host: '127.0.0.1', user: 'postgres', password: 'postgres', database: 'bktest' });
const INVITE = (await db.query('select invite_code from bk.settings')).rows[0].invite_code;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--font-render-hinting=none'] });
const errors = [];
async function phone(name, scheme = 'light') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'da-DK', timezoneId: 'Europe/Copenhagen', colorScheme: scheme });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', e => errors.push(`${name}: ${e.message}`));
  page.name = name;
  return page;
}
let n = 0;
const shot = async (page, label, full = false) => { n++; await page.waitForTimeout(250); await page.screenshot({ path: `${OUT}${String(n).padStart(2, '0')}-${label}.png`, fullPage: full }); };
const step = (t) => console.log('•', t);

async function signup(page, { name, email, area, viaLink = true }) {
  await page.goto(viaLink ? `${BASE}/?kode=${INVITE}` : BASE);
  if (!viaLink) { await page.click('button[data-mode=signup]'); await page.fill('input[name=code]', INVITE); }
  await page.fill('input[name=name]', name);
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', 'hemmelig123');
  await page.locator('input[name=code]').blur();
  await page.waitForSelector('#area-field:not([hidden])');
  if (area) await page.selectOption('select[name=area]', { label: area });
  await page.click('form[data-form=signup] button[type=submit]');
  await page.waitForSelector('.page-title');
}

// 1. Tim opretter sig via invitationslinket og bliver admin
const tim = await phone('Tim');
await tim.goto(`${BASE}/?kode=${INVITE}`);
await tim.waitForSelector('form[data-form=signup]');
assert.equal(await tim.inputValue('input[name=code]'), INVITE, 'koden fra linket er udfyldt');
assert.ok(!tim.url().includes('kode='), 'koden fjernes fra adresselinjen');
await tim.waitForSelector('#area-field:not([hidden])');
await shot(tim, 'opret-bruger');
// Fejl: intet område valgt
await tim.fill('input[name=name]', 'Tim');
await tim.fill('input[name=email]', 'tim@test.dk');
await tim.fill('input[name=password]', 'hemmelig123');
await tim.click('form[data-form=signup] button[type=submit]');
await tim.waitForSelector('#auth-err:not([hidden])');
assert.match(await tim.textContent('#auth-err'), /område/);
await tim.selectOption('select[name=area]', { label: 'Bagland' });
await tim.click('form[data-form=signup] button[type=submit]');
await tim.waitForSelector('.page-title');
step('Tim oprettet');
await shot(tim, 'tim-forside', true);
assert.ok(await tim.isVisible('a.tab[href="#styring"]'), 'admin ser Styring');

// 2. Tim sætter MobilePay op
await tim.click('a.tab[href="#styring"]');
await tim.click('a[href="#styring-indstillinger"]');
await tim.fill('input[name=box]', '6395 ff');
await tim.fill('input[name=link]', 'https://qr.mobilepay.dk/box/test/pay-in');
await tim.click('form[data-form=settings] button[type=submit]');
await tim.waitForSelector('.toast.show');
assert.equal((await db.query('select mobilepay_box from bk.settings')).rows[0].mobilepay_box, '6395FF');
await shot(tim, 'indstillinger', true);
step('MobilePay sat op');

// 3. Kolleger opretter sig
const anders = await phone('Anders');
await signup(anders, { name: 'Anders B', email: 'anders@test.dk', area: 'Cowboy/Asia' });
const mette = await phone('Mette');
await signup(mette, { name: 'Mette K', email: 'mette@test.dk', area: 'Pirat/bonde', viaLink: false });
const kasper = await phone('Kasper', 'dark');
await signup(kasper, { name: 'Kasper', email: 'kasper@test.dk', area: 'Bagland' });
// Navn der allerede findes
const dup = await phone('Dublet');
await dup.goto(`${BASE}/?kode=${INVITE}`);
await dup.fill('input[name=name]', 'mette k'); await dup.fill('input[name=email]', 'x@test.dk'); await dup.fill('input[name=password]', 'hemmelig123');
await dup.locator('input[name=code]').blur(); await dup.waitForSelector('#area-field:not([hidden])'); await dup.selectOption('select[name=area]', { index: 1 });
await dup.click('form[data-form=signup] button[type=submit]');
await dup.waitForSelector('#auth-err:not([hidden])');
assert.match(await dup.textContent('#auth-err'), /allerede i brug/);
await dup.context().close();
step('Anders, Mette, Kasper oprettet; dublet-navn afvist');

// 4. Tim giver roller
await tim.reload(); await tim.waitForSelector('.page-title');
await tim.goto(`${BASE}/#styring-brugere`); await tim.waitForSelector('#user-list');
await shot(tim, 'brugere', true);
await tim.click('#user-list .row:has-text("Mette K")');
await tim.check('.sheet input[name=council]');
await shot(tim, 'person-admin');
await tim.click('.sheet form[data-form=roles] button[type=submit]');
await tim.waitForSelector('.toast.show');
await tim.click('#user-list .row:has-text("Kasper")');
await tim.check('.sheet input[name=cashier]');
await tim.click('.sheet form[data-form=roles] button[type=submit]');
await tim.waitForSelector('.toast.show');
const roles = (await db.query(`select name, is_council, is_cashier from bk.profiles order by name`)).rows;
assert.ok(roles.find(r => r.name === 'Mette K').is_council);
assert.ok(roles.find(r => r.name === 'Kasper').is_cashier);
step('Roller givet');

// 5. Anders giver Mette en bøde: 12 minutter for sent
await anders.reload(); await anders.waitForSelector('.page-title');
await anders.click('a.tab[href="#giv"]');
await anders.fill('input[data-filter="#give-people"]', 'met');
await anders.click('#give-people .row:has-text("Mette K")');
await anders.fill('input[data-filter="#give-types"]', 'pr. minut');
await anders.click('#give-types .row:visible >> nth=0');
await anders.fill('input[name=qty]', '12');
await anders.fill('textarea[name=reason]', 'Kom 12 minutter for sent til morgenbriefingen');
assert.equal(await anders.textContent('#give-total'), '24 kr.');
assert.ok(!(await anders.isVisible('input[name=approve]')), 'almindelige brugere ser ikke "godkend med det samme"');
// iPhone gør datofelter 32px for brede, hvis den indbyggede stil ikke er slået fra. Chrome har ikke fejlen, så her tjekkes reglen.
const dateField = (page, form) => page.$eval(`form[data-form=${form}]`, f => {
  const d = f.querySelector('input[type=date]'), t = f.querySelector('textarea');
  return { appearance: getComputedStyle(d).appearance, date: d.getBoundingClientRect().width, text: t.getBoundingClientRect().width };
});
let df = await dateField(anders, 'give');
assert.ok(df.appearance === 'none' && df.date === df.text, 'datofeltet er lige så bredt som tekstfeltet: ' + JSON.stringify(df));
await shot(anders, 'giv-boede', true);
await anders.click('form[data-form=give] button[type=submit]');
await anders.waitForSelector('.done');
await shot(anders, 'giv-boede-sendt');
// Anders giver sig selv en bøde
await anders.click('[data-act=give-again]');
await anders.click('#give-people .row:has-text("(dig selv)")');
await anders.fill('input[data-filter="#give-types"]', 'madspild');
await anders.click('#give-types .row:visible >> nth=0');
await anders.fill('textarea[name=reason]', 'Smed halvdelen af frokosten ud');
await anders.click('form[data-form=give] button[type=submit]');
await anders.waitForSelector('.done');
step('Anders har givet to bøder');

// 6. Mette (bøderåd) godkender Anders' forslag. Sin egen bøde må hun godkende, men ikke afvise
await mette.reload(); await mette.waitForSelector('.page-title');
assert.ok(await mette.isVisible('a.todo[href="#styring-raad"]'), 'rådet ser opgaven på forsiden');
await shot(mette, 'mette-forside', true);
await mette.click('a.todo[href="#styring-raad"]');
await mette.waitForSelector('.slip');
const metteOwn = mette.locator('.slip:has-text("Kom 12 minutter")');
assert.equal(await metteOwn.locator('[data-act=decide][data-ok="0"]').count(), 0, 'Mette kan ikke afvise sin egen bøde');
assert.equal(await metteOwn.locator('[data-act=decide][data-ok="1"]').count(), 1, 'Mette må godkende sin egen bøde');
assert.match(await metteOwn.locator('.slip-meta').textContent(), /Fra Anders B · givet i dag kl\. \d\d\.\d\d/, 'tidspunkt vises');
await shot(mette, 'boederaad', true);
await mette.click('.slip:has-text("Smed halvdelen") [data-act=decide][data-ok="1"]');
await mette.fill('.sheet input[name=amount]', '20');
await mette.fill('.sheet textarea[name=note]', 'Dobbelt, det er anden gang');
await shot(mette, 'godkend-ark');
await mette.click('.sheet button[type=submit]');
await mette.waitForSelector('.toast.show');
// Mette giver Anders en bøde og godkender med det samme
await mette.click('a.tab[href="#giv"]');
await mette.click('#give-people .row:has-text("Anders B")');
await mette.fill('input[data-filter="#give-types"]', 'telefon');
await mette.click('#give-types .row:visible >> nth=0');
assert.ok(await mette.isChecked('input[name=approve]'));
await mette.click('form[data-form=give] button[type=submit]');
await mette.waitForSelector('.done');
assert.match(await mette.textContent('.done h2'), /givet/);
step('Mette har godkendt og givet en bøde');

// 7. Tim godkender bøden til Mette
await tim.goto(`${BASE}/#styring-raad`); await tim.reload(); await tim.waitForSelector('.slip');
await tim.click('.slip:has-text("Kom 12 minutter") [data-act=decide][data-ok="1"]');
await tim.click('.sheet button[type=submit]');
await tim.waitForSelector('.toast.show');
step('Tim godkendte bøden til Mette');

// 8a. Anders trykker på en bøde under Bøder og kan betale den derfra
await anders.click('a.tab[href="#boeder"]'); await anders.reload(); await anders.waitForSelector('.slip');
assert.match(await anders.textContent('.payall'), /Du skylder 70 kr\.\s*fordelt på 2 bøder/);
await shot(anders, 'boeder-betal-alle');
assert.match(await anders.textContent('.slip:has-text("Madspild") [data-act=pay-fine]'), /Betal 20 kr\./);
assert.equal(await anders.locator('.slip:has-text("Mette K fik") [data-act=pay-fine]').count(), 0, 'andres bøder kan ikke betales herfra');
await anders.click('.slip:has-text("Madspild") .slip-title');
await anders.waitForSelector('.sheet .slip');
await anders.click('.sheet [data-act=pay-fine]');
await anders.waitForSelector('.paybox');
assert.equal(await anders.inputValue('.sheet input[name=amount]'), '20');
const paySheet = await anders.textContent('.sheet');
assert.match(paySheet, /Anders B – Madspild/);
assert.match(paySheet, /Alt du skylder\s*70 kr\./);
await anders.click('.sheet [data-act=pay-amt][data-v="70"]');
assert.equal(await anders.inputValue('.sheet input[name=amount]'), '70', 'Alt du skylder vælger hele beløbet');
assert.match(await anders.textContent('#pay-amt'), /70 kr\./);
assert.equal(await anders.textContent('#pay-msg'), 'Bøde – Anders B', 'beskeden nævner ikke én bøde, når man betaler det hele');
await shot(anders, 'betal-alt-valgt');
await anders.click('.sheet [data-act=pay-amt][data-v="20"]');
assert.equal(await anders.inputValue('.sheet input[name=amount]'), '20');
await shot(anders, 'betal-boede-ark');
await anders.click('.sheet .x');
step('Betal direkte fra en bøde');

// 8. Anders betaler
await anders.click('a.tab[href="#hjem"]'); await anders.reload(); await anders.waitForSelector('.balance');
assert.match(await anders.textContent('.balance .big'), /70 kr\./);
await shot(anders, 'anders-forside', true);
await anders.click('[data-act=pay]');
await anders.waitForSelector('.paybox');
assert.match(await anders.textContent('.paybox'), /6395FF/);
await shot(anders, 'betal-ark');
await anders.fill('.sheet input[name=amount]', '60');
await anders.click('.sheet button[type=submit]');
await anders.waitForSelector('.toast.show');
await anders.waitForSelector('.balance .wait');
assert.match(await anders.textContent('.balance .wait'), /60 kr\. venter/);
step('Anders meldte 60 kr. betalt');

// 9. Kasper (kasserer, mørk tilstand) bekræfter
await kasper.reload(); await kasper.waitForSelector('.page-title');
await kasper.goto(`${BASE}/#styring-kasse`); await kasper.waitForSelector('.stats');
await shot(kasper, 'kasse-moerk', true);
await kasper.click('[data-act=handle-pay]');
await kasper.click('.sheet button[data-ok="1"]');
await kasper.waitForSelector('.toast.show');
await kasper.click('[data-act=register-pay]');
await kasper.selectOption('.sheet select[name=user]', { label: 'Mette K (skylder 24 kr.)' });
await kasper.fill('.sheet input[name=amount]', '24');
await kasper.click('.sheet button[type=submit]');
await kasper.waitForSelector('.toast.show');
step('Kasper bekræftede og registrerede kontanter');

// 10. Status på bøderne og saldo
await anders.reload(); await anders.waitForSelector('.balance');
assert.match(await anders.textContent('.balance .big'), /10 kr\./);
await anders.click('a.tab[href="#boeder"]'); await anders.waitForSelector('.slip');
const stamps = await anders.$$eval('.stamp', els => els.map(e => e.textContent.trim()));
assert.ok(stamps.includes('Betalt') && stamps.includes('Godkendt'), 'stempler: ' + stamps.join(','));
await shot(anders, 'boeder', true);
await anders.click('a.tab[href="#saldo"]'); await anders.waitForSelector('#saldo-list');
await shot(anders, 'saldo', true);
const saldoRows = await anders.$$eval('#saldo-list .row', rs => rs.map(r => r.innerText.replace(/\s+/g, ' ')));
assert.ok(saldoRows.some(r => r.includes('Anders B') && r.includes('10 kr.')), saldoRows.join(' | '));
assert.ok(saldoRows.some(r => r.includes('Tim') && r.includes('Admin')), 'Tim vises som admin: ' + saldoRows.join(' | '));
assert.ok(saldoRows.some(r => r.includes('Mette K') && r.includes('Bøderåd')), 'Mette vises som bøderåd: ' + saldoRows.join(' | '));
await anders.click('#saldo-list .row:has-text("Mette K")');
await shot(anders, 'person-saldo');
await anders.click('.sheet .x');
step('Saldo og status passer');

// 10b. Afvisning kræver en begrundelse og ses under Fjernede bøder
await anders.click('a.tab[href="#giv"]');
await anders.click('[data-act=give-again]').catch(() => {});
await anders.fill('input[data-filter="#give-people"]', 'kasp');
await anders.click('#give-people .row:has-text("Kasper")');
await anders.fill('input[data-filter="#give-types"]', 'brok');
await anders.click('#give-types .row:visible >> nth=0');
await anders.click('form[data-form=give] button[type=submit]');
await anders.waitForSelector('.done');
await tim.goto(`${BASE}/#styring-raad`); await tim.reload(); await tim.waitForSelector('.slip');
await tim.click('.slip:has-text("Kasper") [data-act=decide][data-ok="0"]');
await tim.click('.sheet button[type=submit]');
await tim.waitForSelector('.sheet .err:not([hidden])');
assert.match(await tim.textContent('.sheet .err'), /hvorfor/);
await tim.fill('.sheet textarea[name=note]', 'Det var en joke');
await tim.click('.sheet button[type=submit]');
await tim.waitForSelector('.toast.show');
await tim.goto(`${BASE}/#styring-fjernet`); await tim.waitForSelector('#removed-list');
const removed = await tim.textContent('#removed-list');
assert.match(removed, /Afvist af Tim/); assert.match(removed, /Hvorfor: Det var en joke/);
await shot(tim, 'fjernede-boeder', true);
step('Afvisning med begrundelse vises under Fjernede bøder');

// 10c. Regneark og bøde for sen betaling
await tim.goto(`${BASE}/#hjem`); await tim.waitForSelector('.tip:has-text("Tid til backup")');
await tim.goto(`${BASE}/#styring-regneark`); await tim.waitForSelector('[data-act=export]');
assert.match(await tim.textContent('.backup-line'), /ikke hentet regnearket endnu/);
const [dl] = await Promise.all([tim.waitForEvent('download'), tim.click('[data-act=export][data-k=boeder]')]);
assert.match(dl.suggestedFilename(), /^boeder-\d{4}-\d\d-\d\d\.csv$/);
const csv = (await import('node:fs')).readFileSync(await dl.path(), 'utf8');
assert.ok(csv.startsWith('\ufeffNr;Givet;Skete;Modtager'), csv.slice(0, 60));
assert.ok(csv.includes('Det var en joke') && csv.includes('Afvist'), 'regnearket har afvisningen');
await tim.waitForSelector('.backup-line:has-text("Sidst hentet")');
assert.ok((await db.query('select last_export_at from bk.settings')).rows[0].last_export_at, 'hentningen bliver husket');
assert.match(await tim.textContent('.backup-line'), /Næste påmindelse/);
assert.equal(await tim.evaluate(() => localStorage.getItem('bk.export-pending')), '', 'hentningen er gemt på serveren');
await tim.click('.snooze [data-act=export-snooze][data-d="7"]'); await tim.waitForSelector('.toast.show:has-text("udskudt")');
assert.equal(Number((await db.query(`select round(extract(epoch from export_next_at - now()) / 86400) d from bk.settings`)).rows[0].d), 7, 'udskudt en uge');
// Nåede kaldet ikke frem (iPhone sætter appen på pause, når filen åbner), prøves det igen ved næste start
await db.query(`update bk.settings set last_export_at = null, export_next_at = now()`);
await tim.evaluate(() => localStorage.setItem('bk.export-pending', '1'));
await tim.reload(); await tim.waitForSelector('[data-act=export]'); await tim.waitForTimeout(600);
assert.ok((await db.query('select last_export_at from bk.settings')).rows[0].last_export_at, 'hentningen bliver gemt ved næste start');
await shot(tim, 'regneark');
await tim.goto(`${BASE}/#hjem`); await tim.waitForSelector('.balance');
assert.equal(await tim.locator('.tip:has-text("Tid til backup")').count(), 0, 'påmindelsen forsvinder, når regnearket er hentet');
await tim.goto(`${BASE}/#styring-indstillinger`); await tim.waitForSelector('form[data-form=late-fee]');
assert.match(await tim.inputValue('form[data-form=late-fee] select[name=type]'), /\d+/, 'bøden for sen betaling er valgt');
await tim.click('[data-act=run-late-fee]');
await tim.click('.sheet [data-act=run-late-fee][data-confirmed="1"]');
await tim.waitForSelector('.toast.show');
const late = (await db.query(`select count(*)::int n from bk.fines where proposer_id is null`)).rows[0].n;
assert.ok(late > 0, 'automatiske bøder er givet');
await tim.waitForSelector('form[data-form=late-fee]');
await shot(tim, 'sen-betaling', true);
step(`Regneark hentet, ${late} bøder for sen betaling givet`);

// 10d. Artigbøden: valgt automatisk, og en kørsel nu giver ingen (alle er nye i denne måned)
await tim.waitForSelector('form[data-form=artig]');
const artigSel = await tim.inputValue('form[data-form=artig] select[name=type]');
const artigTitle = (await db.query('select title from bk.fine_types where id = $1', [artigSel])).rows[0].title;
assert.equal(artigTitle, 'Artigbøde', 'Artigbøden er valgt');
await tim.click('[data-act=run-artig]');
await tim.click('.sheet [data-act=run-artig][data-confirmed="1"]');
await tim.waitForFunction(() => /Artigbøde/.test(document.querySelector('.toast.show')?.textContent || ''), null, { timeout: 8000 })
  .catch(async () => assert.fail('Forkert besked: ' + await tim.textContent('.toast')));
assert.match(await tim.textContent('.toast'), /Ingen skulle have Artigbøden/);
const artigN = (await db.query(`select count(*)::int n from bk.fines where fine_type_id = $1`, [artigSel])).rows[0].n;
assert.equal(artigN, 0, 'nye brugere får ikke Artigbøde for sidste måned');
await tim.waitForSelector('form[data-form=artig]');
await tim.evaluate(() => document.querySelector('form[data-form=artig]').scrollIntoView());
await shot(tim, 'artigboede');
step('Artigbøden er sat op og tjekket');

// 10e. Mette (bøderådet) annullerer den automatiske bøde: den står som SLETTET, og Tim får besked
const lateRecipient = (await db.query(`select p.name from bk.fines f join bk.profiles p on p.id = f.recipient_id where f.proposer_id is null and f.status = 'approved' limit 1`)).rows[0].name;
assert.notEqual(lateRecipient, 'Mette K');
await mette.goto(`${BASE}/#boeder`); await mette.reload(); await mette.waitForSelector('.slip');
const lateSlip = mette.locator('.slip', { hasText: 'For sen betaling' }).first();
await lateSlip.locator('[data-act=annul]').click();
await mette.fill('.sheet textarea[name=note]', 'Han havde betalt kontant');
await mette.click('.sheet button[type=submit]');
await mette.waitForSelector('.slip .stamp.deleted');
assert.equal((await mette.textContent('.slip .stamp.deleted')).trim().toLowerCase(), 'slettet');
await mette.locator('.slip.st-deleted').first().scrollIntoViewIfNeeded();
await shot(mette, 'slettet-boede');
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.todo.alert');
assert.match(await tim.textContent('.todo.alert'), /1\s*bøde er slettet/);
assert.match(await tim.textContent('a.tab[href="#styring"] .badge'), /\d/);
await shot(tim, 'admin-besked');
await tim.click('.todo.alert');
await tim.waitForSelector('#removed-list .tag.red');
assert.match(await tim.textContent('#removed-list'), /Slettet af Mette K/i);
await shot(tim, 'fjernede-ny');
await tim.waitForTimeout(500);
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.balance');
assert.equal(await tim.locator('.todo.alert').count(), 0, 'beskeden er væk, når den er set');
step('Slettet bøde: rødt SLETTET-stempel og besked til admin, der forsvinder når den er set');

// 11. Glemt kode: Tim laver midlertidig kode til Anders
await tim.goto(`${BASE}/#styring-brugere`); await tim.reload(); await tim.waitForSelector('#user-list');
await tim.click('#user-list .row:has-text("Anders B")');
await tim.click('.sheet [data-act=reset-pw]');
const temp = await tim.inputValue('.sheet input[name=pw]');
await tim.click('.sheet button[type=submit]');
await tim.waitForSelector('.sheet .code-show');
await shot(tim, 'midlertidig-kode');
const anders2 = await phone('Anders2');
await anders2.goto(BASE);
await anders2.fill('input[name=email]', 'anders@test.dk'); await anders2.fill('input[name=password]', 'hemmelig123');
await anders2.click('form[data-form=login] button[type=submit]');
await anders2.waitForSelector('#auth-err:not([hidden])');
assert.match(await anders2.textContent('#auth-err'), /Forkert/);
await anders2.fill('input[name=password]', temp);
await anders2.click('form[data-form=login] button[type=submit]');
await anders2.waitForSelector('.sheet form[data-form=my-pw]');
await shot(anders2, 'vaelg-egen-kode');
await anders2.fill('.sheet input[name=pw]', 'minegenkode1'); await anders2.fill('.sheet input[name=pw2]', 'minegenkode1');
await anders2.click('.sheet button[type=submit]');
await anders2.waitForSelector('.toast.show');
assert.equal((await db.query(`select must_change_password from bk.profiles where name = 'Anders B'`)).rows[0].must_change_password, false);
step('Midlertidig kode og ny kode virker');

// 12. Admin-sider
await tim.goto(`${BASE}/#styring-liste`); await tim.waitForSelector('#type-list');
await shot(tim, 'boedeliste');
await tim.goto(`${BASE}/#styring-log`); await tim.waitForSelector('.page-title');
await shot(tim, 'log', true);
const lp = await phone('Login');
await lp.goto(BASE); await lp.waitForSelector('form[data-form=login]');
await shot(lp, 'log-ind');
const narrow = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, locale: 'da-DK' });
const np = await narrow.newPage();
await np.goto(BASE); await np.fill('input[name=email]', 'tim@test.dk'); await np.fill('input[name=password]', 'hemmelig123');
await np.click('form[data-form=login] button[type=submit]'); await np.waitForSelector('.balance');
const overflow = await np.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
assert.ok(overflow <= 0, 'intet vandret overløb på 320px: ' + overflow);
await np.screenshot({ path: `${OUT}99-smal-320.png` });

// 13. Rækker med knapper: på telefonen kan man swipe, og den valgte knap holdes synlig.
//     Med mus (computer) brydes de over flere linjer, så intet bliver skåret af.
const rowInfo = (page, sel) => page.$eval(sel, row => {
  const r = row.getBoundingClientRect(), on = row.querySelector('.on')?.getBoundingClientRect();
  const all = [...row.children].map(c => c.getBoundingClientRect());
  return { cls: row.className, over: row.scrollWidth - row.clientWidth, onVisible: !on || (on.left >= r.left - 1 && on.right <= r.right + 1),
           allVisible: all.every(c => c.left >= r.left - 1 && c.right <= r.right + 1), lines: new Set(all.map(c => Math.round(c.top))).size };
});
await np.goto(`${BASE}/#boeder`); await np.waitForSelector('.fbtn');
assert.ok(await np.isHidden('#fpanel'), 'filtrene er gemt bag en knap');
await np.click('.fbtn'); await np.waitForSelector('#fpanel .chips');
let ri = await rowInfo(np, '#fpanel .chips');
assert.ok(ri.allVisible && ri.over <= 0, 'telefon: alle filtre ses i panelet: ' + JSON.stringify(ri));
await np.click('#fpanel .chip:last-child'); await np.waitForSelector('.fbtn .n');
assert.equal((await np.textContent('.fbtn .n')).trim(), '1');
assert.match(await np.textContent('.result-line'), /Afvist/);
await np.screenshot({ path: `${OUT}99-smal-filtre.png` });
await np.click('#fpanel [data-act=filters-toggle]'); await np.waitForSelector('#fpanel', { state: 'hidden' });
assert.match(await np.textContent('.result-line'), /Afvist/, 'valgte filtre ses, når panelet er lukket');
await np.click('.result-line [data-act=fines-reset]'); await np.waitForSelector('.fbtn:not(.on)');
await np.goto(`${BASE}/#styring-regneark`); await np.waitForSelector('.subnav');
ri = await rowInfo(np, '.subnav');
assert.ok(ri.onVisible, 'Styring-menuen viser den valgte side: ' + JSON.stringify(ri));
await np.screenshot({ path: `${OUT}99-smal-menu.png` });
const desk = await browser.newContext({ viewport: { width: 640, height: 800 }, locale: 'da-DK', colorScheme: 'dark' });
const dp = await desk.newPage();
await dp.goto(BASE); await dp.fill('input[name=email]', 'tim@test.dk'); await dp.fill('input[name=password]', 'hemmelig123');
await dp.click('form[data-form=login] button[type=submit]'); await dp.waitForSelector('.balance');
await dp.goto(`${BASE}/#boeder`); await dp.click('.fbtn'); await dp.waitForSelector('#fpanel .chips');
ri = await rowInfo(dp, '#fpanel .chips');
assert.ok(ri.allVisible && ri.over <= 0, 'computer: alle filtre ses: ' + JSON.stringify(ri));
await dp.screenshot({ path: `${OUT}99-computer-filtre.png` });
await dp.goto(`${BASE}/#styring-raad`); await dp.waitForSelector('.subnav');
ri = await rowInfo(dp, '.subnav');
assert.ok(ri.allVisible && ri.over <= 0, 'computer: hele Styring-menuen ses: ' + JSON.stringify(ri));
await dp.screenshot({ path: `${OUT}99-computer-styring.png` });
step('Knaprækker kan swipes på telefonen og ses helt på computeren');

// 14. Overblik over bødekassen på Hjem: i kassen + venter + mangler = godkendte bøder
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.kasse');
const parts = await tim.$$eval('.kasse .legend b', bs => bs.map(b => Number(b.textContent.replace(/\D/g, ''))));
const approvedSum = (await db.query(`select coalesce(sum(amount), 0)::int n from bk.fines where status = 'approved'`)).rows[0].n;
const confirmedSum = (await db.query(`select coalesce(sum(amount), 0)::int n from bk.payments where status = 'confirmed'`)).rows[0].n;
assert.equal(parts[0], confirmedSum, 'i kassen = bekræftede betalinger');
assert.equal(parts.reduce((a, b) => a + b, 0), approvedSum, 'delene giver bøderne i alt: ' + parts);
await tim.$eval('.kasse', el => el.scrollIntoView({ block: 'center' }));
await shot(tim, 'hjem-boedekassen');
step(`Overblik på Hjem: ${parts.join(' + ')} = ${approvedSum} kr.`);

// 15. Indsigelse: Anders gør indsigelse, Mette (som gav bøden) kan ikke afgøre den, Tim afviser, og bøden bliver dobbelt
const pid = async (name) => (await db.query('select id from bk.profiles where name = $1', [name])).rows[0].id;
const radioType = (await db.query(`select id from bk.fine_types where title = 'Glemt radio'`)).rows[0].id;
await db.query(`insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason, happened_on, status, decided_by, decided_at)
  values ($1, 'Glemt radio', 50, 1, 50, $2, $3, 'Radioen lå i bilen', current_date, 'approved', $3, now())`, [radioType, await pid('Anders B'), await pid('Mette K')]);
await anders2.goto(`${BASE}/#boeder`); await anders2.reload(); await anders2.waitForSelector('.slip');
const radio = anders2.locator('.slip', { hasText: 'Radioen lå i bilen' });
await radio.locator('[data-act=object]').click();
await anders2.waitForSelector('.sheet form[data-form=object]');
assert.match(await anders2.textContent('.sheet'), /skal du betale\s*100 kr\. i stedet for 50 kr\./);
await shot(anders2, 'indsigelse-ark');
await anders2.click('.sheet button[type=submit]');
assert.match(await anders2.textContent('.sheet .err'), /Skriv, hvorfor/);
await anders2.fill('.sheet textarea[name=reason]', 'Jeg havde ikke radio den dag');
await anders2.click('.sheet button[type=submit]');
await anders2.waitForSelector('.slip .stamp.objection');
assert.equal(await radio.locator('[data-act=pay-fine]').count(), 0, 'bøden skal ikke betales, mens indsigelsen venter');
assert.equal(await radio.locator('[data-act=object]').count(), 0, 'kun én indsigelse');
await radio.scrollIntoViewIfNeeded(); await shot(anders2, 'indsigelse-venter');
await db.query(`update bk.profiles set is_elder = true where name = 'Mette K'`);
await mette.goto(`${BASE}/#styring-indsigelser`); await mette.reload(); await mette.waitForSelector('.slip .obj');
assert.equal(await mette.locator('.slip:has(.obj) [data-act=judge]').count(), 0, 'den, der gav bøden, kan ikke afgøre indsigelsen');
assert.match(await mette.textContent('.slip:has(.obj)'), /Du gav bøden/);
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.balance');
assert.match(await tim.textContent('#app'), /1\s*indsigelse venter på ældsterådet/);
await kasper.goto(`${BASE}/#styring-indsigelser`); await kasper.reload(); await kasper.waitForSelector('.page-title');
assert.equal(await kasper.locator('.subnav a[href="#styring-indsigelser"]').count(), 0, 'kun ældsterådet og bøderådet ser Indsigelser');
await db.query(`update bk.profiles set is_elder = false where name = 'Mette K'`);
await mette.goto(`${BASE}/#styring-indsigelser`); await mette.reload(); await mette.waitForSelector('.slip .obj');
assert.equal(await mette.locator('[data-act=judge]').count(), 0, 'bøderådet kan se, men ikke afgøre');
assert.match(await mette.textContent('.lead'), /ældsterådet, der afgør/);
await shot(mette, 'indsigelser-boederaad');
await tim.click('.todo[href="#styring-indsigelser"]'); await tim.waitForSelector('.slip .obj');
await shot(tim, 'indsigelse-raadet');
await tim.click('.slip:has(.obj) [data-act=judge][data-ok="0"]');
await tim.fill('.sheet textarea[name=note]', 'Radioen var skrevet ud til dig');
await shot(tim, 'indsigelse-afvis');
await tim.click('.sheet button[type=submit]');
await tim.waitForSelector('.toast.show');
const radioRow = (await db.query(`select f.amount, o.status from bk.fines f join bk.objections o on o.fine_id = f.id where f.reason = 'Radioen lå i bilen'`)).rows[0];
assert.deepEqual([radioRow.amount, radioRow.status], [100, 'rejected']);
await anders2.goto(`${BASE}/#boeder`); await anders2.reload(); await anders2.waitForSelector('.slip .obj.lost');
assert.match(await radio.textContent(), /fordoblet fra 50 kr\. til 100 kr\.(?!\.)/);
assert.match(await radio.locator('[data-act=pay-fine]').textContent(), /Betal 100 kr\./);
step('Indsigelse: kun én, giveren kan ikke afgøre den, afvist = dobbelt beløb');

// 16. Kommentarer og reaktioner
await kasper.goto(`${BASE}/#boeder`); await kasper.reload(); await kasper.waitForSelector('.slip');
const kslip = kasper.locator('.slip', { hasText: 'Radioen lå i bilen' });
assert.match(await kslip.locator('.social1').textContent(), /Reagér.*Kommentér/s);
await kslip.locator('.social1').click();
await kasper.waitForSelector('.sheet form[data-form=comment]');
await kasper.fill('.sheet textarea[name=body]', 'Klassisk Anders 😅');
await kasper.click('.sheet form[data-form=comment] button[type=submit]');
await kasper.waitForSelector('.sheet .cmt');
assert.match(await kasper.textContent('.sheet .cmt'), /Kasper.*Klassisk Anders/s);
await kasper.click('.sheet [data-act=react][data-e="😂"]');
await kasper.waitForSelector('.sheet .rx.on');
await kasper.waitForTimeout(400);
const rxNow = async () => (await db.query(`select emoji from bk.reactions where active order by emoji`)).rows.map(r => r.emoji);
assert.deepEqual(await rxNow(), ['😂']);
await shot(kasper, 'kommentarer-ark');
await kasper.click('.sheet .x');
await kasper.waitForSelector('.slip .social1.on');
assert.match(await kslip.locator('.social1').textContent(), /😂\s*1.*💬\s*1/s);
await kslip.scrollIntoViewIfNeeded(); await shot(kasper, 'kort-med-reaktioner');
await kslip.locator('.social1').click(); await kasper.waitForSelector('.sheet .rx-pick');
await kasper.click('.sheet [data-act=react][data-e="🤥"]'); await kasper.waitForTimeout(500);
assert.deepEqual(await rxNow(), ['😂', '🤥'].sort(), 'man kan give flere reaktioner, også den lange næse');
assert.equal(await kasper.locator('.sheet .rx.on').count(), 2);
await kasper.click('.sheet [data-act=react][data-e="🤥"]'); await kasper.waitForTimeout(500);
assert.deepEqual(await rxNow(), ['😂'], 'tryk igen fjerner kun den reaktion');
await kasper.click('.sheet [data-act=react][data-e="😂"]'); await kasper.waitForTimeout(500);
assert.deepEqual(await rxNow(), []);
await kasper.click('.sheet .x');
await anders2.goto(`${BASE}/#boeder`); await anders2.reload(); await anders2.waitForSelector('.slip');
await radio.locator('.slip-title').click();
await anders2.waitForSelector('.sheet .cmt');
assert.equal(await anders2.locator('.sheet [data-act=hide-comment]').count(), 0, 'man kan ikke fjerne andres kommentarer');
await anders2.click('.sheet .x');
step('Kommentarer og reaktioner virker');

// 17. Påmindelse dagen før d. 1., bøderådet ser Fjernede bøder og kan tilføje til bødelisten
await db.query(`create or replace function bk.today() returns date language sql stable set search_path = '' as $$ select date '2026-12-31' $$`);
await anders2.goto(`${BASE}/#hjem`); await anders2.reload(); await anders2.waitForSelector('.balance');
await anders2.waitForSelector('.tip.remind');
assert.match(await anders2.textContent('.tip.remind'), /I morgen d\. 1\..*\(50 kr\.\)\. Du skylder \d+ kr\. lige nu\./s);
await shot(anders2, 'paamindelse');
await db.query(`create or replace function bk.today() returns date language sql stable set search_path = '' as $$ select (now() at time zone 'Europe/Copenhagen')::date $$`);
await mette.goto(`${BASE}/#styring-fjernet`); await mette.reload(); await mette.waitForSelector('#removed-list');
await mette.goto(`${BASE}/#styring-liste`); await mette.waitForSelector('#type-list');
await mette.click('[data-act=edit-type]:not([data-id])');
await mette.fill('.sheet input[name=title]', 'Glemt vandflaske'); await mette.fill('.sheet input[name=amount]', '15');
await mette.click('.sheet button[type=submit]'); await mette.waitForSelector('.toast.show');
assert.equal((await db.query(`select amount from bk.fine_types where title = 'Glemt vandflaske'`)).rows[0].amount, 15);
await tim.goto(`${BASE}/#styring-brugere`); await tim.reload(); await tim.waitForSelector('#user-list');
await tim.click('#user-list .row:has-text("Kasper")');
await tim.check('.sheet input[name=elder]');
await tim.click('.sheet form[data-form=roles] button[type=submit]'); await tim.waitForSelector('.toast.show');
assert.equal((await db.query(`select is_elder from bk.profiles where name = 'Kasper'`)).rows[0].is_elder, true);
await tim.goto(`${BASE}/#saldo`); await tim.waitForSelector('#saldo-list');
assert.match(await tim.textContent('#saldo-list .row:has-text("Kasper")'), /Kasserer.*Ældsteråd/s);
step('Påmindelse dagen før, bøderådet ser Fjernede bøder og kan tilføje bøder, og Ældsteråd kan vælges');

// 18. Push: indstillingen ses under Min profil, og et link fra en notifikation åbner bøden
await db.query(`update bk.push_config set vapid_public = 'BPecGLgfxSFPsn5pmQ3ZpvB4eCImAeIutZOanQ9d04B0S47Ec8Jr_SELliQ5cfaKoi8cmqUNVjLoQDmlkoU7Tq4'`);
await tim.context().grantPermissions(['notifications'], { origin: BASE });
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.balance');
await tim.click('.me-btn'); await tim.waitForSelector('#push-sec');
assert.match(await tim.textContent('#push-sec'), /Få besked på telefonen/);
await shot(tim, 'push-profil');
// Udseende: Lys/Mørk huskes efter genindlæsning, Som telefonen følger telefonen
const bodyBg = (pg) => pg.evaluate(() => getComputedStyle(document.body).backgroundColor);
await tim.click('[data-act=theme][data-v=dark]'); assert.equal(await bodyBg(tim), 'rgb(15, 31, 20)');
await shot(tim, 'udseende-moerk');
await tim.reload(); await tim.waitForSelector('.balance'); assert.equal(await bodyBg(tim), 'rgb(15, 31, 20)');
await tim.click('.me-btn'); await tim.waitForSelector('#push-sec');
await tim.click('[data-act=theme][data-v=light]'); assert.equal(await bodyBg(tim), 'rgb(243, 248, 236)');
await tim.click('[data-act=theme][data-v=auto]');
await tim.click('#push-sec [data-act=push-on]');
await tim.waitForFunction(() => { const s = document.querySelector('#push-sec'); const t = document.querySelector('.toast.show'); return (t && /slået til/.test(t.textContent)) || (s && !s.querySelector('.err').hidden); }, null, { timeout: 15000 });
const pushOkNow = (await db.query('select count(*)::int n from bk.push_subs where active')).rows[0].n;
if (pushOkNow) {
  await tim.waitForSelector('#push-sec [data-act=push-test]');
  await tim.click('#push-sec [data-act=push-test]'); await tim.waitForSelector('.toast.show');
  assert.equal((await db.query(`select count(*)::int n from bk.push_queue where tag = 'test'`)).rows[0].n, 1);
} else {
  assert.match(await tim.textContent('#push-sec .err'), /\S/, 'en forståelig fejl vises');
}
await shot(tim, 'push-efter');
await tim.click('.sheet .x');
const linkFine = (await db.query(`select id from bk.fines where reason = 'Radioen lå i bilen'`)).rows[0].id;
// Via en tom side, så linket åbnes i en ny indlæsning (ellers kan appen nå at bruge det, før siden genindlæses)
await tim.goto('about:blank'); await tim.goto(`${BASE}/#boede-${linkFine}`);
await tim.waitForSelector('.sheet .slip');
assert.match(await tim.textContent('.sheet'), /Radioen lå i bilen/);
assert.equal(await tim.evaluate(() => location.hash), '#boeder');
// Valg af notifikationer (telefonen lader som om, den allerede har sagt ja)
const mp = await phone('MettePush');
await mp.context().addInitScript(() => {
  const fake = { endpoint: 'https://push.example.com/mette', toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } }; }, unsubscribe: async () => true };
  Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
  navigator.serviceWorker.getRegistration = async () => ({ pushManager: { getSubscription: async () => fake } });
});
await mp.goto(BASE); await mp.fill('input[name=email]', 'mette@test.dk'); await mp.fill('input[name=password]', 'hemmelig123');
await mp.click('form[data-form=login] button[type=submit]'); await mp.waitForSelector('.balance');
await mp.waitForTimeout(500);
await mp.click('.me-btn'); await mp.waitForSelector('#push-sec .prefs');
const prefBoxes = await mp.$$eval('#push-sec [data-pref]', bs => bs.map(b => [b.dataset.pref, b.checked]));
assert.deepEqual(Object.fromEntries(prefBoxes), { boede: true, indsigelse: true, paamindelse: true, betaling: false, kommentar: false, givet: false, forslag: true, opgoerelse: true, naevnt: true, reaktion: false, ugens: true }, JSON.stringify(prefBoxes));
await mp.check('#push-sec [data-pref=kommentar]');
await mp.waitForSelector('.toast.show');
assert.equal((await db.query(`select push_prefs->>'kommentar' k from bk.profiles where name = 'Mette K'`)).rows[0].k, 'true');
assert.equal((await db.query(`select count(*)::int n from bk.push_subs s join bk.profiles p on p.id = s.user_id where p.name = 'Mette K' and s.active`)).rows[0].n, 1, 'telefonen er gemt igen efter login');
await shot(mp, 'push-valg');
step(`Push: indstilling i profilen (${pushOkNow ? 'telefonen blev tilmeldt' : 'testbrowseren har ingen push-tjeneste'}), og links åbner bøden`);

// 18b. Rangliste og statistik
await tim.goto(`${BASE}/#saldo-rangliste`); await tim.waitForSelector('.row.rank');
const kingsDb = (await db.query(`select p.name, count(*)::int n, sum(f.amount)::int s from bk.fines f join bk.profiles p on p.id = f.recipient_id
  where f.status = 'approved' and f.created_at >= date_trunc('month', now() at time zone 'Europe/Copenhagen') at time zone 'Europe/Copenhagen'
  group by p.name order by n desc, s desc, p.name limit 1`)).rows[0];   // flest bøder, og flest kroner ved lige mange
assert.ok(kingsDb, 'der er bøder i denne måned');
const first = await tim.textContent('#kings-n :is(.pod.p1, .row.rank)');
assert.match(first, new RegExp(kingsDb.name.split(' ')[0]));
assert.match(first, /Månedens bødekonge/);
await shot(tim, 'rangliste');
await tim.click('[data-act=stat-period][data-p=alt]'); await tim.waitForSelector('.chip.on[data-p=alt]');
await tim.click('.subnav a[href="#saldo-statistik"]'); await tim.waitForSelector('.big-fine');
assert.match(await tim.textContent('main'), /Mest givne bøder/);
assert.match(await tim.textContent('main'), /Områder/);
await shot(tim, 'statistik', true);
await tim.goto(`${BASE}/#hjem`); await tim.waitForSelector('.king');
assert.match(await tim.textContent('.king'), new RegExp(kingsDb.name.split(' ')[0]));
step('Rangliste (bødekonge og bødegivere), statistik (bøder, områder, måneder) og månedens bødekonge på Hjem');

// 18c. Profilbillede, bødehistorik, søgning og filtre
await tim.click('.me-btn'); await tim.waitForSelector('#av-sec');
await tim.setInputFiles('#av-sec input[type=file]', new URL('../app/icons/icon-512.png', import.meta.url).pathname);
await tim.waitForSelector('#crop-cv');
await tim.locator('#crop-zoom').fill('60');
const st = await tim.locator('#crop-stage').boundingBox();
await tim.mouse.move(st.x + 140, st.y + 140); await tim.mouse.down(); await tim.mouse.move(st.x + 100, st.y + 170, { steps: 5 }); await tim.mouse.up();
await shot(tim, 'profilbillede-udsnit');
await tim.click('[data-act=crop-save]');
await tim.waitForSelector('.toast.show');
await tim.waitForSelector('.me-btn img');
assert.equal((await db.query(`select count(*)::int n from bk.avatars a join bk.profiles p on p.id = a.user_id where p.name = 'Tim' and a.data like 'data:image/jpeg;base64,%'`)).rows[0].n, 1, 'billedet er gemt');
await shot(tim, 'profilbillede');
await tim.click('.sheet .x');
const ap = await phone('MetteBillede');
await ap.goto(BASE); await ap.fill('input[name=email]', 'mette@test.dk'); await ap.fill('input[name=password]', 'hemmelig123');
await ap.click('form[data-form=login] button[type=submit]'); await ap.waitForSelector('.balance');
await ap.goto(`${BASE}/#saldo`); await ap.waitForSelector('#saldo-list .row:has-text("Tim") img');
step('Profilbillede: man vælger et billede, det gemmes lille, og kollegerne ser det');
const andersId = (await db.query(`select id from bk.profiles where name = 'Anders B'`)).rows[0].id;
await tim.goto(`${BASE}/#saldo`); await tim.waitForSelector('#saldo-list');
await tim.click(`#saldo-list .row[data-id="${andersId}"]`); await tim.waitForSelector('.sheet .facts');
const sheetTxt = await tim.textContent('.sheet');
assert.match(sheetTxt, /Bødehistorik/); assert.match(sheetTxt, /Værste måned/); assert.match(sheetTxt, /Har givet/);
await shot(tim, 'boedehistorik');
await tim.click('.sheet .x');
await tim.goto(`${BASE}/#boeder`); await tim.click('.fbtn'); await tim.waitForSelector('.filters');
await tim.selectOption('select[data-ff=fwho]', andersId); await tim.waitForSelector('.result-line');
const andersN = (await db.query(`select count(*)::int n from bk.fines where recipient_id = $1`, [andersId])).rows[0].n;
assert.match(await tim.textContent('.result-line'), new RegExp(`Anders B${andersN} bøde`));
await tim.fill('input[data-fsearch]', 'zzzingenting'); await tim.waitForSelector('.result-line:has-text("Ingen bøder passer")');
await tim.fill('input[data-fsearch]', ''); await tim.click('[data-act=fines-reset]'); await tim.waitForSelector('#fine-list');
assert.equal(await tim.$('.result-line'), null);
await tim.selectOption('select[data-ff=fperiod]', 'maaned'); await tim.waitForSelector('.result-line');
await shot(tim, 'filtre');
await tim.click('[data-act=fines-reset]'); await tim.click('.fbtn'); await tim.waitForSelector('#fpanel', { state: 'hidden' });
step('Bødehistorik med værste måned, og søgning og filtre på person, bødetype og periode');

// 18d. Samme bøde til flere personer
await tim.goto(`${BASE}/#giv`); await tim.waitForSelector('#give-people');
await tim.click('#give-people .row:has-text("Kasper")');
const metteId = (await db.query(`select id from bk.profiles where name = 'Mette K'`)).rows[0].id;
await tim.selectOption('select[data-give-add]', metteId);
await tim.waitForSelector('[data-act=give-more-del]');
await tim.fill('input[data-filter="#give-types"]', 'madspild');
await tim.click('#give-types .row:visible >> nth=0');
await tim.fill('textarea[name=reason]', 'Smed begge en hel pizza ud');
assert.match(await tim.textContent('form[data-form=give] button[type=submit]'), /Giv bøden til 2 personer/);
await shot(tim, 'giv-flere', true);
await tim.click('form[data-form=give] button[type=submit]');
await tim.waitForSelector('.done');
assert.match(await tim.textContent('.done'), /Bøderne er givet[\s\S]*Kasper og Mette K/);
const both = (await db.query(`select p.name, f.status from bk.fines f join bk.profiles p on p.id = f.recipient_id where f.reason = 'Smed begge en hel pizza ud' order by p.name`)).rows;
assert.deepEqual(both.map(r => [r.name, r.status]), [['Kasper', 'approved'], ['Mette K', 'approved']]);
step('Samme bøde til flere personer på én gang');

// 18e. Ret en bøde: giveren mens den venter (fra kortene på Hjem), bøderådet også når den er godkendt
await tim.goto(`${BASE}/#boeder`); await tim.waitForSelector('.slip');
await tim.locator('.slip', { hasText: 'Smed begge en hel pizza ud' }).filter({ hasText: 'Kasper' }).locator('.slip-title').click();
await tim.waitForSelector('.sheet [data-act=edit-fine]');
await tim.click('.sheet [data-act=edit-fine]'); await tim.waitForSelector('form[data-form=edit-fine]');
df = await dateField(tim, 'edit-fine');
assert.ok(df.appearance === 'none' && df.date === df.text, 'også når man retter en bøde: ' + JSON.stringify(df));
const base = Number(await tim.getAttribute('input[data-edit-qty]', 'data-base'));
await tim.fill('input[data-edit-qty]', '2');
assert.equal(Number(await tim.inputValue('form[data-form=edit-fine] input[name=amount]')), base * 2, 'beløbet følger antallet');
await tim.fill('form[data-form=edit-fine] textarea[name=reason]', 'Smed en hel pizza ud, to gange');
await shot(tim, 'ret-boede');
await tim.click('form[data-form=edit-fine] button[type=submit]');
await tim.waitForSelector('.toast.show:has-text("rettet")');
const kRow = (await db.query(`select f.amount, f.quantity, f.reason, f.status from bk.fines f join bk.profiles p on p.id = f.recipient_id where p.name = 'Kasper' and f.reason like 'Smed en hel pizza%'`)).rows[0];
assert.deepEqual(kRow, { amount: base * 2, quantity: 2, reason: 'Smed en hel pizza ud, to gange', status: 'approved' });
await anders2.goto(`${BASE}/#giv`); await anders2.reload(); await anders2.waitForSelector('#give-people');
await anders2.click('#give-people .row:has-text("Kasper")');
await anders2.fill('input[data-filter="#give-types"]', 'madspild');
await anders2.click('#give-types .row:visible >> nth=0');
await anders2.fill('textarea[name=reason]', 'Første tekst');
await anders2.click('form[data-form=give] button[type=submit]');
await anders2.waitForSelector('.done, #give-err:not([hidden])');
assert.ok(await anders2.isVisible('.done'), 'Anders kunne ikke give bøden: ' + (await anders2.textContent('#give-err').catch(() => '')) + ' / ' + (await anders2.textContent('form[data-form=give]').catch(() => '')).slice(0, 300));
await anders2.goto(`${BASE}/#hjem`); await anders2.waitForSelector('.fold[data-fold=givet]');
assert.equal(await anders2.getAttribute('.fold[data-fold=givet]', 'open'), null, 'kortene er lukkede fra start');
await anders2.click('.fold[data-fold=givet] summary');
await anders2.waitForSelector('.fold[data-fold=givet] [data-act=edit-fine]');
await shot(anders2, 'hjem-kort');
await anders2.click('.fold[data-fold=givet] [data-act=edit-fine]'); await anders2.waitForSelector('form[data-form=edit-fine]');
await anders2.fill('form[data-form=edit-fine] textarea[name=reason]', 'Rettet tekst');
await anders2.click('form[data-form=edit-fine] button[type=submit]'); await anders2.waitForSelector('.toast.show:has-text("rettet")');
assert.equal((await db.query(`select status from bk.fines where reason = 'Rettet tekst'`)).rows[0].status, 'pending');
await anders2.reload(); await anders2.waitForSelector('.fold[data-fold=givet]');
assert.notEqual(await anders2.getAttribute('.fold[data-fold=givet]', 'open'), null, 'et åbnet kort bliver ved med at være åbent');
step('Ret en bøde (giveren mens den venter, bøderådet når den er godkendt), og kort på Hjem man kan åbne');

// 19. Tal på app-ikonet, "Giv bøde" fra en persons side og @nævn i kommentarer
const fakeBadge = () => { window.__badge = null; navigator.setAppBadge = async (n) => { window.__badge = n; }; navigator.clearAppBadge = async () => { window.__badge = 0; }; };
const dbBadge = async (name) => (await db.query(`select bk.badge_count(id) n from bk.profiles where name = $1`, [name])).rows[0].n;
for (const [page, name] of [[tim, 'Tim'], [anders2, 'Anders B'], [kasper, 'Kasper']]) {
  await page.addInitScript(fakeBadge);
  await page.goto(`${BASE}/#hjem`); await page.reload(); await page.waitForSelector('.balance');
  await page.waitForFunction(() => window.__badge !== null);
  assert.equal(await page.evaluate(() => window.__badge), await dbBadge(name), `${name}: samme tal i appen som i push-beskederne`);
  const nb = await dbBadge(name);
  if (nb) assert.equal(Number(await page.textContent('.todo-card .todo-total')), nb, `${name}: kortet "Venter på dig" viser det samme tal`);
  else assert.equal(await page.$('.todo-card'), null);
  if (name === 'Anders B') await shot(page, 'venter-paa-dig');
}
assert.ok(await dbBadge('Tim') + await dbBadge('Anders B') > 0, 'der er noget at vise');
await tim.goto(`${BASE}/#saldo`); await tim.waitForSelector('#saldo-list');
await tim.click('#saldo-list .row:has-text("Kasper")'); await tim.waitForSelector('.sheet [data-act=give-person]');
assert.equal((await tim.textContent('.sheet [data-act=give-person]')).trim(), 'Giv Kasper en bøde');
await shot(tim, 'person-giv-boede');
await tim.click('.sheet [data-act=give-person]'); await tim.waitForSelector('.picked');
assert.equal(new URL(tim.url()).hash, '#giv');
assert.match(await tim.textContent('.picked'), /Kasper/);
assert.equal(await tim.$('.sheet-wrap:not([hidden]) .sheet'), null, 'arket er lukket');
await tim.click('.picked [data-act=give-clear]');
await tim.goto(`${BASE}/#boeder`); await tim.waitForSelector('.slip');
await tim.locator('.slip .social1').first().click(); await tim.waitForSelector('.sheet .cmt-form');
await db.query('truncate bk.push_queue');
// Send ligger inde i kommentarfeltet, under teksten, også når kommentaren er lang
const cmtBox = () => tim.evaluate(() => { const r = (q) => document.querySelector('.sheet .cmt-box' + q).getBoundingClientRect(), b = r(''), t = r(' textarea'), s = r(' button[type=submit]');
  return { inside: s.left > b.left && s.right < b.right && s.bottom < b.bottom, free: s.top >= t.bottom, h: t.height }; });
const cmtShort = await cmtBox();
assert.ok(cmtShort.inside && cmtShort.free, 'Send er inde i feltet uden at dække teksten');
await tim.fill('.sheet .cmt-form textarea', 'En lang kommentar, der fylder flere linjer. '.repeat(6));
const cmtLong = await cmtBox();
assert.ok(cmtLong.inside && cmtLong.free && cmtLong.h > cmtShort.h, 'feltet vokser med teksten, og Send bliver inde i det');
await tim.fill('.sheet .cmt-form textarea', '');
await tim.click('.sheet .cmt-form textarea'); await tim.keyboard.type('Hej @Met');
await tim.waitForSelector('.sheet .ment-list:not([hidden]) .ment-opt');
assert.deepEqual(await tim.$$eval('.sheet .ment-opt', bs => bs.map(b => b.lastElementChild.textContent.trim())), ['Mette K']);
await shot(tim, 'naevn-forslag');
await tim.click('.sheet .ment-opt');
assert.equal(await tim.inputValue('.sheet .cmt-form textarea'), 'Hej @Mette K ');
assert.ok(await tim.$('.sheet .ment-list[hidden]'), 'listen lukker, når man har valgt');
await tim.keyboard.type('kig lige her');
await tim.click('.sheet .cmt-form button[type=submit]');
await tim.waitForSelector('.sheet .cmt-b .ment');
assert.equal(await tim.textContent('.sheet .cmt-b .ment'), '@Mette K');
const mq = (await db.query(`select q.title from bk.push_queue q join bk.profiles p on p.id = q.user_id where p.name = 'Mette K'`)).rows.map(r => r.title);
assert.deepEqual(mq, ['Tim nævnte dig'], 'Mette får én besked om, at hun er nævnt');
await shot(tim, 'naevn-kommentar');
await tim.click('.sheet .x');
step('Tal på app-ikonet passer med serveren, "Giv bøde" fra en persons side, og @nævn i kommentarer');

// 20. Fortryd, én samlet bødeliste med de senest brugte først, Godkend alle og afstemning af kassen, ugens bøde og streaks
await tim.goto(`${BASE}/#giv`); await tim.reload(); await tim.waitForSelector('#give-people');
await tim.click('#give-people [data-act=give-to]:has-text("Kasper")');
await tim.waitForSelector('#give-types .ico-clock');
const listed = await tim.$$eval('#give-types .row', rs => rs.map(r => ({ id: r.dataset.id, title: r.querySelector('.t').textContent, clock: !!r.querySelector('.ico-clock'), h: r.getBoundingClientRect().height })));
const typesDb = (await db.query('select id, title from bk.fine_types where active')).rows;
const usedDb = (await db.query(`select f.fine_type_id id from bk.fines f join bk.profiles p on p.id = f.proposer_id join bk.fine_types t on t.id = f.fine_type_id
  where p.name = 'Tim' and t.active group by 1 order by max(f.created_at) desc limit 5`)).rows.map(r => String(r.id));
assert.deepEqual(listed.map(r => r.id).sort(), typesDb.map(t => String(t.id)).sort(), 'alle bøder står på listen præcis én gang');
assert.deepEqual(listed.filter(r => r.clock).map(r => r.id), usedDb, 'uret står på de senest brugte, nyeste først');
assert.ok(listed.slice(0, usedDb.length).every(r => r.clock), 'de senest brugte står øverst');
assert.ok(listed.every(r => r.h >= 44 && r.h < 62), 'rækkerne er lave, men til at ramme: ' + listed.map(r => r.h));
assert.equal(await tim.isVisible('.recent-hint'), true);
await tim.locator('[data-filter="#give-types"]').scrollIntoViewIfNeeded(); await shot(tim, 'samlet-boedeliste');
await tim.fill('[data-filter="#give-types"]', 'radio'); await tim.waitForTimeout(100);
const hits = await tim.$$eval('#give-types .row', rs => rs.filter(r => r.offsetParent).map(r => r.querySelector('.t').textContent));
assert.deepEqual([...hits].sort(), listed.map(r => r.title).filter(t => /radio/i.test(t)).sort(), 'søgning viser hver bøde én gang');
await tim.fill('[data-filter="#give-types"]', ''); await tim.dispatchEvent('[data-filter="#give-types"]', 'input');
await tim.click('#give-types .row >> nth=0');
const undoneBefore = (await db.query('select count(*)::int n from bk.fines where undone')).rows[0].n;
await tim.click('form[data-form=give] button[type=submit]');
await tim.waitForSelector('[data-act=give-undo]');
assert.match(await tim.textContent('[data-act=give-undo]'), /Fortryd \(\d+\)/);
await shot(tim, 'fortryd');
await tim.click('[data-act=give-undo]'); await tim.waitForSelector('.toast.show:has-text("fortrudt")');
assert.equal((await db.query('select count(*)::int n from bk.fines where undone')).rows[0].n, undoneBefore + 1, 'bøden er fortrudt');
await tim.waitForSelector('.picked:has-text("Kasper")');
await db.query(`insert into bk.reactions (fine_id, user_id, emoji) select f.id, p.id, '🔥' from bk.fines f, bk.profiles p
  where f.status = 'approved' and not f.undone and p.name = 'Kasper' order by f.id desc limit 1 on conflict do nothing`);
for (const e of ['😂', '👍', '👎', '😮', '🤡', '🤥']) await db.query(`insert into bk.reactions (fine_id, user_id, emoji) select f.id, p.id, $1 from bk.fines f, bk.profiles p
  where f.status = 'approved' and not f.undone and p.name = 'Kasper' order by f.id desc limit 1 on conflict do nothing`, [e]);
await tim.goto(`${BASE}/#hjem`); await tim.reload(); await tim.waitForSelector('.week-fine');
assert.match(await tim.textContent('.week-fine'), /fik .*🔥 1/s);
assert.equal(await tim.$$eval('.week-fine .rx-n', els => els.filter(e => !e.textContent.includes('💬')).length), 7, 'alle 7 reaktioner vises på Ugens bøde');
await tim.locator('.week-fine').scrollIntoViewIfNeeded(); await shot(tim, 'ugens-boede');
await tim.goto(`${BASE}/#saldo`); await tim.waitForSelector('#saldo-list');
await tim.click('#saldo-list .row:has-text("Mette")'); await tim.waitForSelector('.sheet .streak');
await tim.click('.sheet .x');
// En brudt streak står på personens egen side og under personens Min profil, ikke på Hjem
const andersAt = (await db.query(`select created_at::text at from bk.profiles where name = 'Anders B'`)).rows[0].at;
await db.query(`update bk.profiles set created_at = now() - interval '20 days' where name = 'Anders B'`);
for (const page of [tim, anders]) {
  await page.goto(`${BASE}/#hjem`); await page.reload(); await page.waitForSelector('.week-fine');
  assert.ok(!(await page.textContent('main')).includes('Streak brudt'), `${page.name}: brudte streaks står ikke på Hjem`);
}
await anders.click('[data-act=profile]'); await anders.waitForSelector('.sheet .streak-news');
assert.match(await anders.textContent('.sheet .streak-news'), /Streak brudt.*Du var bødefri i 20 dage, men fik "/s);
await shot(anders, 'streak-brudt-min-profil');
await anders.click('.sheet .x');
await tim.click('[data-act=profile]'); await tim.waitForSelector('.sheet .streak');
assert.equal(await tim.$('.sheet .streak-news'), null, 'Tim ser ikke Anders\' streak på sin egen profil');
await tim.click('.sheet .x');
await tim.goto(`${BASE}/#saldo`); await tim.waitForSelector('#saldo-list');
await tim.click('#saldo-list .row:has-text("Anders")'); await tim.waitForSelector('.sheet .streak-news');
assert.match(await tim.textContent('.sheet .streak-news'), /Anders var bødefri i 20 dage, men fik "/);
await shot(tim, 'streak-brudt-profil');
await tim.click('.sheet .streak-news'); await tim.waitForSelector('.sheet .streak-news', { state: 'detached' });
await tim.waitForSelector('.sheet'); await tim.click('.sheet .x');
await db.query(`update bk.profiles set created_at = $1::timestamptz where name = 'Anders B'`, [andersAt]);
await tim.reload(); await tim.waitForSelector('#saldo-list');
await tim.click('#saldo-list .row:has-text("Anders")'); await tim.waitForSelector('.sheet .trophies .trophy-c');
const tro = await tim.$$eval('.sheet .trophy-c b', bs => bs.map(b => b.textContent));
assert.ok(tro.includes('Bødekonge gennem tiden'), JSON.stringify(tro));
await tim.locator('.sheet .trophies').scrollIntoViewIfNeeded(); await shot(tim, 'trofaeer');
await tim.click('.sheet .x');
await tim.goto(`${BASE}/#saldo-rangliste`); await tim.waitForSelector('#kings-n');
for (const id of ['kings-n', 'givers-n']) {
  const counts = await tim.$$eval(`#${id} :is(.pod-b > span, .row.rank .r .num)`, els => els.map(e => parseInt(e.textContent, 10))); // podiet og listen under det
  assert.ok(counts.length && counts.every((v, i) => !i || v <= counts[i - 1]), `${id} sorteret efter antal: ` + counts);
}
const order = await tim.$$eval('main .sec[id]', ss => ss.map(s => s.id));
assert.deepEqual(order.slice(0, 4), ['kings-n', 'kings-kr', 'givers-n', 'givers-kr'], 'antal først');
await shot(tim, 'rangliste-antal');
await tim.goto(`${BASE}/#saldo-statistik`); await tim.waitForSelector('#types-n');
assert.ok(await tim.$('#types-kr'), 'begge lister i statistik');
await shot(tim, 'statistik-to-lister');
for (const [n, a] of [['Anders B', 11], ['Mette K', 22]]) await db.query(`insert into bk.payments (user_id, amount, status, created_by) select id, $2, 'reported', id from bk.profiles where name = $1`, [n, a]);
await kasper.goto(`${BASE}/#styring-kasse`); await kasper.reload(); await kasper.waitForSelector('[data-act=confirm-all]');
const expected = (await db.query(`select sum(amount)::int s from bk.payments where (status = 'confirmed' and method = 'mobilepay') or status = 'reported'`)).rows[0].s;
await kasper.fill('form[data-form=box-count] input[name=amount]', String(expected));
await kasper.click('form[data-form=box-count] button[type=submit]'); await kasper.waitForSelector('.box-ok');
assert.match(await kasper.textContent('.box-ok'), /stemmer med alle de meldte/);
await kasper.locator('#box-check').scrollIntoViewIfNeeded(); await shot(kasper, 'afstem-kassen');
await kasper.click('.confirm-all'); await kasper.waitForSelector('.sheet [data-act=confirm-all-go]');
await kasper.click('.sheet [data-act=confirm-all-go]'); await kasper.waitForSelector('.toast.show:has-text("godkendt")');
assert.equal((await db.query(`select count(*)::int n from bk.payments where status = 'reported'`)).rows[0].n, 0, 'alle meldte er godkendt');
step('Fortryd, én samlet bødeliste, Godkend alle og afstemning, ugens bøde og streaks');

// 21. iPhone: vejledning til hjemmeskærmen, tilpasset browseren
const UA = {
  safari17: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  safari26: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  chrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  chromeOld: 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1',
  messenger: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/MessengerForiOS;FBAV/450.0]'
};
async function iphone(ua) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'da-DK', userAgent: ua });
  await ctx.addInitScript(() => { delete window.PushManager; });   // Safari uden for hjemmeskærmen har ikke push
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(`iPhone: ${e.message}`));
  await page.goto(BASE); await page.waitForSelector('#ios-guide .iosg');
  return page;
}
const ip = await iphone(UA.safari17);
assert.equal(await ip.getAttribute('.iosg', 'class'), 'iosg arrow ned midt');
assert.match(await ip.textContent('.iosg'), /Føj til hjemmeskærm/);
await shot(ip, 'iphone-safari');
await ip.click('.iosg .x'); await ip.waitForSelector('#ios-guide', { state: 'detached' });
await ip.reload(); await ip.waitForSelector('.auth'); await ip.waitForTimeout(300);
assert.equal(await ip.$('#ios-guide'), null, 'lukket vejledning bliver væk');
await ip.fill('input[name=email]', 'mette@test.dk'); await ip.fill('input[name=password]', 'hemmelig123');
await ip.click('form[data-form=login] button[type=submit]'); await ip.waitForSelector('.balance');
await ip.click('.tip [data-act=ios-guide]'); await ip.waitForSelector('#ios-guide .iosg');
await ip.click('.iosg .x');
await ip.click('.me-btn'); await ip.waitForSelector('#push-sec [data-act=ios-guide]');
await ip.click('#push-sec [data-act=ios-guide]'); await ip.waitForSelector('#ios-guide .iosg');
assert.equal(await ip.$('.sheet-wrap:not([hidden]) .sheet'), null, 'arket lukkes, så vejledningen kan ses');
const i26 = await iphone(UA.safari26);
assert.equal(await i26.getAttribute('.iosg', 'class'), 'iosg arrow ned hojre');
assert.match(await i26.textContent('.iosg'), /•••.*Slå Åbn som webapp til/s);
const ic = await iphone(UA.chrome);
assert.equal(await ic.getAttribute('.iosg', 'class'), 'iosg arrow op hojre');
assert.match(await ic.textContent('.iosg'), /adresselinjen/);
await shot(ic, 'iphone-chrome');
const ico = await iphone(UA.chromeOld);
assert.match(await ico.textContent('.iosg'), /kun lade sig gøre i Safari/);
const im = await iphone(UA.messenger);
assert.match(await im.textContent('.iosg'), /Åbn i Safari/);
assert.ok(await im.$('.iosg [data-act=copy]'));
await shot(im, 'iphone-messenger');
// Åbnet fra hjemmeskærmen på iPhone: ingen vejledning, og topbjælken rykkes ned under iOS' mørke kant
const appCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'da-DK', userAgent: UA.safari26 });
await appCtx.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { get: () => true }); });
const ia = await appCtx.newPage(); ia.on('pageerror', e => errors.push(`iPhone-app: ${e.message}`));
await ia.goto(BASE); await ia.waitForSelector('.auth'); await ia.waitForTimeout(300);
assert.equal(await ia.$('#ios-guide'), null, 'ingen vejledning i appen fra hjemmeskærmen');
assert.ok(await ia.evaluate(() => document.documentElement.classList.contains('ios-app')));
await ia.fill('input[name=email]', 'mette@test.dk'); await ia.fill('input[name=password]', 'hemmelig123');
await ia.click('form[data-form=login] button[type=submit]'); await ia.waitForSelector('.balance');
await shot(ia, 'iphone-app-top');
const android = await phone('Android');
await android.goto(BASE); await android.waitForSelector('.auth'); await android.waitForTimeout(300);
assert.equal(await android.$('#ios-guide'), null, 'ingen iPhone-vejledning på Android');
step('iPhone: vejledning til hjemmeskærmen i Safari, Chrome og apps som Messenger');

console.log('Konsolfejl:', errors.length ? errors : 'ingen');
await browser.close();
await db.end();
console.log('E2E OK');
