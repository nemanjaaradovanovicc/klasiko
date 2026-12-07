import Link from 'next/link';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Badge, Card } from '@/components/ui';
import { ConfirmButton } from '@/components/confirm';
import { addDays, dateSr, time } from '@/lib/format';
import { lessonPath } from '@/lib/lessons';
import { fetchAll } from '@/lib/supabase/fetch-all';
import { cancelMakeup, scheduleIndividualMakeup } from '../../prisustvo/actions';

// Časovi učenika za karticu. Isto za vlasnika i predavača: predavaču RLS vraća samo časove njegovih grupa.
export type LessonAtt = { status: string; note: string | null; session_id: string; sessions: { date: string; start_time: string; note: string | null; group_id: string; makeup_student_id: string | null; makeup_for: string | null; groups: { name: string } | null } | null };
type Miss = { status: string; session_id: string; sessions: { date: string; start_time: string; group_id: string; groups: { name: string } | null } };
type Mk = { id: string; date: string; start_time: string; status: string; group_id: string; makeup_for: string | null; groups: { name: string } | null };

export async function loadStudentLessons(supabase: SupabaseClient, orgId: string, studentId: string) {
  const [attList0, { data: missedRows }, { data: makeupRows }] = await Promise.all([
    fetchAll<LessonAtt>((a, b) => supabase.from('attendance').select('status, note, session_id, sessions(date, start_time, note, group_id, makeup_student_id, makeup_for, groups(name))').eq('student_id', studentId).eq('org_id', orgId).order('session_id').range(a, b)),
    supabase.from('attendance').select('status, session_id, sessions!inner(date, start_time, group_id, status, groups(name))').eq('student_id', studentId).eq('org_id', orgId).in('status', ['absent', 'excused']).eq('sessions.status', 'held').order('date', { ascending: false, referencedTable: 'sessions' }).limit(40),
    supabase.from('sessions').select('id, date, start_time, status, group_id, makeup_for, groups(name)').eq('org_id', orgId).eq('makeup_student_id', studentId).in('status', ['planned', 'held']).order('date', { ascending: false }).limit(30),
  ]);
  const attList = attList0.filter((a) => a.sessions).sort((a, b) => b.sessions!.date.localeCompare(a.sessions!.date) || b.sessions!.start_time.localeCompare(a.sessions!.start_time));
  const makeups = (makeupRows ?? []) as unknown as Mk[];
  const coveredMiss = new Set(makeups.map((m) => m.makeup_for).filter((x): x is string => !!x));
  const missed = ((missedRows ?? []) as unknown as Miss[]).filter((m) => m.sessions && !coveredMiss.has(m.session_id));
  return { attList, makeups, missed };
}

export function MakeupCard({ studentId, makeups, missed, groups, today }: {
  studentId: string;
  makeups: Mk[];
  missed: Miss[];
  groups: { id: string; name: string }[];
  today: string;
}) {
  return (
    <Card title="Nadoknade">
      {makeups.length > 0 && (
        <ul className="mb-4 flex flex-col gap-2">
          {makeups.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-soft px-3 py-2">
              <Link href={lessonPath(m.group_id, m.date, m.start_time, studentId)} className="min-w-0 font-bold text-ink hover:text-brand">
                {dateSr(m.date)} · {time(m.start_time)} · {m.groups?.name}
                <span className="block text-[12px] font-semibold text-mut">{m.makeup_for ? 'Nadoknada propuštenog časa' : 'Dodatni čas'} · {m.status === 'planned' ? 'zakazana' : 'održana'}</span>
              </Link>
              {m.status === 'planned' && (
                <form action={cancelMakeup}>
                  <input type="hidden" name="id" value={m.id} />
                  <input type="hidden" name="back" value={`/ucenici/${studentId}`} />
                  <ConfirmButton message="Otkazati ovu nadoknadu?" className="text-[13px] font-bold text-coral-dark">Otkaži</ConfirmButton>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
      <form action={scheduleIndividualMakeup} className="grid gap-3">
        <input type="hidden" name="student_id" value={studentId} />
        <label className="block">
          <span className="label">Propušteni čas</span>
          <select name="missed_session_id" className="input" defaultValue="">
            <option value="">Bez propuštenog časa (dodatni čas)</option>
            {missed.map((m) => <option key={m.session_id} value={m.session_id}>{dateSr(m.sessions.date)} · {time(m.sessions.start_time)} · {m.sessions.groups?.name} · {m.status === 'excused' ? 'opravdano' : 'nije bio'}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="label">Grupa, za dodatni čas</span>
          <select name="group_id" className="input" defaultValue={groups[0]?.id ?? ''}>
            <option value="">Izaberi grupu</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label>
        <label className="block"><span className="label">Datum</span><input className="input" type="date" name="date" defaultValue={addDays(today, 7)} required /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block"><span className="label">Od</span><input className="input" type="time" name="start_time" defaultValue="17:00" required /></label>
          <label className="block"><span className="label">Do</span><input className="input" type="time" name="end_time" /></label>
        </div>
        <p className="text-[12px] font-semibold text-mut">Na listi prisustva je samo ovaj učenik. Kad označiš da je bio, čas se računa u paket kao običan čas. Rok za nadoknadu propuštenog časa je isti kao kod nadoknade otkazanog časa grupe. Može u isti termin kao čas grupe.</p>
        <div><button className="btn">Zakaži nadoknadu</button></div>
      </form>
    </Card>
  );
}

export function RecentLessonsCard({ attList }: { attList: LessonAtt[] }) {
  return (
    <Card title="Poslednji časovi">
      {attList.length === 0 ? (
        <p className="text-[14px] font-semibold text-mut">Još nema zabeleženog prisustva.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {attList.slice(0, 12).map((a) => (
            <li key={a.session_id} className="text-[14px]">
              <div className="flex items-center justify-between gap-2">
                <Link href={lessonPath(a.sessions!.group_id, a.sessions!.date, a.sessions!.start_time, a.sessions!.makeup_student_id)} className="min-w-0 font-semibold text-ink-2 hover:text-brand">{dateSr(a.sessions!.date)} · {time(a.sessions!.start_time)} · {a.sessions!.groups?.name}{a.sessions!.makeup_student_id ? (a.sessions!.makeup_for ? ' · nadoknada' : ' · dodatni čas') : ''}</Link>
                <Badge tone={a.status === 'present' ? 'ok' : a.status === 'excused' ? 'gray' : 'coral'}>{a.status === 'present' ? 'Bio' : a.status === 'excused' ? 'Opravdano' : 'Nije bio'}</Badge>
              </div>
              {a.sessions!.note && <p className="mt-0.5 text-[13px] font-medium text-ink-2">Beleška časa: {a.sessions!.note}</p>}
              {a.note && <p className="mt-0.5 text-[13px] font-medium text-ink-2">Zapažanje: {a.note}</p>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
