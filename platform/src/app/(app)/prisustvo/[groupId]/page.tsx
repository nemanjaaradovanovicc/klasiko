import { notFound } from 'next/navigation';
import { requireOrg } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { PageHeader } from '@/components/ui';
import { dateLong, fullName, parseDate } from '@/lib/format';
import { Taker } from './taker';
import { ConfirmButton } from '@/components/confirm';
import type { AttStatus } from '../actions';
import { scheduleMakeup, cancelMakeup, moveSession, deleteSession } from '../actions';
import { Card, Flash } from '@/components/ui';
import { addDays, dateSr, time } from '@/lib/format';
import { auditName, formatAuditLine, sessionAuditView } from '@/lib/session-audit';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const metadata = { title: 'Upis prisustva' };

export default async function TakeAttendance({ params, searchParams }: { params: Promise<{ groupId: string }>; searchParams: Promise<{ datum?: string; vreme?: string; ucenik?: string; ok?: string; err?: string }> }) {
  const ctx = await requireOrg();
  const { groupId } = await params;
  const sp = await searchParams;
  const date = parseDate(sp.datum);
  const startTime = sp.vreme && /^\d{2}:\d{2}$/.test(sp.vreme) ? sp.vreme : '00:00';
  const soloId = sp.ucenik ? (UUID.test(sp.ucenik) ? sp.ucenik : null) : '';
  if (soloId === null) notFound();
  const supabase = await createClient();
  const { data: g } = await supabase.from('groups').select('id, name, color, teacher_id, drop_in').eq('id', groupId).eq('org_id', ctx.org.id).single();
  if (!g) notFound();
  let sessionQuery = supabase.from('sessions').select('id, status, note, end_time, makeup_for, makeup_student_id, teacher_id, lesson_type, attendance_recorded_by, attendance_recorded_at, attendance_updated_by, attendance_updated_at, note_updated_by, note_updated_at, attendance(student_id, status, note)').eq('group_id', groupId).eq('org_id', ctx.org.id).eq('date', date).eq('start_time', startTime + ':00');
  sessionQuery = soloId ? sessionQuery.eq('makeup_student_id', soloId) : sessionQuery.is('makeup_student_id', null);
  const [{ data: members }, { data: session }, { data: notices }, { data: teachers }, { data: rosterRows }, { data: solo }] = await Promise.all([
    supabase.from('group_members').select('students(id, first_name, last_name, active)').eq('group_id', groupId),
    sessionQuery.maybeSingle(),
    supabase.from('absence_notices').select('student_id, note').eq('org_id', ctx.org.id).eq('date', date),
    ctx.isOwner ? supabase.from('profiles').select('id, full_name, active').eq('org_id', ctx.org.id).order('full_name') : Promise.resolve({ data: null }),
    g.drop_in && !soloId ? supabase.from('students').select('id, first_name, last_name').eq('org_id', ctx.org.id).eq('active', true).order('last_name') : Promise.resolve({ data: [] as { id: string; first_name: string; last_name: string }[] }),
    soloId ? supabase.from('students').select('id, first_name, last_name').eq('id', soloId).eq('org_id', ctx.org.id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (soloId && !solo) notFound();
  const { data: makeups } = session && !session.makeup_student_id ? await supabase.from('sessions').select('id, date, start_time, status').eq('makeup_for', session.id).is('makeup_student_id', null) : { data: [] };
  const { data: slot } = await supabase.from('schedule_slots').select('end_time').eq('group_id', groupId).eq('start_time', startTime + ':00').limit(1).maybeSingle();
  const back = `/prisustvo/${groupId}?datum=${date}&vreme=${startTime}`;
  type M = { students: { id: string; first_name: string; last_name: string; active: boolean } | null };
  const students = solo
    ? [{ id: solo.id, name: fullName(solo) }]
    : ((members ?? []) as unknown as M[])
      .map((m) => m.students)
      .filter((s): s is NonNullable<M['students']> => !!s && s.active)
      .map((s) => ({ id: s.id, name: fullName(s) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'sr'));
  const initial: Record<string, AttStatus> = {};
  const initialNotes: Record<string, string> = {};
  for (const a of (session?.attendance ?? []) as { student_id: string; status: AttStatus; note: string | null }[]) {
    initial[a.student_id] = a.status;
    if (a.note) initialNotes[a.student_id] = a.note;
  }
  const names = new Map((teachers ?? []).map((p) => [p.id, p.full_name || 'Bez imena']));
  if (ctx.profile.full_name) names.set(ctx.userId, ctx.profile.full_name);
  const audit = session ? sessionAuditView(session) : { entered: null, changed: null };
  const auditLine = !ctx.isOwner ? null : audit.changed
    ? formatAuditLine('izmenio', auditName(audit.changed.by, names), audit.changed.at)
    : audit.entered
      ? formatAuditLine('uneo', auditName(audit.entered.by, names), audit.entered.at)
      : null;
  const activeTeachers = (teachers ?? []).filter((p) => p.active).map(({ id, full_name }) => ({ id, full_name }));

  return (
    <>
      <PageHeader
        title={g.name}
        subtitle={`${dateLong(date)}${startTime !== '00:00' ? ` · ${startTime}` : ''}${solo ? ` · ${session?.makeup_for ? 'nadoknada' : 'dodatni čas'} za ${fullName(solo)}` : ''}`}
        back={{ href: `/prisustvo?datum=${date}`, label: 'Prisustvo' }}
      />
      {auditLine && <p className="-mt-4 mb-4 text-[13px] font-semibold text-mut">{auditLine}</p>}
      <Flash ok={sp.ok === 'nadoknada' ? 'Nadoknada je zakazana i vidi se u Prisustvu za taj dan.' : sp.ok === 'otkazana' ? 'Nadoknada je otkazana.' : sp.ok === 'premesten' ? 'Čas je premešten.' : undefined} err={sp.err} />
      {solo && !session ? (
        <Card title="Nadoknada"><p className="text-[14px] font-semibold text-mut">Ova nadoknada nije pronađena. Zakaži je na kartici učenika.</p></Card>
      ) : (
      <Taker
        groupId={g.id}
        date={date}
        startTime={startTime}
        students={students}
        initial={initial}
        initialNotes={initialNotes}
        initialStatus={session?.status === 'cancelled' ? 'cancelled' : 'held'}
        initialNote={session?.note ?? ''}
        saved={!!session && session.status !== 'planned'}
        dropIn={!!g.drop_in && !solo}
        roster={(rosterRows ?? []).map((s) => ({ id: s.id, name: fullName(s) }))}
        absences={Object.fromEntries((notices ?? []).map((n) => [n.student_id, n.note ?? '']))}
        teachers={ctx.isOwner && teachers ? activeTeachers : undefined}
        initialTeacher={session?.teacher_id ?? g.teacher_id ?? ''}
        initialLessonType={session?.lesson_type ?? (solo ? 'individualni' : '')}
        makeupStudentId={solo?.id ?? null}
      />
      )}
      {ctx.isOwner && session && (
        <Card title="Premesti čas" className="mt-6">
          <form action={moveSession} className="grid gap-3 sm:grid-cols-3 sm:items-end">
            <input type="hidden" name="id" value={session.id} />
            <label className="block"><span className="label">Datum</span><input className="input" type="date" name="date" defaultValue={date} required /></label>
            <label className="block"><span className="label">Od</span><input className="input" type="time" name="start_time" defaultValue={startTime} required /></label>
            <label className="block"><span className="label">Do</span><input className="input" type="time" name="end_time" defaultValue={session.end_time ? time(session.end_time) : ''} /></label>
            <p className="sm:col-span-3 text-[12px] font-semibold text-mut">Ako u tom terminu već postoji {solo ? 'čas ovog učenika' : 'čas ove grupe'}, pomeranje neće proći. Preklapanje sale ili predavača sa drugom grupom je samo upozorenje.</p>
            <div><button className="btn btn-soft">Premesti</button></div>
          </form>
        </Card>
      )}
      {ctx.isOwner && session && session.status !== 'planned' && (
        <Card title="Obriši čas" className="mt-6">
          <p className="text-[14px] font-semibold text-ink-2">Briše se čas i prisustvo. Broj časova u paketu se računa iznova, bez ovog časa. Zaduženja i uplate ostaju.</p>
          <form action={deleteSession} className="mt-3">
            <input type="hidden" name="id" value={session.id} />
            <ConfirmButton message="Obrisati ovaj čas? Prisustvo se briše, a broj časova u paketu se računa iznova. Zaduženja i uplate ostaju." className="btn btn-danger">Obriši čas</ConfirmButton>
          </form>
        </Card>
      )}
      {session?.status === 'cancelled' && !session.makeup_student_id && (
        <Card title="Nadoknada" className="mt-6">
          {(makeups ?? []).length > 0 ? (
            <ul className="flex flex-col gap-2">
              {(makeups ?? []).map((m) => (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-soft px-3 py-2.5">
                  <a href={`/prisustvo/${groupId}?datum=${m.date}&vreme=${time(m.start_time)}`} className="font-bold text-brand">{dateSr(m.date)} u {time(m.start_time)}{m.status === 'held' ? ' · održana' : ' · zakazana'}</a>
                  {m.status === 'planned' && (
                    <form action={cancelMakeup}><input type="hidden" name="id" value={m.id} /><input type="hidden" name="back" value={back} /><ConfirmButton message="Otkazati ovu nadoknadu?" className="text-[13px] font-bold text-coral-dark">Otkaži</ConfirmButton></form>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <form action={scheduleMakeup} className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
              <input type="hidden" name="session_id" value={session.id} />
              <input type="hidden" name="back" value={back} />
              <label className="block"><span className="label">Datum</span><input className="input" type="date" name="date" defaultValue={addDays(date, 7)} required /></label>
              <label className="block"><span className="label">Od</span><input className="input" type="time" name="start_time" defaultValue={startTime !== '00:00' ? startTime : '17:00'} required /></label>
              <label className="block"><span className="label">Do</span><input className="input" type="time" name="end_time" defaultValue={slot?.end_time ? time(slot.end_time) : ''} /></label>
              <button className="btn">Zakaži nadoknadu</button>
              <p className="sm:col-span-4 text-[12px] font-semibold text-mut">Nadoknada je unutar roka paketa. Ako je ne zakažeš, otkazani čas produžava važenje paketa za nedelju dana.</p>
            </form>
          )}
        </Card>
      )}
    </>
  );
}
