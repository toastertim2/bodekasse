// Områdets Bødekasse – sender push-notifikationer fra køen bk.push_queue.
//
// Kaldes af databasen (pg_net), når der lægges noget i køen, og af et cron-job
// hvert 10. minut. Kaldet skal have hemmeligheden fra bk.push_config i
// headeren x-push-secret. Nøglerne (VAPID) laves første gang og gemmes i
// bk.push_config, så der ikke er nogen hemmeligheder i koden.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import webpush from 'npm:web-push@3.6.7';
import postgres from 'https://deno.land/x/postgresjs@v3.4.5/mod.js';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false, idle_timeout: 20 });
const APP_URL = 'https://toastertim2.github.io/bodekasse/';

type Config = { trigger_secret: string; vapid_public: string | null; vapid_private: string | null };

async function config(): Promise<Config | undefined> {
  let [c] = await sql<Config[]>`select trigger_secret, vapid_public, vapid_private from bk.push_config where id = 1`;
  if (c && (!c.vapid_public || !c.vapid_private)) {
    const k = webpush.generateVAPIDKeys();
    [c] = await sql<Config[]>`
      update bk.push_config
         set vapid_public = coalesce(vapid_public, ${k.publicKey}),
             vapid_private = coalesce(vapid_private, ${k.privateKey})
       where id = 1
      returning trigger_secret, vapid_public, vapid_private`;
  }
  return c;
}

// Krypterer beskeden med web-push og sender den med fetch.
async function send(sub: { endpoint: string; p256dh: string; auth: string }, payload: string, c: Config) {
  const d = webpush.generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    {
      TTL: 60 * 60 * 24,
      urgency: 'normal',
      vapidDetails: { subject: APP_URL, publicKey: c.vapid_public!, privateKey: c.vapid_private! },
    },
  );
  const headers = { ...d.headers } as Record<string, string>;
  delete headers['Content-Length'];
  const res = await fetch(d.endpoint, { method: d.method, headers, body: new Uint8Array(d.body) });
  await res.body?.cancel();
  return res.status;
}

Deno.serve(async (req) => {
  try {
    const c = await config();
    if (!c || req.headers.get('x-push-secret') !== c.trigger_secret) {
      return new Response('forbidden', { status: 403 });
    }
    let sent = 0, failed = 0;
    for (let round = 0; round < 5; round++) {
      const jobs = await sql`
        update bk.push_queue q set taken_at = now(), tries = q.tries + 1
         where q.id in (select id from bk.push_queue
                         where sent_at is null and tries < 3
                           and (taken_at is null or taken_at < now() - interval '2 minutes')
                         order by id limit 100 for update skip locked)
        returning q.id, q.user_id, q.title, q.body, q.url, q.tag`;
      if (!jobs.length) break;
      for (const j of jobs) {
        const subs = await sql`select id, endpoint, p256dh, auth from bk.push_subs where user_id = ${j.user_id} and active`;
        // Tallet på app-ikonet: det, personen skal tage sig af lige nu (bk.badge_count).
        let badge: number | undefined;
        try { badge = Number((await sql`select bk.badge_count(${j.user_id}) as n`)[0]?.n ?? 0); } catch { badge = undefined; }
        const payload = JSON.stringify({ title: j.title, body: j.body, url: APP_URL + (j.url || ''), tag: j.tag || '', badge });
        const results: string[] = [];
        for (const s of subs) {
          let status = 0;
          try { status = await send(s, payload, c); } catch (e) { results.push('fejl: ' + String((e as Error)?.message || e).slice(0, 60)); }
          if (status >= 200 && status < 300) {
            sent++; results.push(String(status));
            await sql`update bk.push_subs set fails = 0 where id = ${s.id}`;
          } else {
            failed++; if (status) results.push(String(status));
            if (status === 404 || status === 410) await sql`update bk.push_subs set active = false, updated_at = now() where id = ${s.id}`;
            else await sql`update bk.push_subs set fails = fails + 1, active = fails < 4, updated_at = now() where id = ${s.id}`;
          }
        }
        await sql`update bk.push_queue set sent_at = now(), result = ${results.join(',').slice(0, 200) || 'ingen telefon'} where id = ${j.id}`;
      }
    }
    return Response.json({ sent, failed });
  } catch (e) {
    console.error('send-push fejlede', e);
    return new Response('fejl', { status: 500 });
  }
});
