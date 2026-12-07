import { beforeAll, describe, expect, it } from 'vitest';
import { CLASS_PACKAGE_GROUP_EMBED, CLASS_PACKAGE_STUDENT_EMBED } from '@/lib/packages-db';
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Sve migracije na pravom Postgresu, sa zamenom za Supabase auth šemu: RLS i okidači se proveravaju stvarno.
const dir = path.resolve(__dirname, '../supabase/migrations');
const migrations = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(path.join(dir, f), 'utf8').replace(/create extension[^;]*;/g, '')); // gen_random_uuid je ugrađen u Postgres.
const db = new PGlite();

const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001', ORG_B = 'bbbbbbbb-0000-4000-8000-000000000001';
const OWN_A = 'aaaaaaaa-0000-4000-8000-000000000002', TEA_A = 'aaaaaaaa-0000-4000-8000-000000000003', OWN_B = 'bbbbbbbb-0000-4000-8000-000000000002', SUP = 'cccccccc-0000-4000-8000-000000000001';
const ST_A = 'aaaaaaaa-0000-4000-8000-000000000010', ST_A2 = 'aaaaaaaa-0000-4000-8000-000000000011', ST_B = 'bbbbbbbb-0000-4000-8000-000000000010';
const G_A = 'aaaaaaaa-0000-4000-8000-000000000020', G_A2 = 'aaaaaaaa-0000-4000-8000-000000000021', G_B = 'bbbbbbbb-0000-4000-8000-000000000020';

// Upit kao prijavljeni korisnik (uloga authenticated, sa RLS-om).
async function as<T = Record<string, unknown>>(uid: string, sql: string): Promise<T[]> {
  await db.exec(`select set_config('request.jwt.claim.sub', '${uid}', false); set role authenticated;`);
  try {
    return (await db.query<T>(sql)).rows;
  } finally {
    await db.exec('reset role;');
  }
}
const fails = async (uid: string, sql: string) => {
  let failed = false;
  try { await as(uid, sql); } catch { failed = true; }
  return failed;
};

beforeAll(async () => {
  await db.exec(`
    create role authenticated nologin; create role anon nologin;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated, anon;
    grant execute on function auth.uid() to authenticated, anon;
  `);
  for (const m of migrations) await db.exec(m);
  await db.exec(`
    grant usage on schema public to authenticated, anon;
    grant all on all tables in schema public to authenticated;
    grant all on all sequences in schema public to authenticated;
    insert into auth.users values ('${OWN_A}'), ('${TEA_A}'), ('${OWN_B}'), ('${SUP}');
    insert into organizations (id, name) values ('${ORG_A}', 'A'), ('${ORG_B}', 'B');
    insert into profiles (id, org_id, role, full_name) values ('${OWN_A}', '${ORG_A}', 'owner', 'Vlasnik A'), ('${TEA_A}', '${ORG_A}', 'teacher', 'Predavač A'), ('${OWN_B}', '${ORG_B}', 'owner', 'Vlasnik B'), ('${SUP}', null, 'superadmin', 'Admin');
    insert into students (id, org_id, first_name) values ('${ST_A}', '${ORG_A}', 'Ana'), ('${ST_A2}', '${ORG_A}', 'Luka'), ('${ST_B}', '${ORG_B}', 'Sara');
    insert into groups (id, org_id, name, teacher_id) values ('${G_A}', '${ORG_A}', 'G1', '${TEA_A}'), ('${G_A2}', '${ORG_A}', 'G2', null), ('${G_B}', '${ORG_B}', 'GB', null);
    insert into group_members (group_id, student_id, org_id) values ('${G_A}', '${ST_A}', '${ORG_A}');
  `);
});

describe('migracije', () => {
  it('mogu da se pokrenu dvaput bez greške', async () => {
    for (const m of migrations.slice(-2)) await db.exec(m);
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pg_tables where schemaname = 'public' and not rowsecurity");
    expect(rows[0].n).toBe(0); // Svaka tabela ima RLS.
  });
});

describe('izolacija škola', () => {
  it('link za roditelje ne može da pokaže učenika druge škole', async () => {
    // Ovo je bio propust: vlasnik škole B je mogao da napravi link ka učeniku škole A.
    expect(await fails(OWN_B, `insert into parent_links (token, student_id, org_id) values ('napad-link-12345678901', '${ST_A}', '${ORG_B}')`)).toBe(true);
    expect(await fails(OWN_A, `insert into parent_links (token, student_id, org_id) values ('ok-link-1234567890123', '${ST_A}', '${ORG_A}')`)).toBe(false);
  });
  it('dolazak ne može da se upiše za učenika druge škole', async () => {
    expect(await fails(OWN_B, `insert into checkins (org_id, student_id, kind) values ('${ORG_B}', '${ST_A}', 'in')`)).toBe(true);
    expect(await fails(OWN_B, `insert into checkins (org_id, student_id, kind) values ('${ORG_A}', '${ST_A}', 'in')`)).toBe(true);
  });
  it('nove tabele odbijaju mešanje škola', async () => {
    expect(await fails(OWN_B, `insert into group_waitlist (group_id, student_id, org_id) values ('${G_B}', '${ST_A}', '${ORG_B}')`)).toBe(true);
    expect(await fails(OWN_B, `insert into class_packages (group_id, student_id, org_id, classes_total) values ('${G_B}', '${ST_A}', '${ORG_B}', 8)`)).toBe(true);
    expect(await fails(OWN_B, `insert into announcements (group_id, org_id, title) values ('${G_A}', '${ORG_B}', 'x')`)).toBe(true);
    expect(await fails(OWN_B, `insert into reminders (org_id, student_id, channel, kind) values ('${ORG_B}', '${ST_A}', 'email', 'manual')`)).toBe(true);
  });
  it('nadoknada ne može da pokazuje na čas druge škole', async () => {
    const [{ id }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A}', '2026-01-05', '10:00', 'cancelled') returning id`);
    expect(await fails(OWN_B, `insert into sessions (org_id, group_id, date, start_time, status, makeup_for) values ('${ORG_B}', '${G_B}', '2026-01-06', '10:00', 'planned', '${id}')`)).toBe(true);
  });
  it('druga škola ne vidi tuđe podatke u novim tabelama', async () => {
    await as(OWN_A, `insert into announcements (org_id, title) values ('${ORG_A}', 'Samo za A')`);
    await db.exec(`insert into absence_notices (org_id, student_id, date) values ('${ORG_A}', '${ST_A}', '2026-12-01'); insert into audit_log (action, org_id) values ('test', '${ORG_A}');`);
    expect(await as(OWN_B, 'select * from announcements')).toEqual([]);
    expect(await as(OWN_B, 'select * from absence_notices')).toEqual([]);
    expect(await as(OWN_B, 'select * from audit_log')).toEqual([]);
    expect((await as(OWN_A, 'select * from audit_log')).length).toBe(1);
  });
});

describe('prava predavača', () => {
  it('vidi izostanak svog učenika, a ne tuđeg', async () => {
    expect((await as(TEA_A, 'select * from absence_notices')).length).toBe(1);
    await db.exec(`delete from group_members where student_id = '${ST_A}'`);
    expect(await as(TEA_A, 'select * from absence_notices')).toEqual([]);
    await db.exec(`insert into group_members (group_id, student_id, org_id) values ('${G_A}', '${ST_A}', '${ORG_A}')`);
  });
  it('obaveštenje objavljuje samo za svoju grupu', async () => {
    expect(await fails(TEA_A, `insert into announcements (org_id, group_id, title) values ('${ORG_A}', '${G_A}', 'moja grupa')`)).toBe(false);
    expect(await fails(TEA_A, `insert into announcements (org_id, group_id, title) values ('${ORG_A}', '${G_A2}', 'tuđa grupa')`)).toBe(true);
    expect(await fails(TEA_A, `insert into announcements (org_id, title) values ('${ORG_A}', 'svima')`)).toBe(true);
  });
  it('ne vidi dnevnik, zaduženja ni podsetnike', async () => {
    expect(await as(TEA_A, 'select * from audit_log')).toEqual([]);
    expect(await as(TEA_A, 'select * from charges')).toEqual([]);
    expect(await as(TEA_A, 'select * from reminders')).toEqual([]);
  });
  it('poništava samo svoj upis dolaska iz poslednjih sat vremena', async () => {
    const [{ id }] = await as<{ id: string }>(TEA_A, `insert into checkins (org_id, student_id, kind, created_by) values ('${ORG_A}', '${ST_A}', 'in', '${TEA_A}') returning id`);
    const [{ id: old }] = await as<{ id: string }>(TEA_A, `insert into checkins (org_id, student_id, kind, created_by, at) values ('${ORG_A}', '${ST_A}', 'in', '${TEA_A}', now() - interval '2 hours') returning id`);
    expect(await as(TEA_A, `delete from checkins where id = '${old}' returning id`)).toEqual([]);
    expect((await as(TEA_A, `delete from checkins where id = '${id}' returning id`)).length).toBe(1);
  });
});

describe('uplate', () => {
  it('samo mesečna članarina je jedinstvena po mesecu', async () => {
    const insert = (kind: string, group: string | null = G_A) => as(OWN_A, `insert into charges (org_id, student_id, group_id, period, amount, kind) values ('${ORG_A}', '${ST_A}', ${group ? `'${group}'` : 'null'}, '2026-11', 100, '${kind}')`);
    await insert('monthly');
    await expect(insert('monthly')).rejects.toThrow();
    await insert('extra', null);
    await insert('extra', null); // Dva dodatna zaduženja u mesecu su sada dozvoljena.
    await insert('package');
    await insert('package');
  });
  it('isti red izvoda ne može dvaput na isto zaduženje, a može na dva različita i kao avans', async () => {
    const [c1] = await as<{ id: string }>(OWN_A, `insert into charges (org_id, student_id, period, amount, kind) values ('${ORG_A}', '${ST_A}', '2026-10', 100, 'extra') returning id`);
    const [c2] = await as<{ id: string }>(OWN_A, `insert into charges (org_id, student_id, period, amount, kind) values ('${ORG_A}', '${ST_A}', '2026-09', 100, 'extra') returning id`);
    const pay = (charge: string | null) => as(OWN_A, `insert into payments (org_id, student_id, charge_id, amount, statement_hash) values ('${ORG_A}', '${ST_A}', ${charge ? `'${charge}'` : 'null'}, 50, 'hash-1')`);
    await pay(c1.id);
    await expect(pay(c1.id)).rejects.toThrow();
    await pay(c2.id);
    await pay(null);
  });
  it('vlasnik ne može sam da menja paket ni istek pretplate', async () => {
    await as(OWN_A, `update organizations set plan = 'pro', status = 'active', paid_until = '2099-01-01', sibling_discount_pct = 10, auto_charges = true where id = '${ORG_A}'`);
    const { rows } = await db.query<{ plan: string; status: string; paid_until: string | null; sibling_discount_pct: string; auto_charges: boolean }>(`select plan, status, paid_until, sibling_discount_pct, auto_charges from organizations where id = '${ORG_A}'`);
    expect(rows[0]).toMatchObject({ plan: 'start', status: 'trial', paid_until: null, auto_charges: true });
    expect(Number(rows[0].sibling_discount_pct)).toBe(10); // Svoja podešavanja menja.
  });
});

describe('ograničenje pokušaja', () => {
  it('niko osim servera ne čita ni ne piše', async () => {
    expect(await fails(OWN_A, `insert into auth_throttle (key) values ('x')`)).toBe(true);
    expect(await as(OWN_A, 'select * from auth_throttle')).toEqual([]);
  });
});

describe('samostalna registracija', () => {
  it('vlasnik ne može sam da menja poreklo škole ni administrativne oznake', async () => {
    await as(OWN_A, `update organizations set source = 'self', admin_seen_at = '2020-01-01', trial_reminder_key = 'x' where id = '${ORG_A}'`);
    const { rows } = await db.query<{ source: string; admin_seen_at: string | null; trial_reminder_key: string | null }>(`select source, admin_seen_at, trial_reminder_key from organizations where id = '${ORG_A}'`);
    expect(rows[0]).toEqual({ source: 'admin', admin_seen_at: null, trial_reminder_key: null });
  });
});

describe('stari podaci', () => {
  it('migracija vraća časove na predavača grupe i briše upise na tuđu školu', async () => {
    await db.exec(`
      insert into sessions (org_id, group_id, date, start_time, teacher_id) values ('${ORG_A}', '${G_A}', '2026-02-01', '10:00', '${OWN_A}');
      insert into sessions (org_id, group_id, date, start_time, teacher_id) values ('${ORG_A}', '${G_A2}', '2026-02-02', '10:00', '${SUP}');
    `);
    await db.exec(migrations[4]); // 004_dorada
    const { rows } = await db.query<{ date: string; teacher_id: string | null }>(`select to_char(date, 'YYYY-MM-DD') as date, teacher_id from sessions where date in ('2026-02-01', '2026-02-02') order by date`);
    expect(rows).toEqual([{ date: '2026-02-01', teacher_id: TEA_A }, { date: '2026-02-02', teacher_id: null }]);
  });
});

describe('paketi i porodice', () => {
  // Test „stari podaci” ponovo pokreće 004 i vraća staru funkciju provere škole. 006 je vraća.
  beforeAll(async () => {
    await db.exec(migrations[6]); // 006_paketi_porodice
  });
  it('predavač ne pravi katalog, a vlasnik pravi', async () => {
    expect(await fails(TEA_A, `insert into lesson_packages (org_id, name, lessons, price, currency) values ('${ORG_A}', '10 časova', 10, 250, 'EUR')`)).toBe(true);
    expect(await fails(OWN_A, `insert into lesson_packages (org_id, name, lessons, price, currency) values ('${ORG_A}', '10 časova', 10, 250, 'EUR')`)).toBe(false);
  });
  it('predavač upisuje paket samo svojoj grupi, a vidi samo zaduženja svojih grupa', async () => {
    expect(await fails(TEA_A, `insert into class_packages (org_id, group_id, student_id, classes_total, price, currency) values ('${ORG_A}', '${G_A}', '${ST_A}', 10, 250, 'EUR')`)).toBe(false);
    expect(await fails(TEA_A, `insert into class_packages (org_id, group_id, student_id, classes_total) values ('${ORG_A}', '${G_A2}', '${ST_A2}', 8)`)).toBe(true);
    expect(await fails(TEA_A, `insert into charges (org_id, student_id, group_id, period, amount, kind) values ('${ORG_A}', '${ST_A}', '${G_A}', '2026-08', 100, 'monthly')`)).toBe(true);
    expect(await fails(TEA_A, `insert into charges (org_id, student_id, group_id, period, amount, currency, kind) values ('${ORG_A}', '${ST_A}', '${G_A}', '2026-08', 250, 'EUR', 'package')`)).toBe(false);
    // Od 013 predavač vidi i članarinu svoje grupe, ali ne zaduženja bez grupe ni tuđih grupa.
    const seen = await as<{ group_id: string | null }>(TEA_A, 'select group_id from charges');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.group_id === G_A)).toBe(true);
    const all = await as<{ n: number }>(OWN_A, `select count(*)::int as n from charges where group_id is distinct from '${G_A}'`);
    expect(all[0].n).toBeGreaterThan(0);
  });
  it('izmena tuđeg paketa ne prolazi, a paket druge škole ne može da se poveže', async () => {
    const [{ id: other }] = await as<{ id: string }>(OWN_A, `insert into class_packages (org_id, group_id, student_id, classes_total) values ('${ORG_A}', '${G_A2}', '${ST_A2}', 4) returning id`);
    expect(await as(TEA_A, `update class_packages set price = 1 where id = '${other}' returning id`)).toEqual([]);
    const [{ id: foreign }] = await as<{ id: string }>(OWN_B, `insert into lesson_packages (org_id, name, lessons, price) values ('${ORG_B}', 'Tuđi', 4, 10) returning id`);
    expect(await fails(OWN_A, `insert into class_packages (org_id, group_id, student_id, classes_total, package_id) values ('${ORG_A}', '${G_A}', '${ST_A}', 4, '${foreign}')`)).toBe(true);
  });
  it('otvorena grupa daje predavaču spisak dece škole, pa se to gasi', async () => {
    expect(await as<{ id: string }>(TEA_A, `select id from students where id = '${ST_A2}'`)).toEqual([]);
    await db.exec(`update groups set drop_in = true where id = '${G_A}'`);
    expect((await as<{ id: string }>(TEA_A, `select id from students where id = '${ST_A2}'`)).length).toBe(1);
    await db.exec(`update groups set drop_in = false where id = '${G_A}'`);
    expect(await as<{ id: string }>(TEA_A, `select id from students where id = '${ST_A2}'`)).toEqual([]);
  });
  it('ugnježdeni učenik i grupa idu direktnom vezom, ne kroz class_package_students', async () => {
    const { rows } = await db.query<{ conname: string }>(`select c.conname from pg_constraint c join pg_class t on t.oid = c.conrelid where t.relname = 'class_packages' and c.contype = 'f'`);
    const names = rows.map((r) => r.conname);
    expect(names).toContain('class_packages_student_id_fkey');
    expect(names).toContain('class_packages_group_id_fkey');
    expect(CLASS_PACKAGE_STUDENT_EMBED.startsWith('students!class_packages_student_id_fkey(')).toBe(true);
    expect(CLASS_PACKAGE_GROUP_EMBED.startsWith('groups!class_packages_group_id_fkey(')).toBe(true);
  });
  it('više podsetnika bez paketa i dalje može da se upiše', async () => {
    const ins = `insert into reminders (org_id, student_id, channel, kind) values ('${ORG_A}', '${ST_A}', 'whatsapp', 'manual')`;
    expect(await fails(OWN_A, ins)).toBe(false);
    expect(await fails(OWN_A, ins)).toBe(false);
  });
});

describe('probni časovi', () => {
  const insert = (uid: string, teacher: string, name: string, extra = '') =>
    as<{ id: string; student_id: string | null }>(uid, `insert into trial_lessons (org_id, date, teacher_id, first_name${extra ? ', ' + extra.split('=')[0] : ''}) values ('${ORG_A}', '2026-11-03', '${teacher}', '${name}'${extra ? ', ' + extra.split('=')[1] : ''}) returning id, student_id`);
  let mine = '', owners = '';

  it('predavač upisuje probni čas samo na sebe', async () => {
    [{ id: mine }] = await insert(TEA_A, TEA_A, 'Kandidat predavača');
    await expect(insert(TEA_A, OWN_A, 'Na tuđe ime')).rejects.toThrow();
    [{ id: owners }] = await insert(OWN_A, OWN_A, 'Kandidat vlasnika');
  });
  it('predavač vidi svoje, vlasnik sve, druga škola ništa', async () => {
    expect((await as<{ id: string }>(TEA_A, 'select id from trial_lessons')).map((r) => r.id)).toEqual([mine]);
    expect((await as(OWN_A, 'select id from trial_lessons')).length).toBe(2);
    expect(await as(OWN_B, 'select id from trial_lessons')).toEqual([]);
    expect(await as(TEA_A, `update trial_lessons set outcome = 'enrolled' where id = '${owners}' returning id`)).toEqual([]);
  });
  it('predavač upisuje ishod, ali ne povezuje učenika', async () => {
    const [row] = await as<{ outcome: string; student_id: string | null }>(TEA_A, `update trial_lessons set outcome = 'enrolled', student_id = '${ST_A2}' where id = '${mine}' returning outcome, student_id`);
    expect(row).toEqual({ outcome: 'enrolled', student_id: null });
    const [ins] = await insert(TEA_A, TEA_A, 'Sa učenikom', `student_id='${ST_A}'`);
    expect(ins.student_id).toBeNull();
    const [linked] = await as<{ student_id: string | null }>(OWN_A, `update trial_lessons set student_id = '${ST_A2}' where id = '${mine}' returning student_id`);
    expect(linked.student_id).toBe(ST_A2);
    // Izmena predavača posle toga ne skida vezu koju je napravio vlasnik.
    const [kept] = await as<{ student_id: string | null }>(TEA_A, `update trial_lessons set note = 'dogovoren termin' where id = '${mine}' returning student_id`);
    expect(kept.student_id).toBe(ST_A2);
  });
  it('predavač briše svoj unos samo dok ishod nije upisan', async () => {
    expect(await as(TEA_A, `delete from trial_lessons where id = '${mine}' returning id`)).toEqual([]);
    const [{ id: fresh }] = await insert(TEA_A, TEA_A, 'Greška u unosu');
    expect((await as(TEA_A, `delete from trial_lessons where id = '${fresh}' returning id`)).length).toBe(1);
    expect((await as(OWN_A, `delete from trial_lessons where id = '${mine}' returning id`)).length).toBe(1);
  });
  it('odbija predavača, grupu i učenika druge škole', async () => {
    expect(await fails(OWN_A, `insert into trial_lessons (org_id, teacher_id, first_name) values ('${ORG_A}', '${OWN_B}', 'x')`)).toBe(true);
    expect(await fails(OWN_A, `insert into trial_lessons (org_id, group_id, first_name) values ('${ORG_A}', '${G_B}', 'x')`)).toBe(true);
    expect(await fails(OWN_A, `insert into trial_lessons (org_id, student_id, first_name) values ('${ORG_A}', '${ST_B}', 'x')`)).toBe(true);
    expect(await fails(OWN_B, `insert into trial_lessons (org_id, first_name) values ('${ORG_A}', 'x')`)).toBe(true);
    expect(await fails(OWN_A, `insert into trial_lessons (org_id, first_name, outcome) values ('${ORG_A}', 'x', 'mozda')`)).toBe(true);
  });
  it('vlasnik bira valutu škole i rad samo sa paketima', async () => {
    const { rows: fresh } = await db.query<{ currency: string; packages_only: boolean }>(`select currency, packages_only from organizations where id = '${ORG_B}'`);
    expect(fresh[0]).toEqual({ currency: 'RSD', packages_only: false });
    const [row] = await as<{ currency: string; packages_only: boolean }>(OWN_A, `update organizations set currency = 'EUR', packages_only = true where id = '${ORG_A}' returning currency, packages_only`);
    expect(row).toEqual({ currency: 'EUR', packages_only: true });
    expect(await as<{ currency: string }>(TEA_A, `update organizations set currency = 'RSD', packages_only = false where id = '${ORG_A}' returning currency`)).toEqual([]);
    const { rows } = await db.query<{ currency: string; packages_only: boolean }>(`select currency, packages_only from organizations where id = '${ORG_A}'`);
    expect(rows[0]).toEqual({ currency: 'EUR', packages_only: true });
    expect(await fails(OWN_A, `update organizations set currency = 'USD' where id = '${ORG_A}'`)).toBe(true);
    await as(OWN_A, `update organizations set currency = 'RSD', packages_only = false where id = '${ORG_A}'`);
  });
  it('vrsta časa na grupi i času je jedna od četiri, ili prazna', async () => {
    expect(await fails(OWN_A, `update groups set lesson_type = 'probni' where id = '${G_A}'`)).toBe(true);
    const [row] = await as<{ lesson_type: string }>(OWN_A, `update groups set lesson_type = 'duo' where id = '${G_A}' returning lesson_type`);
    expect(row.lesson_type).toBe('duo');
    const [cleared] = await as<{ lesson_type: string | null }>(OWN_A, `update groups set lesson_type = null where id = '${G_A}' returning lesson_type`);
    expect(cleared.lesson_type).toBeNull();
    const [{ id }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, lesson_type) values ('${ORG_A}', '${G_A}', '2026-12-01', '18:00', 'radionica') returning id`);
    expect(await fails(OWN_A, `update sessions set lesson_type = 'probni' where id = '${id}'`)).toBe(true);
    const [kept] = await as<{ lesson_type: string | null }>(OWN_A, `select lesson_type from sessions where id = '${id}'`);
    expect(kept.lesson_type).toBe('radionica');
  });
  it('brisanje učenika ostavlja probni čas i njegov ishod', async () => {
    const [{ id: st }] = await as<{ id: string }>(OWN_A, `insert into students (org_id, first_name) values ('${ORG_A}', 'Privremeni') returning id`);
    const [{ id }] = await as<{ id: string }>(OWN_A, `insert into trial_lessons (org_id, teacher_id, first_name, outcome, student_id) values ('${ORG_A}', '${TEA_A}', 'Privremeni', 'enrolled', '${st}') returning id`);
    await as(OWN_A, `delete from students where id = '${st}'`);
    const [row] = await as<{ outcome: string; student_id: string | null }>(OWN_A, `select outcome, student_id from trial_lessons where id = '${id}'`);
    expect(row).toEqual({ outcome: 'enrolled', student_id: null });
  });
});

describe('zoom trošak predavača', () => {
  it('predavač upisuje svoj iznos, valuta dolazi iz škole, a mesec se skraćuje na prvi', async () => {
    await db.exec(`update organizations set currency = 'EUR' where id = '${ORG_A}'`);
    try {
      const [row] = await as<{ amount: number; currency: string; month: string; kind: string }>(TEA_A, `insert into teacher_expenses (org_id, teacher_id, month, amount) values ('${ORG_A}', '${TEA_A}', '2026-10-18', 12.5) returning amount::float8 as amount, currency, to_char(month, 'YYYY-MM-DD') as month, kind`);
      expect(row).toEqual({ amount: 12.5, currency: 'EUR', month: '2026-10-01', kind: 'zoom' });
      expect(await fails(TEA_A, `insert into teacher_expenses (org_id, teacher_id, month, amount) values ('${ORG_A}', '${TEA_A}', '2026-10-01', 1)`)).toBe(true);
      const [updated] = await as<{ amount: number }>(TEA_A, `insert into teacher_expenses (org_id, teacher_id, month, kind, amount, currency) values ('${ORG_A}', '${TEA_A}', '2026-10-02', 'zoom', 20, 'EUR') on conflict (org_id, teacher_id, month, kind) do update set amount = excluded.amount returning amount::float8 as amount`);
      expect(updated.amount).toBe(20);
    } finally {
      await db.exec(`update organizations set currency = 'RSD' where id = '${ORG_A}'`);
    }
  });
  it('predavač vidi i menja samo svoj red, vlasnik sve, druga škola ništa', async () => {
    await as(OWN_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${OWN_A}', '2026-10-01', 4, 'RSD')`);
    expect((await as<{ teacher_id: string }>(TEA_A, `select teacher_id from teacher_expenses where month = '2026-10-01'`)).map((r) => r.teacher_id)).toEqual([TEA_A]);
    expect((await as(OWN_A, `select teacher_id from teacher_expenses where month = '2026-10-01'`)).length).toBe(2);
    expect(await as(OWN_B, `select id from teacher_expenses`)).toEqual([]);
    expect(await fails(TEA_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${OWN_A}', '2026-09-01', 1, 'RSD')`)).toBe(true);
    expect(await fails(TEA_A, `update teacher_expenses set teacher_id = '${OWN_A}' where teacher_id = '${TEA_A}'`)).toBe(true);
    expect(await as(TEA_A, `update teacher_expenses set amount = 1 where teacher_id = '${OWN_A}' returning id`)).toEqual([]);
    const [own] = await as<{ amount: number }>(OWN_A, `update teacher_expenses set amount = 7 where teacher_id = '${TEA_A}' and month = '2026-10-01' returning amount::float8 as amount`);
    expect(own.amount).toBe(7);
    expect(await as(TEA_A, `delete from teacher_expenses where teacher_id = '${TEA_A}' returning id`)).toEqual([]);
    expect((await as(OWN_A, `delete from teacher_expenses where month = '2026-10-01' returning id`)).length).toBe(2);
  });
  it('odbija tuđu školu, negativan iznos i nepoznatu valutu', async () => {
    expect(await fails(OWN_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${OWN_B}', '2026-09-01', 1, 'RSD')`)).toBe(true);
    expect(await fails(TEA_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_B}', '${TEA_A}', '2026-09-01', 1, 'RSD')`)).toBe(true);
    expect(await fails(OWN_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${TEA_A}', '2026-09-01', -1, 'RSD')`)).toBe(true);
    expect(await fails(OWN_A, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${TEA_A}', '2026-09-01', 1, 'USD')`)).toBe(true);
    expect(await fails(OWN_B, `insert into teacher_expenses (org_id, teacher_id, month, amount, currency) values ('${ORG_A}', '${TEA_A}', '2026-09-01', 1, 'RSD')`)).toBe(true);
  });
});

describe('upis časa', () => {
  it('beleži ko je prvi uneo prisustvo i belešku, i ignoriše tuđi id', async () => {
    const [{ id }] = await as<{ id: string }>(TEA_A, `insert into sessions (org_id, group_id, date, start_time, status, note, attendance_recorded_by) values ('${ORG_A}', '${G_A}', '2026-04-11', '09:00', 'held', 'Krenuli', '${OWN_A}') returning id`);
    await as(TEA_A, `insert into attendance (session_id, student_id, org_id, status) values ('${id}', '${ST_A}', '${ORG_A}', 'present'), ('${id}', '${ST_A2}', '${ORG_A}', 'absent')`);
    const [row] = await as<{ attendance_recorded_by: string; attendance_updated_at: string | null; note_updated_by: string }>(TEA_A, `select attendance_recorded_by, attendance_updated_at, note_updated_by from sessions where id = '${id}'`);
    expect(row).toMatchObject({ attendance_recorded_by: TEA_A, attendance_updated_at: null, note_updated_by: TEA_A });
    expect(await as(OWN_B, `select id from sessions where id = '${id}'`)).toEqual([]);
  });
  it('izmena oznake i beleške pamti poslednjeg, a prvi upis ostaje', async () => {
    const [{ id }] = await as<{ id: string }>(TEA_A, `select id from sessions where date = '2026-04-11' and group_id = '${G_A}'`);
    const [before] = await as<{ attendance_recorded_at: string }>(TEA_A, `select attendance_recorded_at from sessions where id = '${id}'`);
    await as(OWN_A, `update attendance set status = 'excused' where session_id = '${id}' and student_id = '${ST_A2}'`);
    const [marks] = await as<{ attendance_recorded_by: string; attendance_updated_by: string; attendance_recorded_at: string }>(OWN_A, `select attendance_recorded_by, attendance_updated_by, attendance_recorded_at from sessions where id = '${id}'`);
    expect(marks.attendance_recorded_by).toBe(TEA_A);
    expect(marks.attendance_updated_by).toBe(OWN_A);
    expect(new Date(marks.attendance_recorded_at).toISOString()).toBe(new Date(before.attendance_recorded_at).toISOString());
    await as(TEA_A, `update sessions set note = 'Domaći', note_updated_by = '${OWN_B}', attendance_recorded_by = '${OWN_B}' where id = '${id}'`);
    const [note] = await as<{ note_updated_by: string; attendance_recorded_by: string; attendance_updated_by: string }>(TEA_A, `select note_updated_by, attendance_recorded_by, attendance_updated_by from sessions where id = '${id}'`);
    expect(note).toEqual({ note_updated_by: TEA_A, attendance_recorded_by: TEA_A, attendance_updated_by: OWN_A });
  });
  it('planirani čas nema upis, a otkazivanje postojećeg jeste izmena', async () => {
    const [planned] = await as<{ attendance_recorded_at: string | null; note_updated_at: string | null }>(TEA_A, `insert into sessions (org_id, group_id, date, start_time, status, note) values ('${ORG_A}', '${G_A}', '2026-04-12', '09:00', 'planned', 'Nadoknada') returning attendance_recorded_at, note_updated_at`);
    expect(planned).toEqual({ attendance_recorded_at: null, note_updated_at: null });
    const [{ id }] = await as<{ id: string }>(TEA_A, `select id from sessions where date = '2026-04-11' and group_id = '${G_A}'`);
    await as(OWN_A, `update sessions set status = 'cancelled' where id = '${id}'`);
    await as(OWN_A, `delete from attendance where session_id = '${id}'`);
    const [row] = await as<{ attendance_recorded_by: string; attendance_updated_by: string; status: string }>(OWN_A, `select attendance_recorded_by, attendance_updated_by, status from sessions where id = '${id}'`);
    expect(row).toEqual({ attendance_recorded_by: TEA_A, attendance_updated_by: OWN_A, status: 'cancelled' });
  });
});

describe('individualna nadoknada i zapažanje', () => {
  it('grupni čas i nadoknada jednog učenika mogu u isti termin', async () => {
    const [{ id: groupLesson }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A}', '2026-06-02', '18:00', 'held') returning id`);
    const [{ id: solo }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status, makeup_student_id, makeup_for, note) values ('${ORG_A}', '${G_A}', '2026-06-02', '18:00', 'planned', '${ST_A}', '${groupLesson}', 'Nadoknada') returning id`);
    expect(solo).toBeTruthy();
    await expect(as(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A}', '2026-06-02', '18:00', 'planned')`)).rejects.toThrow();
    await expect(as(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status, makeup_student_id) values ('${ORG_A}', '${G_A}', '2026-06-02', '18:00', 'planned', '${ST_A}')`)).rejects.toThrow();
    const [{ id: other }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status, makeup_student_id) values ('${ORG_A}', '${G_A}', '2026-06-02', '18:00', 'planned', '${ST_A2}') returning id`);
    expect(other).toBeTruthy();
    expect(groupLesson).toBeTruthy();
  });
  it('nadoknada ne može za učenika druge škole', async () => {
    expect(await fails(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status, makeup_student_id) values ('${ORG_A}', '${G_A}', '2026-06-03', '18:00', 'planned', '${ST_B}')`)).toBe(true);
  });
  it('brisanje učenika briše njegovu individualnu nadoknadu', async () => {
    const [{ id: st }] = await as<{ id: string }>(OWN_A, `insert into students (org_id, first_name) values ('${ORG_A}', 'Privremeni 2') returning id`);
    const [{ id }] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status, makeup_student_id) values ('${ORG_A}', '${G_A}', '2026-06-04', '18:00', 'planned', '${st}') returning id`);
    await as(OWN_A, `delete from students where id = '${st}'`);
    expect(await as(OWN_A, `select id from sessions where id = '${id}'`)).toEqual([]);
  });
  it('zapažanje ne menja dnevnik časa', async () => {
    const [{ id }] = await as<{ id: string }>(TEA_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A}', '2026-06-05', '18:00', 'held') returning id`);
    await as(TEA_A, `insert into attendance (session_id, student_id, org_id, status, note) values ('${id}', '${ST_A}', '${ORG_A}', 'present', 'Dobro je čitao')`);
    const [before] = await as<{ attendance_updated_at: string | null; note: string }>(TEA_A, `select s.attendance_updated_at, a.note from sessions s join attendance a on a.session_id = s.id where s.id = '${id}'`);
    expect(before.note).toBe('Dobro je čitao');
    expect(before.attendance_updated_at).toBeNull();
    await as(OWN_A, `update attendance set note = 'Još bolje' where session_id = '${id}' and student_id = '${ST_A}'`);
    const [after] = await as<{ attendance_updated_at: string | null; note: string }>(OWN_A, `select s.attendance_updated_at, a.note from sessions s join attendance a on a.session_id = s.id where s.id = '${id}'`);
    expect(after).toEqual({ attendance_updated_at: null, note: 'Još bolje' });
  });
});

describe('ispravke predavača (013)', () => {
  it('predavač menja termin svoje grupe, ali ne tuđe i ne dodaje nove', async () => {
    const [own] = await as<{ id: string }>(OWN_A, `insert into schedule_slots (org_id, group_id, weekday, start_time, end_time) values ('${ORG_A}', '${G_A}', 1, '17:00', '18:00') returning id`);
    const [other] = await as<{ id: string }>(OWN_A, `insert into schedule_slots (org_id, group_id, weekday, start_time, end_time) values ('${ORG_A}', '${G_A2}', 2, '17:00', '18:00') returning id`);
    expect(await as(TEA_A, `update schedule_slots set start_time = '17:30' where id = '${own.id}' returning id`)).toHaveLength(1);
    expect(await as(TEA_A, `update schedule_slots set start_time = '17:30' where id = '${other.id}' returning id`)).toHaveLength(0);
    expect(await fails(TEA_A, `update schedule_slots set group_id = '${G_A2}' where id = '${own.id}'`)).toBe(true);
    expect(await fails(TEA_A, `insert into schedule_slots (org_id, group_id, weekday, start_time, end_time) values ('${ORG_A}', '${G_A}', 3, '17:00', '18:00')`)).toBe(true);
    expect(await as(TEA_A, `delete from schedule_slots where id = '${own.id}' returning id`)).toHaveLength(0);
  });
  it('predavač menja i briše obaveštenje svoje grupe, ali ne obaveštenje svima', async () => {
    const [mine] = await as<{ id: string }>(OWN_A, `insert into announcements (org_id, group_id, title) values ('${ORG_A}', '${G_A}', 'grupa') returning id`);
    const [all] = await as<{ id: string }>(OWN_A, `insert into announcements (org_id, title) values ('${ORG_A}', 'svima') returning id`);
    expect(await as(TEA_A, `update announcements set title = 'izmena' where id = '${mine.id}' returning id`)).toHaveLength(1);
    expect(await fails(TEA_A, `update announcements set group_id = null where id = '${mine.id}'`)).toBe(true);
    expect(await as(TEA_A, `update announcements set title = 'izmena' where id = '${all.id}' returning id`)).toHaveLength(0);
    expect(await as(TEA_A, `delete from announcements where id = '${all.id}' returning id`)).toHaveLength(0);
    expect(await as(TEA_A, `delete from announcements where id = '${mine.id}' returning id`)).toHaveLength(1);
  });
  it('predavač vidi članarinu svoje grupe, upisuje i ispravlja uplatu, ali ne briše', async () => {
    const [mine] = await as<{ id: string }>(OWN_A, `insert into charges (org_id, student_id, group_id, period, amount, kind) values ('${ORG_A}', '${ST_A}', '${G_A}', '2026-05', 100, 'monthly') returning id`);
    const [other] = await as<{ id: string }>(OWN_A, `insert into charges (org_id, student_id, group_id, period, amount, kind) values ('${ORG_A}', '${ST_A2}', '${G_A2}', '2026-05', 100, 'monthly') returning id`);
    const seen = await as<{ id: string }>(TEA_A, `select id from charges where period = '2026-05'`);
    expect(seen.map((r) => r.id)).toEqual([mine.id]);
    const [pay] = await as<{ id: string }>(TEA_A, `insert into payments (org_id, student_id, charge_id, amount) values ('${ORG_A}', '${ST_A}', '${mine.id}', 40) returning id`);
    expect(await as(TEA_A, `update payments set amount = 50 where id = '${pay.id}' returning id`)).toHaveLength(1);
    expect(await fails(TEA_A, `update payments set charge_id = null where id = '${pay.id}'`)).toBe(true);
    expect(await as(TEA_A, `delete from payments where id = '${pay.id}' returning id`)).toHaveLength(0);
    expect(await fails(TEA_A, `insert into payments (org_id, student_id, charge_id, amount) values ('${ORG_A}', '${ST_A2}', '${other.id}', 40)`)).toBe(true);
    expect(await fails(TEA_A, `insert into payments (org_id, student_id, charge_id, amount) values ('${ORG_A}', '${ST_A2}', '${mine.id}', 40)`)).toBe(true);
    expect(await fails(TEA_A, `insert into payments (org_id, student_id, charge_id, amount) values ('${ORG_A}', '${ST_A}', null, 40)`)).toBe(true);
  });
  it('predavač premešta i briše čas svoje grupe, ali ne tuđe', async () => {
    const [mine] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A}', '2026-05-04', '18:00', 'held') returning id`);
    const [other] = await as<{ id: string }>(OWN_A, `insert into sessions (org_id, group_id, date, start_time, status) values ('${ORG_A}', '${G_A2}', '2026-05-04', '18:00', 'held') returning id`);
    expect(await as(TEA_A, `update sessions set date = '2026-05-05' where id = '${mine.id}' returning id`)).toHaveLength(1);
    expect(await as(TEA_A, `update sessions set date = '2026-05-05' where id = '${other.id}' returning id`)).toHaveLength(0);
    expect(await as(TEA_A, `delete from sessions where id = '${other.id}' returning id`)).toHaveLength(0);
    expect(await as(TEA_A, `delete from sessions where id = '${mine.id}' returning id`)).toHaveLength(1);
  });
  it('predavač menja svoje ime, ali ne i ulogu', async () => {
    await as(TEA_A, `update profiles set full_name = 'Nova Predavačica', role = 'owner' where id = '${TEA_A}'`);
    const [p] = await as<{ full_name: string; role: string }>(OWN_A, `select full_name, role from profiles where id = '${TEA_A}'`);
    expect(p).toEqual({ full_name: 'Nova Predavačica', role: 'teacher' });
  });
});
