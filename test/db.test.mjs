// Tester databasens regler direkte mod en lokal Postgres med Supabase-lignende opsætning.
// Kør: node --test test/db.test.mjs   (efter test/reset-db.sh)
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const pool = new pg.Pool({ host: '127.0.0.1', user: 'postgres', password: 'postgres', database: 'bktest' });

let INVITE;
const U = {}; // navn -> id

async function q(sql, params) { return (await pool.query(sql, params)).rows; }

// Kald en funktion som en bestemt bruger (eller anon), præcis som PostgREST gør.
async function call(userId, fn, args = {}) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${userId ? 'authenticated' : 'anon'}`);
    await c.query(`select set_config('request.jwt.claims', $1, true)`,
      [JSON.stringify(userId ? { sub: userId, role: 'authenticated' } : { role: 'anon' })]);
    const keys = Object.keys(args);
    const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
    const res = await c.query(sql, keys.map(k => args[k]));
    await c.query('commit');
    return res.rows[0].r;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally { c.release(); }
}

async function signup(name, code = INVITE, email, area) {
  const id = randomUUID();
  const meta = { name, invite_code: code };
  if (area !== undefined) meta.area_id = String(area);
  await q(`insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
           values ($1, $2, extensions.crypt('hemmelig1', extensions.gen_salt('bf')), now(), $3)`,
    [id, email || `${name.toLowerCase().replace(/\W/g, '')}@firma.dk`, meta]);
  U[name] = id;
  return id;
}

const rejects = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });

test.before(async () => {
  INVITE = (await q('select invite_code from bk.settings'))[0].invite_code;
});
test.after(() => pool.end());

test('tilmelding kræver korrekt invitationskode og unikt navn', async () => {
  await rejects(signup('Fremmed', 'FORKERT'), /Forkert invitationskode/);
  await signup('Tim', INVITE.toLowerCase()); // store/små bogstaver er ligegyldige
  await signup('Anders');
  await signup('Mette');
  await signup('Kurt');
  await signup('Kasper');
  await rejects(signup('anders', INVITE, 'anden.anders@firma.dk'), /allerede i brug/);
  await rejects(signup('A'), /2-40 tegn/);
  const p = await q('select name, is_admin, is_council, is_cashier from bk.profiles order by created_at');
  assert.equal(p[0].name, 'Tim');
  assert.equal(p[0].is_admin, true, 'første bruger bliver admin');
  assert.ok(p.slice(1).every(x => !x.is_admin), 'andre bliver ikke admin');
});

test('check_signup giver pæne beskeder til anonyme', async () => {
  const bad = await call(null, 'check_signup', { p_code: 'nej', p_name: 'Ny' });
  assert.equal(bad.ok, false); assert.match(bad.message, /Invitationskoden er forkert/); assert.equal(bad.areas, undefined);
  const taken = await call(null, 'check_signup', { p_code: INVITE, p_name: 'METTE' });
  assert.equal(taken.field, 'name'); assert.match(taken.message, /allerede i brug/);
  const ok = await call(null, 'check_signup', { p_code: ` ${INVITE.toLowerCase()} `, p_name: 'Ny Person' });
  assert.deepEqual(ok, { ok: true, areas: [] });
  const codeOnly = await call(null, 'check_signup', { p_code: INVITE });
  assert.equal(codeOnly.ok, true);
});

test('anonyme og brugere kan ikke læse tabellerne direkte', async () => {
  await rejects(call(null, 'app_state'), /permission denied/);
  for (const role of ['anon', 'authenticated']) {
    const c = await pool.connect();
    try {
      await c.query('begin'); await c.query(`set local role ${role}`);
      await rejects(c.query('select * from bk.profiles'), /permission denied/);
      await c.query('rollback');
      await c.query('begin'); await c.query(`set local role ${role}`);
      await rejects(c.query('select bk.me()'), /permission denied/);
      await c.query('rollback');
    } finally { c.release(); }
  }
  // Kun de udvalgte funktioner må kaldes, og kun check_signup af anonyme
  const fns = await q(`select p.proname, has_function_privilege('anon', p.oid, 'execute') a,
                              has_function_privilege('authenticated', p.oid, 'execute') u
                       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public'`);
  for (const f of fns) {
    assert.equal(f.a, f.proname === 'check_signup', `anon på ${f.proname}`);
    assert.equal(f.u, true, `authenticated på ${f.proname}`);
  }
});

test('roller sættes af admin, og der er altid en admin', async () => {
  await rejects(call(U.Anders, 'admin_set_roles', { p_user: U.Anders, p_admin: true, p_council: true, p_cashier: true }), /Kun administratorer/);
  await call(U.Tim, 'admin_set_roles', { p_user: U.Mette, p_admin: false, p_council: true, p_cashier: false });
  await call(U.Tim, 'admin_set_roles', { p_user: U.Kurt, p_admin: false, p_council: true, p_cashier: false });
  await call(U.Tim, 'admin_set_roles', { p_user: U.Kasper, p_admin: false, p_council: false, p_cashier: true });
  await rejects(call(U.Tim, 'admin_set_roles', { p_user: U.Tim, p_admin: false, p_council: false, p_cashier: false }), /mindst én aktiv administrator/);
});

let fineA, fineSelf, fineByMette;
test('alle kan foreslå bøder fra listen, begrundelse er valgfri', async () => {
  const types = (await call(U.Anders, 'app_state')).fine_types;
  assert.equal(types.length, 5);
  assert.ok(types.every(t => t.is_example));
  const t = types[0];
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 20, p_reason: 'x'.repeat(501) }), /500 tegn/);
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 0, p_reason: 'For sent' }), /mellem 1 og 10.000/);
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 20, p_reason: 'For sent', p_date: '2999-01-01' }), /fremtiden/);
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: 99999, p_quantity: 1, p_amount: 20, p_reason: 'For sent' }), /bødelisten/);
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: randomUUID(), p_type: t.id, p_quantity: 1, p_amount: 20, p_reason: 'For sent' }), /findes ikke/);
  fineA = await call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 40, p_reason: 'Kom 10 min for sent' });
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 40, p_reason: 'Kom 10 min for sent' }), /præcis den samme/);
  fineSelf = await call(U.Anders, 'propose_fine', { p_recipient: U.Anders, p_type: types[1].id, p_quantity: 1, p_amount: 50, p_reason: 'Jeg glemte kagen' });
  fineByMette = await call(U.Mette, 'propose_fine', { p_recipient: U.Anders, p_type: types[2].id, p_quantity: 1, p_amount: 10, p_reason: 'Ringede midt i mødet' });
  const noReason = await call(U.Kasper, 'propose_fine', { p_recipient: U.Kurt, p_type: types[4].id, p_quantity: 1, p_amount: 5, p_reason: '' });
  assert.equal((await q('select reason from bk.fines where id = $1', [noReason]))[0].reason, '', 'begrundelse kan udelades');
  await call(U.Kasper, 'withdraw_fine', { p_id: noReason });
  const f = (await q('select * from bk.fines where id = $1', [fineA]))[0];
  assert.equal(f.status, 'pending');
  assert.equal(f.base_amount, 20);
  assert.equal(f.amount, 40);
  assert.equal(f.title, t.title);
});

test('bøderådet godkender (også bøder til sig selv), afvisning kræver begrundelse', async () => {
  await rejects(call(U.Anders, 'decide_fine', { p_id: fineA, p_approve: true }), /Kun bøderådet/);
  await rejects(call(U.Kasper, 'decide_fine', { p_id: fineA, p_approve: true }), /Kun bøderådet/);
  await rejects(call(U.Mette, 'decide_fine', { p_id: fineA, p_approve: false, p_note: 'Nej tak' }), /afvise en bøde til dig selv/);
  await rejects(call(U.Mette, 'decide_fine', { p_id: fineA, p_approve: true, p_amount: 10 }), /sætte beløbet ned/);
  await rejects(call(U.Kurt, 'decide_fine', { p_id: fineA, p_approve: false }), /hvorfor bøden afvises/);
  await rejects(call(U.Kurt, 'decide_fine', { p_id: fineA, p_approve: true, p_amount: 0 }), /mellem 1/);
  await call(U.Kurt, 'decide_fine', { p_id: fineA, p_approve: true, p_amount: 60, p_note: 'Tredje gang' });
  await rejects(call(U.Tim, 'decide_fine', { p_id: fineA, p_approve: false }), /allerede behandlet/);
  await call(U.Mette, 'decide_fine', { p_id: fineByMette, p_approve: true }); // rådet må godkende egne forslag
  await call(U.Mette, 'decide_fine', { p_id: fineSelf, p_approve: false, p_note: 'Du havde fri' });
  const rows = await q("select id, status, amount, decided_by from bk.fines where status <> 'withdrawn' order by id");
  assert.deepEqual(rows.map(r => [r.status, r.amount]), [['approved', 60], ['rejected', 50], ['approved', 10]]);
});

test('man kan trække sit eget forslag tilbage, så længe det venter', async () => {
  const types = (await call(U.Kurt, 'app_state')).fine_types;
  const id = await call(U.Kurt, 'propose_fine', { p_recipient: U.Tim, p_type: types[3].id, p_quantity: 1, p_amount: 10, p_reason: 'Tom kande' });
  await rejects(call(U.Anders, 'withdraw_fine', { p_id: id }), /egne forslag/);
  await call(U.Kurt, 'withdraw_fine', { p_id: id });
  await rejects(call(U.Kurt, 'withdraw_fine', { p_id: id }), /allerede behandlet/);
  await rejects(call(U.Mette, 'withdraw_fine', { p_id: fineA }), /egne forslag/);
  await rejects(call(U.Anders, 'withdraw_fine', { p_id: fineA }), /allerede behandlet/);
});

test('synlighed: alle ser alle bøder og alles saldo', async () => {
  const sKasper = await call(U.Kasper, 'app_state');
  const statuses = sKasper.fines.map(f => f.status).sort();
  assert.deepEqual(statuses, ['approved', 'approved', 'rejected', 'withdrawn', 'withdrawn'], 'alle ser alle bøder');
  assert.equal(sKasper.me.can_cash, true);
  const sAnders = await call(U.Anders, 'app_state');
  assert.ok(sAnders.fines.some(f => f.status === 'rejected' && f.recipient_id === U.Anders), 'egne afviste ses');
  const me = sAnders.people.find(p => p.id === U.Anders);
  assert.equal(me.balance, 10);
  const other = sAnders.people.find(p => p.id === U.Mette);
  assert.deepEqual([other.fined, other.paid, other.balance], [60, 0, 60], 'alle kan se alles saldo');
  assert.equal(sAnders.settings.invite_code, null, 'kun admin ser invitationskoden');
  assert.equal(sAnders.events, null, 'kun admin ser loggen');
  assert.equal(sAnders.payments.length, 0);
  // Kasserer ser alle saldi
  assert.equal(sKasper.people.find(p => p.id === U.Mette).balance, 60);
  const sTim = await call(U.Tim, 'app_state');
  assert.equal(sTim.settings.invite_code, INVITE);
  assert.ok(sTim.events.length > 3);
  assert.ok(sTim.people.find(p => p.id === U.Mette).email.includes('@'));
  assert.equal(sAnders.people.find(p => p.id === U.Mette).email, null, 'mails er skjult for andre');
});

test('betaling: meld betalt, kassereren bekræfter, ikke sin egen', async () => {
  await rejects(call(U.Mette, 'report_payment', { p_amount: 0 }), /mellem 1/);
  const p1 = await call(U.Mette, 'report_payment', { p_amount: 50, p_note: 'MobilePay' });
  let s = await call(U.Mette, 'app_state');
  let me = s.people.find(p => p.id === U.Mette);
  assert.deepEqual([me.balance, me.reported], [60, 50]);
  await rejects(call(U.Anders, 'handle_payment', { p_id: p1, p_confirm: true }), /Kun kassereren/);
  await rejects(call(U.Mette, 'withdraw_payment', { p_id: 999 }), /egne betalinger/);
  await call(U.Kasper, 'handle_payment', { p_id: p1, p_confirm: true, p_amount: 60, p_note: 'Det var 60 i MobilePay' });
  await rejects(call(U.Kasper, 'handle_payment', { p_id: p1, p_confirm: true }), /venter ikke/);
  s = await call(U.Mette, 'app_state');
  me = s.people.find(p => p.id === U.Mette);
  assert.deepEqual([me.balance, me.paid, me.reported], [0, 60, 0]);
  // Kassereren må bekræfte og registrere sin egen betaling (der er kun én kasserer)
  const own = await call(U.Kasper, 'report_payment', { p_amount: 20 });
  await call(U.Kasper, 'handle_payment', { p_id: own, p_confirm: false, p_note: 'Ikke modtaget' });
  const ownCash = await call(U.Kasper, 'register_payment', { p_user: U.Kasper, p_amount: 20, p_method: 'kontant' });
  await call(U.Kasper, 'cancel_payment', { p_id: ownCash, p_note: 'Prøve' });
  assert.deepEqual((await q('select status from bk.payments where id in ($1, $2) order by id', [own, ownCash])).map(r => r.status), ['rejected', 'cancelled']);
  // Kontant registreret af kasserer
  const cash = await call(U.Kasper, 'register_payment', { p_user: U.Anders, p_amount: 30, p_method: 'kontant', p_note: 'Mønter' });
  await rejects(call(U.Kasper, 'register_payment', { p_user: U.Anders, p_amount: 30, p_method: 'bitcoin' }), /Ukendt/);
  s = await call(U.Anders, 'app_state');
  assert.equal(s.people.find(p => p.id === U.Anders).balance, -20, 'overbetaling giver tilgodehavende');
  await rejects(call(U.Kasper, 'cancel_payment', { p_id: cash, p_note: '' }), /hvorfor/);
  await call(U.Kasper, 'cancel_payment', { p_id: cash, p_note: 'Tastet forkert' });
  s = await call(U.Anders, 'app_state');
  assert.equal(s.people.find(p => p.id === U.Anders).balance, 10);
  // Egen meldt betaling kan trækkes tilbage
  const w = await call(U.Anders, 'report_payment', { p_amount: 10 });
  await call(U.Anders, 'withdraw_payment', { p_id: w });
  await rejects(call(U.Anders, 'withdraw_payment', { p_id: w }), /egne betalinger/);
});

test('annullering af godkendt bøde kræver begrundelse', async () => {
  await rejects(call(U.Mette, 'annul_fine', { p_id: fineA, p_note: 'fejl' }), /til dig selv/);
  await rejects(call(U.Anders, 'annul_fine', { p_id: fineA, p_note: 'fejl' }), /Kun bøderådet/);
  await rejects(call(U.Kurt, 'annul_fine', { p_id: fineA, p_note: '' }), /hvorfor/);
  await call(U.Kurt, 'annul_fine', { p_id: fineA, p_note: 'Mødet var flyttet' });
  const s = await call(U.Mette, 'app_state');
  assert.equal(s.people.find(p => p.id === U.Mette).balance, -60, 'betalt beløb bliver til tilgodehavende');
});

test('admin: deaktivering, omdøbning, ny kode', async () => {
  await rejects(call(U.Tim, 'admin_set_active', { p_user: U.Tim, p_active: false }), /dig selv/);
  await call(U.Tim, 'admin_set_active', { p_user: U.Kurt, p_active: false });
  await rejects(call(U.Kurt, 'app_state'), /deaktiveret/);
  const types = (await call(U.Anders, 'app_state')).fine_types;
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Kurt, p_type: types[0].id, p_quantity: 1, p_amount: 20, p_reason: 'Hej hej' }), /deaktiveret/);
  await call(U.Tim, 'admin_set_active', { p_user: U.Kurt, p_active: true });
  await call(U.Kurt, 'app_state');

  await rejects(call(U.Tim, 'admin_rename', { p_user: U.Kurt, p_name: 'mette' }), /allerede i brug/);
  await call(U.Tim, 'admin_rename', { p_user: U.Kurt, p_name: '  Kurt   H ' });
  assert.equal((await q('select name from bk.profiles where id = $1', [U.Kurt]))[0].name, 'Kurt H');
  await call(U.Kurt, 'update_my_name', { p_name: 'Kurt Hansen' });
  await rejects(call(U.Kurt, 'update_my_name', { p_name: 'Tim' }), /allerede i brug/);

  await rejects(call(U.Tim, 'admin_reset_password', { p_user: U.Kurt, p_password: 'kort' }), /8-72/);
  await rejects(call(U.Anders, 'admin_reset_password', { p_user: U.Kurt, p_password: 'langkode123' }), /Kun administratorer/);
  await call(U.Tim, 'admin_reset_password', { p_user: U.Kurt, p_password: 'NyKode2026' });
  const ok = await q(`select encrypted_password = extensions.crypt('NyKode2026', encrypted_password) as ok from auth.users where id = $1`, [U.Kurt]);
  assert.equal(ok[0].ok, true);
  assert.equal((await call(U.Kurt, 'app_state')).me.must_change_password, true);
  await call(U.Kurt, 'password_changed');
  assert.equal((await call(U.Kurt, 'app_state')).me.must_change_password, false);
  const log = await q(`select text from bk.events order by id`);
  assert.ok(!log.some(l => l.text.includes('NyKode2026')), 'koden skrives aldrig i loggen');
});

test('admin: indstillinger og bødeliste', async () => {
  const base = { p_invite_code: 'KAGE-2026', p_box: ' 6395 ff ', p_link: '', p_pay_note: 'Bøde', p_allow_self_fine: false };
  await rejects(call(U.Tim, 'admin_save_settings', { ...base, p_invite_code: 'ab' }), /6-40 tegn/);
  await rejects(call(U.Tim, 'admin_save_settings', { ...base, p_link: 'javascript:alert(1)' }), /https/);
  await rejects(call(U.Mette, 'admin_save_settings', base), /Kun administratorer/);
  await call(U.Tim, 'admin_save_settings', base);
  const s = (await q('select * from bk.settings'))[0];
  assert.equal(s.invite_code, 'KAGE-2026');
  assert.equal(s.mobilepay_box, '6395FF');
  const types = (await call(U.Anders, 'app_state')).fine_types;
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Anders, p_type: types[0].id, p_quantity: 1, p_amount: 20, p_reason: 'Selv' }), /dig selv en bøde/);
  await rejects(signup('Gammel Kode', INVITE), /Forkert invitationskode/);
  await signup('Ny Kode', 'kage-2026');

  const id = await call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'Glemt at sige godmorgen', p_description: '', p_amount: 15, p_active: true, p_sort: 5 });
  await call(U.Tim, 'admin_save_fine_type', { p_id: id, p_title: 'Glemt at sige godmorgen', p_description: 'Høfligt', p_amount: 20, p_active: true, p_sort: 5 });
  await rejects(call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'X', p_description: '', p_amount: 15, p_active: true, p_sort: 5 }), /2-80 tegn/);
  await rejects(call(U.Tim, 'admin_delete_fine_type', { p_id: types[0].id }), /Arkivér/);
  const n = await call(U.Tim, 'admin_remove_examples');
  assert.equal(n, 5);
  const after = (await call(U.Tim, 'app_state')).fine_types;
  assert.deepEqual(after.filter(t => t.active).map(t => t.title), ['Glemt at sige godmorgen']);
  assert.equal(after.filter(t => !t.active).length, 5, 'brugte eksempler arkiveres, ubrugte slettes');
  const forUser = (await call(U.Anders, 'app_state')).fine_types;
  assert.equal(forUser.length, 1, 'arkiverede ses ikke af almindelige brugere');
  await call(U.Tim, 'admin_delete_fine_type', { p_id: id });
});

test('antal, godkend med det samme og betalt-status pr. bøde', async () => {
  await call(U.Tim, 'admin_save_settings', { p_invite_code: 'KAGE-2026', p_box: '6395FF', p_link: '', p_pay_note: 'Bøde', p_allow_self_fine: true });
  const tid = await call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'For sent pr. minut', p_description: '', p_amount: 2, p_active: true, p_sort: 1 });
  const t = { id: tid };
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Kasper, p_type: t.id, p_quantity: 0, p_amount: 20, p_reason: 'Antal nul' }), /Antal/);
  await rejects(call(U.Anders, 'propose_fine', { p_recipient: U.Kasper, p_type: t.id, p_quantity: 2, p_amount: 40, p_reason: 'Prøver at godkende', p_approve_now: true }), /Kun bøderådet/);
  const own = await call(U.Mette, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 20, p_reason: 'Til mig selv', p_approve_now: true });
  assert.equal((await q('select status from bk.fines where id = $1', [own]))[0].status, 'approved', 'rådet må give og godkende en bøde til sig selv');
  // Kasper får tre bøder: 30, 40 (godkendt med det samme), og en der venter
  const a = await call(U.Mette, 'propose_fine', { p_recipient: U.Kasper, p_type: t.id, p_quantity: 15, p_amount: 30, p_reason: '15 min for sent', p_approve_now: true });
  const b = await call(U.Mette, 'propose_fine', { p_recipient: U.Kasper, p_type: t.id, p_quantity: 2, p_amount: 40, p_reason: 'To gange', p_approve_now: true });
  const c = await call(U.Anders, 'propose_fine', { p_recipient: U.Kasper, p_type: t.id, p_quantity: 1, p_amount: 20, p_reason: 'Venter' });
  const fa = (await q('select status, quantity, decided_by from bk.fines where id = $1', [a]))[0];
  assert.deepEqual([fa.status, fa.quantity, fa.decided_by], ['approved', 15, U.Mette]);
  const paidOf = async (id) => (await call(U.Anders, 'app_state')).fines.find(f => f.id == id).paid_amount;
  assert.equal(await paidOf(a), 0);
  await call(U.Tim, 'register_payment', { p_user: U.Kasper, p_amount: 50, p_method: 'kontant' });
  assert.equal(await paidOf(a), 30, 'ældste bøde betales først');
  assert.equal(await paidOf(b), 20, 'næste er delvist betalt');
  assert.equal(await paidOf(c), null, 'ventende bøder har ingen betaling');
  await call(U.Tim, 'register_payment', { p_user: U.Kasper, p_amount: 20, p_method: 'mobilepay' });
  assert.equal(await paidOf(b), 40);
});

test('områder: vælges ved tilmelding og kan ændres af admin', async () => {
  const cow = await call(U.Tim, 'admin_save_area', { p_id: null, p_name: 'Cowboy/Asia', p_active: true, p_sort: 10 });
  const bag = await call(U.Tim, 'admin_save_area', { p_id: null, p_name: 'Bagland', p_active: true, p_sort: 30 });
  await rejects(call(U.Tim, 'admin_save_area', { p_id: null, p_name: 'bagland', p_active: true, p_sort: 1 }), /allerede/);
  await rejects(call(U.Anders, 'admin_save_area', { p_id: null, p_name: 'Nyt', p_active: true, p_sort: 1 }), /Kun administratorer/);
  const chk = await call(null, 'check_signup', { p_code: 'KAGE-2026' });
  assert.deepEqual(chk.areas.map(a => a.name), ['Cowboy/Asia', 'Bagland']);
  await rejects(signup('Uden Område', 'KAGE-2026'), /Vælg dit område/);
  await rejects(signup('Forkert Område', 'KAGE-2026', undefined, 99999), /Ukendt område/);
  const id = await signup('Med Område', 'KAGE-2026', undefined, cow);
  assert.equal((await q('select area_id from bk.profiles where id = $1', [id]))[0].area_id, String(cow));
  await call(U.Tim, 'admin_set_area', { p_user: id, p_area: bag });
  await rejects(call(U.Anders, 'admin_set_area', { p_user: id, p_area: cow }), /Kun administratorer/);
  const st = await call(U.Anders, 'app_state');
  assert.equal(String(st.people.find(p => p.id === id).area_id), String(bag));
  assert.equal(st.areas.length, 2);
  await rejects(call(U.Tim, 'admin_delete_area', { p_id: bag }), /personer i området/);
  await call(U.Tim, 'admin_save_area', { p_id: bag, p_name: 'Bagland', p_active: false, p_sort: 30 });
  assert.equal((await call(U.Anders, 'app_state')).areas.length, 1, 'arkiverede områder ses kun af admin');
  await call(U.Tim, 'admin_delete_area', { p_id: cow });
});

test('bøde for sen betaling gives automatisk én gang om måneden', async () => {
  const tid = await call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'For sen betaling (d. 1)', p_description: '', p_amount: 50, p_active: true, p_sort: 1 });
  await rejects(call(U.Anders, 'admin_save_late_fee', { p_enabled: true, p_type: tid }), /Kun administratorer/);
  await rejects(call(U.Tim, 'admin_save_late_fee', { p_enabled: true, p_type: null }), /Vælg hvilken bøde/);
  await call(U.Tim, 'admin_save_late_fee', { p_enabled: false, p_type: tid });
  await rejects(call(U.Tim, 'admin_run_late_fees'), /slået fra/);
  assert.equal((await q('select bk.run_late_fees() as n'))[0].n, 0, 'intet sker, når den er slået fra');
  await call(U.Tim, 'admin_save_late_fee', { p_enabled: true, p_type: tid });
  const other = await call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'Glemt radio', p_description: '', p_amount: 50, p_active: true, p_sort: 2 });
  await call(U.Tim, 'propose_fine', { p_recipient: U.Kurt, p_type: other, p_quantity: 1, p_amount: 50, p_reason: '', p_approve_now: true });
  // Anders har meldt en betaling for hele sin gæld: den tæller som betalt.
  const a = (await call(U.Anders, 'app_state')).people.find(p => p.id === U.Anders);
  if (a.balance - a.reported > 0) await call(U.Anders, 'report_payment', { p_amount: a.balance - a.reported });
  const before = await call(U.Tim, 'app_state');
  const owes = before.people.filter(p => p.active && p.balance - p.reported > 0).map(p => p.id).sort();
  assert.ok(owes.length > 0, 'nogen skylder penge');
  assert.ok(!owes.includes(U.Anders), 'meldt betaling tæller som betalt');
  const n = await call(U.Tim, 'admin_run_late_fees');
  assert.equal(n, owes.length);
  const late = await q('select recipient_id, amount, proposer_id, status, reason from bk.fines where fine_type_id = $1', [tid]);
  assert.deepEqual(late.map(r => r.recipient_id).sort(), owes);
  assert.ok(late.every(r => r.amount === 50 && r.proposer_id === null && r.status === 'approved' && /^Skyldte .+ kr\. den 1\. [a-z]+\.$/.test(r.reason)), JSON.stringify(late));
  await rejects(call(U.Tim, 'admin_run_late_fees'), /allerede givet/);
  assert.equal((await q('select bk.run_late_fees() as n'))[0].n, 0, 'kører kun én gang pr. måned');
  const st = await call(U.Tim, 'app_state');
  assert.equal(st.late_fee_runs.length, 1);
  assert.equal(st.late_fee_runs[0].fined, owes.length);
  assert.equal(String(st.settings.late_fee_type_id), String(tid));
  assert.equal((await call(U.Anders, 'app_state')).late_fee_runs, null, 'kun admin ser kørslerne');
  assert.ok(st.fines.some(f => f.fine_type_id == tid && f.proposer_id === null), 'automatiske bøder ses i appen');
  await rejects(call(U.Tim, 'admin_delete_fine_type', { p_id: tid }), /givet til nogen|sen betaling/);
});

test('Artigbøden gives til dem, der ikke fik bøder af kolleger i måneden før', async () => {
  const tid = await call(U.Tim, 'admin_save_fine_type', { p_id: null, p_title: 'Artigbøde', p_description: '', p_amount: 50, p_active: true, p_sort: 3 });
  await rejects(call(U.Anders, 'admin_save_artig', { p_enabled: true, p_type: tid }), /Kun administratorer/);
  await rejects(call(U.Tim, 'admin_save_artig', { p_enabled: true, p_type: null }), /Vælg hvilken bøde/);
  await call(U.Tim, 'admin_save_artig', { p_enabled: false, p_type: tid });
  await rejects(call(U.Tim, 'admin_run_artig'), /slået fra/);
  assert.equal((await q('select bk.run_artig_fees() as n'))[0].n, 0, 'intet sker, når den er slået fra');
  await call(U.Tim, 'admin_save_artig', { p_enabled: true, p_type: tid });

  // Lad som om alle har været med hele sidste måned. Kasper er ny i denne måned.
  await q(`update bk.profiles set created_at = now() - interval '70 days'`);
  await q(`update bk.profiles set created_at = now() where id = $1`, [U.Kasper]);
  const last = `((date_trunc('month', bk.today()) - interval '20 days')::timestamp at time zone 'Europe/Copenhagen')`;
  const other = (await q(`select id from bk.fine_types where title = 'Glemt radio'`))[0].id;
  const put = (who, by, status) => q(
    `insert into bk.fines (fine_type_id, title, base_amount, quantity, amount, recipient_id, proposer_id, reason,
                           happened_on, status, decided_at, created_at)
     values ($1, 'Glemt radio', 50, 1, 50, $2, $3, '', ${last}::date, $4, ${last}, ${last})`, [other, who, by, status]);
  await put(U.Kurt, U.Tim, 'approved');     // fik en bøde af en kollega: ingen Artigbøde
  await put(U.Anders, U.Tim, 'rejected');   // afvist bøde tæller ikke
  await put(U.Mette, null, 'approved');     // automatisk bøde tæller ikke

  const active = (await q('select id from bk.profiles where active')).map(r => r.id);
  for (const id of [U.Kurt, U.Kasper, U.Anders, U.Mette]) assert.ok(active.includes(id));
  const expected = active.filter(id => id !== U.Kurt && id !== U.Kasper).sort();

  const n = await call(U.Tim, 'admin_run_artig');
  assert.equal(n, expected.length);
  const got = await q('select recipient_id, amount, proposer_id, status, reason from bk.fines where fine_type_id = $1', [tid]);
  assert.deepEqual(got.map(r => r.recipient_id).sort(), expected);
  assert.ok(got.every(r => r.amount === 50 && r.proposer_id === null && r.status === 'approved'
    && /^Ingen bøder i [a-z]+\. Alt for artig\.$/.test(r.reason)), JSON.stringify(got));
  await rejects(call(U.Tim, 'admin_run_artig'), /allerede givet/);
  assert.equal((await q('select bk.run_artig_fees() as n'))[0].n, 0, 'kører kun én gang pr. måned');
  await q('select bk.run_monthly_fees()');
  assert.equal((await q('select count(*)::int as n from bk.fines where fine_type_id = $1', [tid]))[0].n, expected.length, 'den samlede kørsel giver ikke dobbelt');

  const st = await call(U.Tim, 'app_state');
  assert.equal(st.artig_runs.length, 1);
  assert.equal(st.artig_runs[0].fined, expected.length);
  assert.equal(String(st.settings.artig_type_id), String(tid));
  assert.equal(st.settings.artig_enabled, true);
  assert.equal((await call(U.Anders, 'app_state')).artig_runs, null, 'kun admin ser kørslerne');
});

test('admin kan markere slettede bøder som set', async () => {
  await rejects(call(U.Anders, 'admin_seen_removed'), /Kun administratorer/);
  await rejects(call(null, 'admin_seen_removed'), /permission denied|Log ind/);
  await call(U.Tim, 'admin_seen_removed');
  const st = await call(U.Tim, 'app_state');
  assert.ok(st.me.removed_seen_at && Date.parse(st.me.removed_seen_at) > Date.now() - 60000, 'tidspunktet er gemt');
  assert.equal((await call(U.Anders, 'app_state')).me.removed_seen_at, null, 'andre end admin får det ikke');
});

const radio = async () => (await q(`select id from bk.fine_types where title = 'Glemt radio'`))[0].id;
const give = async (by, to, reason, now = true) => call(by, 'propose_fine',
  { p_recipient: to, p_type: await radio(), p_quantity: 1, p_amount: 50, p_reason: reason, p_approve_now: now });

test('indsigelse: én gang, ældsterådet afgør, og taber man, bliver bøden dobbelt', async () => {
  await rejects(call(U.Mette, 'admin_set_elder', { p_user: U.Mette, p_elder: true }), /Kun administratorer/);
  await call(U.Tim, 'admin_set_elder', { p_user: U.Mette, p_elder: true });
  await call(U.Tim, 'admin_set_elder', { p_user: U.Kurt, p_elder: true });
  assert.equal((await call(U.Anders, 'app_state')).people.find(p => p.id === U.Mette).is_elder, true, 'alle kan se rollen');
  assert.equal((await call(U.Mette, 'app_state')).me.can_elder, true);
  const f1 = await give(U.Kurt, U.Anders, 'Glemte radioen');
  const f2 = await give(U.Kurt, U.Anders, 'Glemte den igen');
  const pend = await give(U.Mette, U.Anders, 'Venter stadig', false);
  await rejects(call(U.Mette, 'object_fine', { p_id: f1, p_reason: 'Ikke min bøde' }), /egne bøder/);
  await rejects(call(U.Anders, 'object_fine', { p_id: pend, p_reason: 'Den er forkert' }), /godkendt bøde/);
  await rejects(call(U.Anders, 'object_fine', { p_id: f1, p_reason: 'x' }), /3-500/);
  await rejects(call(null, 'object_fine', { p_id: f1, p_reason: 'Anonym klage' }), /permission denied|logget ind/);
  await call(U.Anders, 'object_fine', { p_id: f1, p_reason: ' Jeg havde radioen med ' });
  await rejects(call(U.Anders, 'object_fine', { p_id: f1, p_reason: 'En gang til' }), /kun én gang/);

  await rejects(call(U.Kasper, 'decide_objection', { p_id: f1, p_accept: true, p_note: 'Fint nok' }), /Kun ældsterådet/);
  await rejects(call(U.Kurt, 'decide_objection', { p_id: f1, p_accept: false, p_note: 'Nej da' }), /gav selv bøden/);
  await rejects(call(U.Mette, 'decide_objection', { p_id: f1, p_accept: false, p_note: '' }), /3-300/);
  const st = await call(U.Kasper, 'app_state');
  const o = st.objections.find(x => x.fine_id == f1);
  assert.deepEqual([o.status, o.user_id, o.reason], ['pending', U.Anders, 'Jeg havde radioen med'], 'alle kan se indsigelsen');

  await call(U.Mette, 'decide_objection', { p_id: f1, p_accept: false, p_note: 'Radioen lå i skabet' });
  const r1 = (await q('select amount, status from bk.fines where id = $1', [f1]))[0];
  assert.deepEqual([r1.amount, r1.status], [100, 'approved'], 'taber man, bliver beløbet dobbelt');
  const o1 = (await q('select status, old_amount, decided_by, decision_note from bk.objections where fine_id = $1', [f1]))[0];
  assert.deepEqual([o1.status, o1.old_amount, o1.decided_by, o1.decision_note], ['rejected', 50, U.Mette, 'Radioen lå i skabet']);
  await rejects(call(U.Tim, 'decide_objection', { p_id: f1, p_accept: true, p_note: 'Fortryder' }), /allerede afgjort/);

  await call(U.Anders, 'object_fine', { p_id: f2, p_reason: 'Det var ikke mig' });
  await rejects(call(U.Anders, 'decide_objection', { p_id: f2, p_accept: true, p_note: 'Enig med mig selv' }), /Kun ældsterådet/);
  await call(U.Tim, 'decide_objection', { p_id: f2, p_accept: true, p_note: 'Det var Kurt selv' });
  const r2 = (await q('select status, amount, decided_by, decision_note from bk.fines where id = $1', [f2]))[0];
  assert.deepEqual([r2.status, r2.amount, r2.decided_by], ['annulled', 50, U.Tim], 'medhold sletter bøden');
  assert.match(r2.decision_note, /^Indsigelse godkendt: Det var Kurt selv$/);
  assert.equal((await q('select status from bk.objections where fine_id = $1', [f2]))[0].status, 'accepted');

  const f3 = await give(U.Kurt, U.Anders, 'Tredje gang');
  await call(U.Anders, 'object_fine', { p_id: f3, p_reason: 'Måske forkert' });
  await rejects(call(U.Mette, 'withdraw_objection', { p_id: f3 }), /egen indsigelse/);
  await call(U.Anders, 'withdraw_objection', { p_id: f3 });
  await rejects(call(U.Mette, 'decide_objection', { p_id: f3, p_accept: true, p_note: 'For sent' }), /trukket tilbage/);
  await rejects(call(U.Anders, 'object_fine', { p_id: f3, p_reason: 'Nu igen alligevel' }), /kun én gang/);

  const log = (await call(U.Tim, 'app_state')).events.map(e => e.text).join('\n');
  assert.match(log, /Anders gjorde indsigelse mod bøde/);
  assert.match(log, /Mette afviste Anderss indsigelse .* fordoblet fra 50 kr\. til 100 kr\./);
  assert.match(log, /Tim gav Anders medhold i indsigelsen/);
});

test('bøder med en indsigelse, der venter, tæller ikke med i sen betaling', async () => {
  const lt = (await q('select late_fee_type_id from bk.settings'))[0].late_fee_type_id;
  await q('update bk.settings set late_fee_enabled = true');
  await signup('Lise', (await q('select invite_code from bk.settings'))[0].invite_code);
  const f = await give(U.Mette, U.Lise, 'Første dag');
  await call(U.Lise, 'object_fine', { p_id: f, p_reason: 'Jeg var ikke på arbejde' });
  const lateOf = async () => (await q('select count(*)::int as n from bk.fines where recipient_id = $1 and fine_type_id = $2', [U.Lise, lt]))[0].n;
  await q('truncate bk.late_fee_runs'); await q('select bk.run_late_fees()');
  assert.equal(await lateOf(), 0, 'ingen bøde for sen betaling, mens indsigelsen venter');
  await call(U.Kurt, 'decide_objection', { p_id: f, p_accept: false, p_note: 'Du var der' });
  await q('truncate bk.late_fee_runs'); await q('select bk.run_late_fees()');
  assert.equal(await lateOf(), 1, 'når indsigelsen er afvist, tæller den med igen');
});

test('kommentarer og reaktioner på bøder', async () => {
  const f = await give(U.Mette, U.Kurt, 'Til kommentarer');
  await rejects(call(null, 'add_comment', { p_fine: f, p_body: 'hej' }), /permission denied|logget ind/);
  await rejects(call(U.Anders, 'add_comment', { p_fine: f, p_body: '   ' }), /Skriv en kommentar/);
  await rejects(call(U.Anders, 'add_comment', { p_fine: 999999, p_body: 'hej' }), /findes ikke/);
  await rejects(call(U.Anders, 'add_comment', { p_fine: f, p_body: 'x'.repeat(501) }), /500 tegn/);
  const c1 = await call(U.Anders, 'add_comment', { p_fine: f, p_body: ' Haha, fortjent ' });
  const c2 = await call(U.Mette, 'add_comment', { p_fine: f, p_body: 'Enig' });
  let st = await call(U.Kasper, 'app_state');
  assert.deepEqual(st.comments.filter(c => c.fine_id == f).map(c => [c.user_id, c.body]),
    [[U.Anders, 'Haha, fortjent'], [U.Mette, 'Enig']], 'alle ser kommentarerne i rækkefølge');
  await rejects(call(U.Anders, 'hide_comment', { p_id: c2 }), /egne kommentarer/);
  await call(U.Anders, 'hide_comment', { p_id: c1 });
  await call(U.Tim, 'hide_comment', { p_id: c2 });
  await rejects(call(U.Tim, 'hide_comment', { p_id: c2 }), /findes ikke/);
  st = await call(U.Kasper, 'app_state');
  assert.equal(st.comments.filter(c => c.fine_id == f).length, 0, 'fjernede kommentarer vises ikke');
  assert.match((await call(U.Tim, 'app_state')).events.map(e => e.text).join('\n'), /Tim fjernede en kommentar fra Mette/);

  await rejects(call(U.Anders, 'react_fine', { p_fine: f, p_emoji: '💩' }), /findes ikke/);
  await call(U.Anders, 'react_fine', { p_fine: f, p_emoji: '😂' });
  await call(U.Mette, 'react_fine', { p_fine: f, p_emoji: '🔥' });
  const mine = async () => (await call(U.Kasper, 'app_state')).reactions.filter(r => r.fine_id == f).map(r => [r.user_id, r.emoji]);
  assert.deepEqual(await mine(), [[U.Anders, '😂'], [U.Mette, '🔥']]);
  await call(U.Anders, 'react_fine', { p_fine: f, p_emoji: '👍' });
  assert.deepEqual((await mine()).filter(r => r[0] === U.Anders).map(r => r[1]).sort(), ['👍', '😂'].sort(), 'man kan give flere reaktioner');
  await call(U.Anders, 'react_fine', { p_fine: f, p_emoji: '😂' });
  await call(U.Anders, 'react_fine', { p_fine: f, p_emoji: '👍' });
  assert.deepEqual(await mine(), [[U.Mette, '🔥']], 'samme reaktion igen fjerner den');
  await rejects(call(U.Anders, 'react_fine', { p_fine: f, p_emoji: null }), /findes ikke/);
});

test('push: telefoner gemmes, og de rigtige får besked', async () => {
  const sub = (n) => ({ p_endpoint: `https://push.example.com/${n}`, p_p256dh: 'B'.repeat(87), p_auth: 'a'.repeat(22) });
  await rejects(call(null, 'save_push_sub', sub('x')), /permission denied|logget ind/);
  await rejects(call(U.Anders, 'save_push_sub', { ...sub('y'), p_endpoint: 'http://usikker' }), /ugyldig/);
  await rejects(call(U.Anders, 'push_test'), /Slå notifikationer til/);
  for (const n of ['Tim', 'Anders', 'Mette', 'Kurt', 'Kasper']) await call(U[n], 'save_push_sub', sub(n));
  assert.equal((await call(U.Anders, 'push_info')).devices, 1);
  await q('truncate bk.push_queue, net.calls');
  const inbox = async () => (await q(`select p.name, q.title, q.body, q.url from bk.push_queue q join bk.profiles p on p.id = q.user_id order by q.id`));
  const first = (n) => n.split(' ')[0];
  const names = (rows) => rows.map(r => first(r.name)).sort();

  // Forslag -> bøderådet (ikke den, der foreslog)
  const f = await give(U.Anders, U.Kasper, 'Push-forslag', false);
  let box = await inbox();
  assert.deepEqual(names(box), ['Kurt', 'Mette', 'Tim'], JSON.stringify(box));
  assert.ok(box.every(r => r.title === 'Nyt bødeforslag' && /Anders foreslår Glemt radio \(50 kr\.\) til Kasper/.test(r.body)));
  assert.ok((await q('select count(*)::int n from net.calls'))[0].n >= 1, 'edge-funktionen bliver kaldt');
  const call1 = (await q('select url, headers from net.calls limit 1'))[0];
  assert.match(call1.url, /functions\/v1\/send-push$/);
  assert.equal(call1.headers['x-push-secret'], (await q('select trigger_secret from bk.push_config'))[0].trigger_secret);

  // Standardvalg: bøder og indsigelser til; betalinger, kommentarer og egne forslag fra
  const prefs = (await call(U.Anders, 'push_info')).prefs;
  assert.deepEqual([prefs.boede, prefs.indsigelse, prefs.betaling, prefs.kommentar, prefs.givet], [true, true, false, false, false]);
  // Godkendt -> modtageren (forslagsstilleren har ikke slået "givet" til)
  await q('truncate bk.push_queue');
  await call(U.Mette, 'decide_fine', { p_id: f, p_approve: true });
  box = await inbox();
  assert.deepEqual(box.map(r => [first(r.name), r.title]).sort(), [['Kasper', 'Du har fået en bøde']]);
  for (const n of ['Anders', 'Mette', 'Kasper']) await call(U[n], 'save_push_prefs', { p_prefs: { kommentar: true, betaling: true, givet: true, ukendt: true, boede: 'ja' } });
  const saved = (await q('select push_prefs from bk.profiles where id = $1', [U.Anders]))[0].push_prefs;
  assert.deepEqual(saved, { kommentar: true, betaling: true, givet: true }, 'kun kendte slags og sand/falsk gemmes');
  assert.equal(box.find(r => r.name === 'Kasper').url, `#boede-${f}`);

  // Indsigelse -> rådet (ikke modtager/giver) og giveren; afgørelse -> den, der gjorde indsigelse
  await q('truncate bk.push_queue');
  await call(U.Kasper, 'object_fine', { p_id: f, p_reason: 'Ikke mig' });
  box = await inbox();
  assert.deepEqual(box.map(r => [first(r.name), r.title]).sort(), [['Anders', 'Indsigelse mod din bøde'], ['Kurt', 'Ny indsigelse'], ['Mette', 'Ny indsigelse'], ['Tim', 'Ny indsigelse']]);
  await q('truncate bk.push_queue');
  await call(U.Kurt, 'decide_objection', { p_id: f, p_accept: true, p_note: 'Det var en fejl' });
  box = await inbox();
  assert.deepEqual(box.map(r => [first(r.name), r.title]).sort(), [['Kasper', 'Du fik medhold'], ['Tim', 'En bøde er slettet']], JSON.stringify(box));

  // Kommentar -> modtager, giver og tidligere kommentatorer, ikke en selv
  await q('truncate bk.push_queue');
  await call(U.Mette, 'add_comment', { p_fine: f, p_body: 'Godt klaret' });
  assert.deepEqual(names(await inbox()), ['Anders', 'Kasper']);
  await q('truncate bk.push_queue');
  await call(U.Kasper, 'add_comment', { p_fine: f, p_body: 'Tak' });
  box = await inbox();
  assert.deepEqual(names(box), ['Anders', 'Mette']);
  assert.equal(box[0].title, 'Kasper skrev om Glemt radio');

  // Betaling -> kassereren; bekræftet -> den, der betalte
  await q('truncate bk.push_queue');
  const pay = await call(U.Anders, 'report_payment', { p_amount: 25, p_note: '' });
  assert.deepEqual((await inbox()).map(r => [first(r.name), r.title]), [['Kasper', 'Ny betaling']]);
  await q('truncate bk.push_queue');
  const pid = pay ?? (await q(`select id from bk.payments where user_id = $1 and status = 'reported' order by id desc limit 1`, [U.Anders]))[0].id;
  await call(U.Kasper, 'handle_payment', { p_id: pid, p_confirm: true, p_amount: 25, p_note: '' });
  assert.deepEqual((await inbox()).map(r => [first(r.name), r.title]), [['Anders', 'Betalingen er modtaget']]);

  // Slår man bøder fra, får man ingen besked om dem
  await call(U.Kasper, 'save_push_prefs', { p_prefs: { boede: false } });
  await q('truncate bk.push_queue');
  await give(U.Tim, U.Kasper, 'Ingen besked');
  assert.deepEqual((await q('select title from bk.push_queue where sent_at is null')).map(r => r.title), [], 'givet og godkendt med det samme: ingen besked til bøderådet');
  await call(U.Kasper, 'save_push_prefs', { p_prefs: { boede: true } });

  // Slået fra -> ingen besked; prøvebesked
  await call(U.Anders, 'drop_push_sub', { p_endpoint: sub('Anders').p_endpoint });
  assert.equal((await call(U.Anders, 'push_info')).devices, 0);
  await q('truncate bk.push_queue');
  await call(U.Tim, 'push_test');
  await rejects(call(U.Tim, 'push_test'), /Vent lidt/);
  assert.deepEqual((await inbox()).map(r => [first(r.name), r.title]), [['Tim', 'Det virker!']]);
});

test('påmindelse dagen før d. 1. til dem, der skylder', async () => {
  await q('truncate bk.push_queue');
  await q(`create or replace function bk.today() returns date language sql stable set search_path = '' as $$ select date '2027-01-31' $$`);
  try {
    const owes = (await q(`select p.name from bk.profiles p join bk.push_subs s on s.user_id = p.id and s.active
                           where p.active and bk.late_owed(p.id) > 0 order by p.name`)).map(r => r.name);
    assert.ok(owes.length > 0, 'nogen skylder i testen');
    const n = (await q('select bk.run_pay_reminder() as n'))[0].n;
    assert.ok(n >= owes.length);
    const box = await q(`select p.name, q.body from bk.push_queue q join bk.profiles p on p.id = q.user_id where q.tag = 'paamindelse' order by p.name`);
    assert.deepEqual(box.map(r => r.name), owes);
    assert.ok(box.every(r => /^I morgen d\. 1\. .*\(50 kr\.\)\. Du skylder \d+ kr\. Betal i dag/.test(r.body)), JSON.stringify(box));
    assert.equal((await q('select bk.run_pay_reminder() as n'))[0].n, 0, 'kun én gang pr. måned');
    await q(`create or replace function bk.today() returns date language sql stable set search_path = '' as $$ select date '2027-01-30' $$`);
    assert.equal((await q('select bk.run_pay_reminder() as n'))[0].n, 0, 'kun dagen før d. 1.');
  } finally {
    await q(`create or replace function bk.today() returns date language sql stable set search_path = '' as $$ select (now() at time zone 'Europe/Copenhagen')::date $$`);
  }
});

test('profilbilleder: gem, hent kun nye, fjern', async () => {
  const img = 'data:image/jpeg;base64,' + 'A'.repeat(400) + '==';
  await rejects(call(null, 'save_avatar', { p_data: img }), /permission denied|logget ind/);
  await rejects(call(U.Anders, 'save_avatar', { p_data: 'data:image/png;base64,AAAA' }), /kunne ikke gemmes/);
  await rejects(call(U.Anders, 'save_avatar', { p_data: 'data:image/jpeg;base64,AA"><script>' }), /kunne ikke gemmes/);
  await rejects(call(U.Anders, 'save_avatar', { p_data: 'data:image/jpeg;base64,' + 'A'.repeat(60001) }), /kunne ikke gemmes/);
  await call(U.Anders, 'save_avatar', { p_data: img });
  let r = await call(U.Mette, 'avatars', { p_known: JSON.stringify({}) });
  assert.equal(r.data[U.Anders], img, 'andre kan se billedet');
  const v = r.versions[U.Anders];
  r = await call(U.Mette, 'avatars', { p_known: JSON.stringify({ [U.Anders]: v }) });
  assert.deepEqual(r.data, {}, 'kendte billeder sendes ikke igen');
  assert.equal(r.versions[U.Anders], v);
  await rejects(call(U.Mette, 'admin_clear_avatar', { p_user: U.Anders }), /Kun en administrator/);
  await call(U.Tim, 'admin_clear_avatar', { p_user: U.Anders });
  r = await call(U.Mette, 'avatars', { p_known: JSON.stringify({ [U.Anders]: v }) });
  assert.equal(r.versions[U.Anders], undefined, 'fjernet billede forsvinder');
  await call(U.Anders, 'save_avatar', { p_data: img });
  await call(U.Anders, 'save_avatar', { p_data: null });
  r = await call(U.Mette, 'avatars', {});
  assert.equal(r.versions[U.Anders], undefined, 'man kan selv fjerne sit billede');
});

test('samme bøde til flere personer på én gang', async () => {
  const t = (await q(`select id, amount from bk.fine_types where active order by id limit 1`))[0];
  const args = (to, extra = {}) => ({ p_recipients: to, p_type: t.id, p_quantity: 1, p_amount: t.amount, p_reason: 'Begge to glemte radioen', ...extra });
  await rejects(call(U.Anders, 'propose_fines', args([])), /Vælg hvem/);
  await rejects(call(U.Anders, 'propose_fines', args([U.Mette, U.Mette])), /to gange/);
  const before = (await q(`select count(*)::int n from bk.fines`))[0].n;
  await rejects(call(U.Anders, 'propose_fines', args([U.Mette, U.Kasper], { p_amount: 0 })), /mellem 1 og 10.000/);
  assert.equal((await q(`select count(*)::int n from bk.fines`))[0].n, before, 'alt eller intet');
  const ids = await call(U.Anders, 'propose_fines', args([U.Mette, U.Kasper]));
  assert.equal(ids.length, 2);
  const rows = await q(`select recipient_id, proposer_id, status, reason, amount from bk.fines where id = any($1::bigint[]) order by id`, [ids]);
  assert.deepEqual(rows.map(r => [r.recipient_id, r.proposer_id, r.status, r.reason]),
    [[U.Mette, U.Anders, 'pending', 'Begge to glemte radioen'], [U.Kasper, U.Anders, 'pending', 'Begge to glemte radioen']]);
  const ids2 = await call(U.Tim, 'propose_fines', args([U.Mette, U.Kasper], { p_approve_now: true }));
  assert.deepEqual((await q(`select distinct status from bk.fines where id = any($1::bigint[])`, [ids2])).map(r => r.status), ['approved']);
});

test('ret en bøde, der venter, og ny reaktion 🤥', async () => {
  const t = (await q(`select id, amount from bk.fine_types where active order by id limit 1`))[0];
  const id = await call(U.Anders, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: t.amount, p_reason: 'Første udgave' });
  const edit = (who, extra = {}) => call(who, 'edit_fine', { p_id: id, p_quantity: 2, p_amount: t.amount * 2, p_reason: 'Rettet tekst', p_date: null, ...extra });
  await rejects(call(null, 'edit_fine', { p_id: id, p_quantity: 1, p_amount: 1, p_reason: '', p_date: null }), /permission denied|logget ind/);
  await rejects(edit(U.Kasper), /Kun den, der gav bøden, og bøderådet/);
  await rejects(edit(U.Anders, { p_amount: 0 }), /mellem 1 og 10.000/);
  await rejects(edit(U.Anders, { p_date: '2999-01-01' }), /fremtiden/);
  await edit(U.Anders);
  const f = (await q(`select quantity, amount, reason, status from bk.fines where id = $1`, [id]))[0];
  assert.deepEqual(f, { quantity: 2, amount: t.amount * 2, reason: 'Rettet tekst', status: 'pending' });
  assert.match((await q(`select text from bk.events order by id desc limit 1`))[0].text, /Anders rettede bøde #\d+ til Mette .*beløb/);
  await call(U.Tim, 'decide_fine', { p_id: id, p_approve: true, p_amount: null, p_note: null });
  // Godkendt: kun bøderådet, ikke til sig selv, ikke under indsigelse
  await rejects(edit(U.Kasper), /Kun bøderådet/);
  const council = (await q(`select name from bk.profiles where is_council or is_admin`)).map(r => r.name.split(' ')[0]);
  const giver = council.includes('Anders') ? null : U.Anders;
  if (giver) await rejects(edit(giver), /Kun bøderådet/);
  if (council.includes('Mette')) await rejects(edit(U.Mette), /til dig selv/);
  await q('truncate bk.push_queue');
  await edit(U.Tim, { p_quantity: 3, p_amount: t.amount * 3 });
  assert.equal((await q(`select amount from bk.fines where id = $1`, [id]))[0].amount, t.amount * 3);
  assert.match((await q(`select text from bk.events order by id desc limit 1`))[0].text, /Tim rettede den godkendte bøde/);
  const note = await q(`select title, body from bk.push_queue where user_id = $1`, [U.Mette]);
  assert.deepEqual(note.map(n => n.title), ['Din bøde er rettet']);
  await call(U.Mette, 'object_fine', { p_id: id, p_reason: 'Det passer ikke' });
  await rejects(edit(U.Tim), /indsigelse, der venter/);
  await call(U.Mette, 'withdraw_objection', { p_id: id });
  await call(U.Tim, 'annul_fine', { p_id: id, p_note: 'Fjernet i test' });
  await rejects(edit(U.Tim), /kan ikke rettes/);

  await call(U.Mette, 'react_fine', { p_fine: id, p_emoji: '🤥' });
  assert.equal((await q(`select emoji from bk.reactions where fine_id = $1 and user_id = $2 and active`, [id, U.Mette]))[0].emoji, '🤥');
  await rejects(call(U.Mette, 'react_fine', { p_fine: id, p_emoji: '🍕' }), /findes ikke/);
});

test('backup-påmindelse hver 14. dag og månedens opgørelse', async () => {
  await rejects(call(U.Anders, 'mark_export'), /Kun admin/);
  await q('truncate bk.push_queue');
  const inbox = async () => (await q(`select p.name, q.title, q.body, q.url from bk.push_queue q join bk.profiles p on p.id = q.user_id order by q.id`));
  const run = async (fn) => (await q(`select bk.${fn}() as n`))[0].n;
  // Aldrig hentet: påmindelse med det samme, derefter igen om 7 dage
  assert.ok(await run('run_export_reminder') >= 1);
  let box = await inbox();
  assert.deepEqual(box.map(r => [r.name.split(' ')[0], r.title, r.url]), [['Tim', 'Tid til backup', '#styring-regneark']]);
  assert.match(box[0].body, /ikke hentet regnearket endnu/);
  assert.equal(await run('run_export_reminder'), 0, 'ikke igen samme dag');
  const next = async () => (await q(`select round(extract(epoch from export_next_at - now()) / 86400) d from bk.settings`))[0].d;
  assert.equal(Number(await next()), 7);
  // Udskyd: kun admin, 1-60 dage
  await rejects(call(U.Anders, 'snooze_export', { p_days: 1 }), /Kun admin/);
  await rejects(call(U.Tim, 'snooze_export', { p_days: 0 }), /mellem 1 og 60/);
  await call(U.Tim, 'snooze_export', { p_days: 1 });
  assert.equal(Number(await next()), 1);
  // Hentet: næste om 14 dage, og admin ser begge tider
  await call(U.Tim, 'mark_export');
  assert.equal(Number(await next()), 14);
  assert.equal(await run('run_export_reminder'), 0, 'hentet for nylig: ingen påmindelse');
  const st = await call(U.Tim, 'app_state');
  assert.ok(st.settings.last_export_at && st.settings.export_next_at, 'admin ser hvornår der sidst blev hentet og næste påmindelse');
  const sa = (await call(U.Anders, 'app_state')).settings;
  assert.equal(sa.last_export_at, null); assert.equal(sa.export_next_at, null);
  await q(`update bk.settings set last_export_at = now() - interval '16 days', export_next_at = now() - interval '2 days'`);
  await q('truncate bk.push_queue');
  await run('run_export_reminder');
  assert.match((await inbox())[0].body, /Det er 16 dage siden/);

  // Opgørelse: november er markeret som sendt ved opsætningen, så intet sker nu
  await q('truncate bk.push_queue');
  assert.equal(await run('run_monthly_summary'), 0);
  // Lad som om sidste måned ikke er sendt, og læg en godkendt bøde i sidste måned
  await q(`update bk.settings set summary_month = null`);
  const t = (await q(`select id from bk.fine_types where active order by id limit 1`))[0];
  const fid = await call(U.Tim, 'propose_fine', { p_recipient: U.Kurt, p_type: t.id, p_quantity: 1, p_amount: 999, p_reason: 'Sidste måned', p_approve_now: true });
  await q(`update bk.fines set created_at = date_trunc('month', now()) - interval '3 days' where id = $1`, [fid]);
  await q('truncate bk.push_queue');
  assert.ok(await run('run_monthly_summary') >= 5);
  box = await inbox();
  assert.ok(box.length >= 3, 'alle med notifikationer får opgørelsen: ' + box.length);
  assert.match(box[0].title, /^Sådan gik \w+/);
  assert.match(box[0].body, /^Månedens bødekonge: Kurt[^:]* med \d+ bøder? \([\d.]+ kr\.\)\. Der blev givet \d+ bøder for i alt [\d.]+ kr\., og kassen fik [\d.]+ kr\. ind\.$/);
  assert.equal(await run('run_monthly_summary'), 0, 'kun én gang pr. måned');
  // Bødekongen er den med flest bøder, ikke flest kroner (samme regel som på Hjem og Ranglisten)
  const kings = Object.fromEntries((await q(`select recipient_id id, count(*)::int n from bk.fines where status = 'approved'
    and created_at >= date_trunc('month', now()) - interval '1 month' and created_at < date_trunc('month', now()) group by 1`)).map(r => [r.id, r.n]));
  for (let i = 0; i <= Math.max(...Object.values(kings)); i++) {
    const f = await call(U.Tim, 'propose_fine', { p_recipient: U.Mette, p_type: t.id, p_quantity: 1, p_amount: 1, p_reason: `Lille ${i}`, p_approve_now: true });
    await q(`update bk.fines set created_at = date_trunc('month', now()) - interval '3 days' where id = $1`, [f]);
  }
  await q(`update bk.settings set summary_month = null`); await q('truncate bk.push_queue');
  await run('run_monthly_summary');
  assert.match((await inbox())[0].body, /^Månedens bødekonge: Mette/);
  // Slår man opgørelsen fra, får man den ikke
  await call(U.Mette, 'save_push_prefs', { p_prefs: JSON.stringify({ opgoerelse: false }) });
  await q(`update bk.settings set summary_month = null`); await q('truncate bk.push_queue');
  await run('run_monthly_summary');
  assert.ok(!(await inbox()).some(r => r.name.startsWith('Mette')));
});

test('tal på app-ikonet, @nævn i kommentarer og besked om reaktioner', async () => {
  const code = (await q('select invite_code from bk.settings'))[0].invite_code;
  for (const n of ['Bodil', 'Bodil Hansen', 'Søren']) await signup(n, code, `${randomUUID()}@firma.dk`);
  const badge = async (id) => (await q('select bk.badge_count($1) as n', [id]))[0].n;
  const sub = (n) => ({ p_endpoint: `https://push.example.com/${encodeURIComponent(n)}`, p_p256dh: 'B'.repeat(87), p_auth: 'a'.repeat(22) });
  for (const n of ['Bodil', 'Bodil Hansen', 'Søren']) await call(U[n], 'save_push_sub', sub(n));

  // Ikonet: egne bøder, der ikke er betalt, og ting man skal tage sig af
  assert.equal(await badge(U.Søren), 0);
  const timBefore = await badge(U.Tim), kasperBefore = await badge(U.Kasper);
  const pend = await give(U.Bodil, U.Søren, 'Venter', false);
  assert.equal(await badge(U.Søren), 0, 'en bøde, der venter, skal ikke betales endnu');
  assert.equal(await badge(U.Tim), timBefore + 1, 'admin skal tage stilling til forslaget');
  await call(U.Tim, 'decide_fine', { p_id: pend, p_approve: true });
  const f2 = await give(U.Tim, U.Søren, 'Igen');
  assert.equal(await badge(U.Søren), 2);
  assert.equal(await badge(U.Tim), timBefore);
  await call(U.Søren, 'report_payment', { p_amount: 50, p_note: '' });
  assert.equal(await badge(U.Søren), 1, 'meldt betalt tæller som klaret');
  assert.equal(await badge(U.Kasper), kasperBefore + 1, 'kassereren skal bekræfte betalingen');
  await call(U.Søren, 'object_fine', { p_id: f2, p_reason: 'Uenig' });
  assert.equal(await badge(U.Søren), 0, 'en bøde med indsigelse skal ikke betales nu');
  let sp = (await call(U.Søren, 'app_state')).people.find(p => p.id === U.Søren);
  assert.deepEqual([sp.fined, sp.balance], [50, 50], 'mens indsigelsen venter, skylder man ikke bøden (Tims ønske)');
  assert.ok(!(await call(U.Søren, 'app_state')).fines.find(f => String(f.id) === String(f2)).paid_amount, 'betalinger går ikke til bøden med indsigelse');
  const f3 = await give(U.Tim, U.Søren, 'Tredje');
  await call(U.Søren, 'report_payment', { p_amount: 50, p_note: '' });
  assert.equal(await badge(U.Søren), 0, 'betalt alt andet end bøden med indsigelse: intet mangler (Tims fejl)');
  await call(U.Tim, 'annul_fine', { p_id: f3, p_note: 'Kun til test' });
  await call(U.Søren, 'withdraw_objection', { p_id: f2 });

  // @nævn: fulde navn, eller fornavn hvis det er entydigt; ikke dobbelt besked
  const ment = async (t) => (await q('select bk.mentioned($1) as m', [t]))[0].m.sort();
  assert.deepEqual(await ment('@Bodil Hansen ser du det?'), [U['Bodil Hansen']]);
  assert.deepEqual(await ment('@bodil og @Bodil Hansen'), [U.Bodil, U['Bodil Hansen']].sort());
  assert.deepEqual(await ment('Hej @Søren!'), [U.Søren]);
  assert.deepEqual(await ment('mail@Sørensen.dk og @Sørens'), []);
  assert.deepEqual(await ment('ingen snabel-a'), []);
  await q('truncate bk.push_queue');
  await call(U['Bodil Hansen'], 'add_comment', { p_fine: f2, p_body: 'Se lige her @Bodil og @Søren' });
  const inbox = async () => (await q(`select p.name, q.title, q.body from bk.push_queue q join bk.profiles p on p.id = q.user_id order by p.name`));
  assert.deepEqual((await inbox()).map(r => [r.name, r.title]),
    [['Bodil', 'Bodil Hansen nævnte dig'], ['Søren', 'Bodil Hansen nævnte dig']], 'Søren får kun én besked, selv om han fik bøden');
  await call(U.Bodil, 'save_push_prefs', { p_prefs: JSON.stringify({ naevnt: false }) });
  await q('truncate bk.push_queue');
  await call(U.Søren, 'add_comment', { p_fine: f2, p_body: '@Bodil stop' });
  assert.deepEqual(await inbox(), [], 'slået fra: ingen besked');

  // Reaktioner: fra fra start; slår man det til, får modtager og giver besked første gang
  assert.equal((await call(U.Søren, 'push_info')).prefs.reaktion, false);
  await q('truncate bk.push_queue');
  await call(U.Bodil, 'react_fine', { p_fine: pend, p_emoji: '😂' });
  assert.deepEqual(await inbox(), []);
  for (const n of ['Søren', 'Bodil']) await call(U[n], 'save_push_prefs', { p_prefs: JSON.stringify({ reaktion: true }) });
  await call(U['Bodil Hansen'], 'react_fine', { p_fine: pend, p_emoji: '🔥' });
  assert.deepEqual((await inbox()).map(r => [r.name, r.title, r.body]), [
    ['Bodil', 'Bodil Hansen reagerede 🔥', 'På bøden "Glemt radio", som du gav Søren'],
    ['Søren', 'Bodil Hansen reagerede 🔥', 'På din bøde "Glemt radio"']]);
  await q('truncate bk.push_queue');
  await call(U['Bodil Hansen'], 'react_fine', { p_fine: pend, p_emoji: '🔥' });
  await call(U['Bodil Hansen'], 'react_fine', { p_fine: pend, p_emoji: '🔥' });
  assert.deepEqual(await inbox(), [], 'ikke igen, når man tager den af og på');
  await call(U.Søren, 'react_fine', { p_fine: pend, p_emoji: '👍' });
  assert.deepEqual((await inbox()).map(r => [r.name, r.title]), [['Bodil', 'Søren reagerede 👍']], 'modtageren får ikke besked om sin egen reaktion');
});

test('fortryd, afstemning af kassen, ugens bøde og streaks', async () => {
  const code = (await q('select invite_code from bk.settings'))[0].invite_code;
  for (const n of ['Ulla', 'Viggo']) await signup(n, code, `${randomUUID()}@firma.dk`);
  const sub = (n) => ({ p_endpoint: `https://push.example.com/${n}`, p_p256dh: 'B'.repeat(87), p_auth: 'a'.repeat(22) });
  for (const n of ['Ulla', 'Viggo']) await call(U[n], 'save_push_sub', sub(n));
  const inbox = async () => (await q(`select p.name, q.title, q.body, q.result from bk.push_queue q join bk.profiles p on p.id = q.user_id order by q.id`));

  // 1. Fortryd: kun giveren, kun lige efter, og bøden forsvinder helt
  const ids = [await give(U.Tim, U.Ulla, 'Fejl'), await give(U.Tim, U.Viggo, 'Fejl')];
  await rejects(call(U.Ulla, 'undo_fines', { p_ids: ids }), /kan ikke fortrydes/);
  assert.equal(await call(U.Tim, 'undo_fines', { p_ids: ids }), 2);
  const st = await call(U.Tim, 'app_state');
  assert.ok(!st.fines.some(f => ids.map(String).includes(String(f.id))), 'fortrudte bøder vises ikke');
  assert.equal(st.people.find(p => p.id === U.Ulla).balance, 0);
  await rejects(call(U.Tim, 'undo_fines', { p_ids: ids }), /kan ikke fortrydes/);
  const late = await give(U.Tim, U.Ulla, 'For sent at fortryde');
  await q(`update bk.fines set created_at = now() - interval '1 minute' where id = $1`, [late]);
  await rejects(call(U.Tim, 'undo_fines', { p_ids: [late] }), /kan ikke fortrydes/);
  await call(U.Tim, 'annul_fine', { p_id: late, p_note: 'Ryd op i testen' });

  // 4. Afstemning: kun kassereren (og admin)
  await rejects(call(U.Ulla, 'save_box_count', { p_amount: 100 }), /Kun kassereren/);
  await rejects(call(U.Kasper, 'save_box_count', { p_amount: -5 }), /Skriv beløbet/);
  await call(U.Kasper, 'save_box_count', { p_amount: 1234 });
  assert.equal((await call(U.Kasper, 'app_state')).settings.box_count_amount, 1234);
  assert.equal((await call(U.Ulla, 'app_state')).settings.box_count_amount, null, 'kun kassereren ser afstemningen');
  const p1 = await call(U.Ulla, 'report_payment', { p_amount: 10, p_note: '' }) ?? (await q(`select id from bk.payments where user_id = $1 order by id desc limit 1`, [U.Ulla]))[0].id;
  const p2 = await call(U.Viggo, 'report_payment', { p_amount: 20, p_note: '' }) ?? (await q(`select id from bk.payments where user_id = $1 order by id desc limit 1`, [U.Viggo]))[0].id;
  await rejects(call(U.Ulla, 'confirm_payments', { p_ids: [p1, p2] }), /Kun kassereren/);
  assert.equal(await call(U.Kasper, 'confirm_payments', { p_ids: [p1, p2] }), 2);
  assert.deepEqual((await q(`select status from bk.payments where id = any($1::bigint[]) order by id`, [[p1, p2]])).map(r => r.status), ['confirmed', 'confirmed']);
  await rejects(call(U.Kasper, 'confirm_payments', { p_ids: [p1] }), /venter ikke længere/);

  // 10. Streak: bødefri i mindst 14 dage -> alle andre får besked, når den bliver brudt
  await q(`update bk.profiles set created_at = now() - interval '30 days' where id = $1`, [U.Viggo]);
  await q('truncate bk.push_queue');
  const sb = await give(U.Tim, U.Viggo, 'Streak brydes');
  let box = (await inbox()).filter(r => r.title === 'Streak brudt 💥');
  assert.ok(box.length >= 1 && box.every(r => r.name !== 'Viggo'), JSON.stringify(box));
  assert.match(box[0].body, /^Viggo var bødefri i 30 dage, men fik nu "Glemt radio"\.$/);
  await q('truncate bk.push_queue');
  await give(U.Tim, U.Viggo, 'Igen samme dag');
  assert.equal((await inbox()).filter(r => r.title === 'Streak brudt 💥').length, 0, 'kun når en lang streak brydes');
  // Fortryder man bøden lige efter, stoppes beskeder, der ikke er sendt endnu
  await q('truncate bk.push_queue');
  await q(`update bk.profiles set created_at = now() - interval '30 days' where id = $1`, [U.Ulla]);
  const oops = await give(U.Tim, U.Ulla, 'Ups');
  await call(U.Tim, 'undo_fines', { p_ids: [oops] });
  assert.ok((await inbox()).filter(r => r.title === 'Streak brudt 💥').every(r => r.result === 'fortrudt'));

  // 9. Ugens bøde: flest reaktioner i sidste uge -> alle får besked, én gang
  await q(`update bk.fines set created_at = date_trunc('week', now()) - interval '3 days' where id = $1`, [sb]);
  for (const n of ['Ulla', 'Mette', 'Kurt']) await call(U[n], 'react_fine', { p_fine: sb, p_emoji: '😂' });
  await q(`update bk.settings set weekly_sent = null`);
  await q('truncate bk.push_queue');
  assert.ok((await q('select bk.run_weekly_fine() n'))[0].n >= 3);
  box = await inbox();
  assert.ok(box.every(r => r.title === 'Ugens bøde 🏆'));
  assert.equal(box[0].body, 'Viggo fik "Glemt radio" og fik 3 reaktioner.');
  assert.equal((await q('select bk.run_weekly_fine() n'))[0].n, 0, 'kun én gang pr. uge');
  const prefs = (await call(U.Ulla, 'push_info')).prefs;
  assert.deepEqual([prefs.ugens, prefs.streak], [true, true]);
});

test('sæsonpause: ingen automatiske bøder eller beskeder, og Artigbøden gælder kun hele måneder', async () => {
  const set = async () => (await q('select * from bk.settings where id = 1'))[0];
  const monthly = async () => {
    await q('truncate bk.late_fee_runs, bk.artig_runs, bk.reminder_runs, bk.push_queue');
    await q('update bk.settings set summary_month = null, weekly_sent = null, export_next_at = null');
  };
  const autoFines = async () => (await q('select count(*)::int n from bk.fines where proposer_id is null'))[0].n;
  await rejects(call(U.Kurt, 'admin_set_season', { p_paused: true }), /Kun administratorer/);
  await rejects(call(U.Tim, 'admin_set_season', { p_paused: null }), /Vælg, om/);
  await rejects(call(null, 'admin_set_season', { p_paused: true }), /permission denied/);

  // Pause: alt det automatiske giver 0, selv om nogen skylder penge
  await monthly();
  await call(U.Tim, 'admin_set_season', { p_paused: true });
  assert.equal((await call(U.Kurt, 'app_state')).settings.season_paused, true, 'alle kan se, at der er pause');
  const before = await autoFines();
  assert.ok((await q('select count(*)::int n from bk.profiles p where p.active and bk.late_owed(p.id) > 0'))[0].n > 0, 'nogen skylder');
  await q('select bk.run_monthly_fees()');
  for (const f of ['run_late_fees', 'run_artig_fees', 'run_pay_reminder', 'run_monthly_summary', 'run_weekly_fine', 'run_export_reminder']) {
    assert.equal((await q(`select bk.${f}() n`))[0].n, 0, f);
  }
  assert.equal(await autoFines(), before);
  assert.equal((await q('select count(*)::int n from bk.push_queue'))[0].n, 0, 'ingen beskeder');
  assert.equal((await q('select count(*)::int n from bk.late_fee_runs'))[0].n, 0, 'måneden er ikke brugt op');

  // Et fejltryk samme dag starter ikke en ny sæson
  await q('update bk.settings set season_start = null');
  await call(U.Tim, 'admin_set_season', { p_paused: false });
  assert.equal((await set()).season_start, null);
  await call(U.Tim, 'admin_set_season', { p_paused: true });
  await q(`update bk.settings set season_paused_at = now() - interval '90 days'`);
  await call(U.Tim, 'admin_set_season', { p_paused: false });
  const today = (await q('select bk.today()::text d'))[0].d;
  assert.equal((await q('select season_start::text d from bk.settings'))[0].d, today, 'sæsonen starter i dag');

  // Sidste måned lå før sæsonen: ingen Artigbøde og ingen opgørelse, men sen betaling og backup kører igen
  assert.equal((await q('select bk.run_artig_fees() n'))[0].n, 0);
  assert.equal((await q('select bk.run_monthly_summary() n'))[0].n, 0);
  assert.ok((await q('select bk.run_late_fees() n'))[0].n > 0);
  assert.ok((await q('select bk.run_export_reminder() n'))[0].n > 0);

  // Sæsonen i gang hele sidste måned: kun dem, der var oprettet før den 1., får Artigbøden
  await monthly();
  const first = `(date_trunc('month', bk.today()::timestamp) - interval '1 month')`;
  await q(`update bk.settings set season_start = ${first}::date`);
  await q(`update bk.fines set created_at = now() where created_at < now()`);
  await q(`update bk.profiles set created_at = now() - interval '200 days'`);
  await q(`update bk.profiles set created_at = (${first} + interval '1 minute') at time zone 'Europe/Copenhagen' where id = $1`, [U.Kurt]);
  await q(`update bk.profiles set created_at = (${first} - interval '1 minute') at time zone 'Europe/Copenhagen' where id = $1`, [U.Kasper]);
  const maxId = (await q('select max(id)::bigint m from bk.fines'))[0].m;
  assert.ok((await q('select bk.run_artig_fees() n'))[0].n > 0);
  const got = (await q('select recipient_id from bk.fines where id > $1', [maxId])).map(r => r.recipient_id);
  assert.ok(got.includes(U.Kasper), 'oprettet lige før den 1.');
  assert.ok(!got.includes(U.Kurt), 'oprettet lige efter den 1.');
});

test('en fortrudt eller tilbagetrukket bøde kan sendes igen med det samme', async () => {
  const type = (await q(`select id from bk.fine_types where title = 'Glemt radio'`))[0].id;
  const send = (amount) => call(U.Tim, 'propose_fine', { p_recipient: U.Viggo, p_type: type, p_quantity: 1, p_amount: amount, p_reason: 'Send igen' });
  const a = await send(20);
  await rejects(send(40), /præcis den samme/);
  await call(U.Tim, 'undo_fines', { p_ids: [a] });
  const b = await send(40);
  await rejects(send(40), /præcis den samme/);
  await call(U.Tim, 'withdraw_fine', { p_id: b });
  assert.ok(await send(30));
});

test('afstemningen husker tallene fra dengang, der blev talt', async () => {
  await call(U.Kasper, 'save_box_count', { p_amount: 500 });
  const s1 = (await call(U.Kasper, 'app_state')).settings;
  const sum = async (w) => (await q(`select coalesce(sum(amount), 0)::int s from bk.payments where ${w}`))[0].s;
  assert.equal(s1.box_count_confirmed, await sum(`status = 'confirmed' and method = 'mobilepay'`));
  assert.equal(s1.box_count_reported, await sum(`status = 'reported'`));
  await call(U.Viggo, 'report_payment', { p_amount: 15, p_note: '' });
  const s2 = (await call(U.Kasper, 'app_state')).settings;
  assert.equal(s2.box_count_reported, s1.box_count_reported, 'nye betalinger ændrer ikke en gammel afstemning');
  assert.equal((await call(U.Ulla, 'app_state')).settings.box_count_confirmed, null, 'kun kassereren ser tallene');
});
