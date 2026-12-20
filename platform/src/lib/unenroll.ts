import type { SupabaseClient } from '@supabase/supabase-js';
import { groupsLeftEmpty, loadStudentGroups } from '@/lib/groups';
import { todayISO } from '@/lib/format';

type Tie = { teacher_id: string | null; active: boolean };

// Šta predavač sme: 'none' ako učenik nije u nekoj njegovoj aktivnoj grupi, 'own' ako ide (ili čeka mesto) i kod nekog drugog,
// pa izlazi samo iz njegovih grupa, 'full' ako ide samo kod njega, pa se ispisuje iz škole.
export function teacherUnenrollScope(groups: Tie[], waiting: Tie[], teacherId: string): 'none' | 'own' | 'full' {
  if (!groups.some((g) => g.active && g.teacher_id === teacherId)) return 'none';
  return [...groups, ...waiting].some((g) => g.active && g.teacher_id !== teacherId) ? 'own' : 'full';
}

export type UnenrollResult = { error: string } | { scope: 'own' | 'full'; freed: number; problems: string[] };

// Ispis učenika. Vlasnik (bez teacherId) uvek ispisuje iz škole. Za predavača db je servisni klijent, jer RLS
// predavaču ne dozvoljava izmenu učenika i članstva, pa se prava proveravaju ovde, pre ijedne izmene.
// freeGroups su štiklirani termini; arhivira se samo grupa koja zaista ostaje prazna.
export async function unenrollStudent(db: SupabaseClient, orgId: string, studentId: string, opts: { freeGroups: string[]; teacherId?: string }): Promise<UnenrollResult> {
  const all = await loadStudentGroups(db, orgId, studentId);
  let scope: 'own' | 'full' = 'full';
  let groups = all;
  if (opts.teacherId) {
    const { data: wait, error } = await db.from('group_waitlist').select('groups(teacher_id, active)').eq('student_id', studentId).eq('org_id', orgId);
    if (error) return { error: error.message };
    const waiting = ((wait ?? []) as unknown as { groups: Tie | null }[]).flatMap((w) => (w.groups ? [w.groups] : []));
    const s = teacherUnenrollScope(all, waiting, opts.teacherId);
    if (s === 'none') return { error: 'Ispisuješ samo učenike iz svojih grupa.' };
    scope = s;
    groups = all.filter((g) => g.teacher_id === opts.teacherId);
  }
  const mine = groups.map((g) => g.id);
  const toArchive = groupsLeftEmpty(groups, studentId).map((g) => g.id).filter((g) => opts.freeGroups.includes(g));
  const today = todayISO();
  const problems: string[] = [];

  if (scope === 'full') {
    const { error } = await db.from('students').update({ active: false, left_at: today }).eq('id', studentId).eq('org_id', orgId);
    if (error) return { error: error.message };
  }
  let members = db.from('group_members').delete().eq('student_id', studentId).eq('org_id', orgId);
  if (scope === 'own') members = members.in('group_id', mine);
  const { error: mErr } = await members;
  if (mErr && scope === 'own') return { error: mErr.message };
  if (mErr) problems.push('učenik nije uklonjen iz grupa');

  // Zakazane nadoknade i dodatni časovi ovog učenika više ne zauzimaju termin. Održani časovi ostaju.
  let planned = db.from('sessions').delete().eq('org_id', orgId).eq('makeup_student_id', studentId).eq('status', 'planned').gte('date', today);
  if (scope === 'own') planned = planned.in('group_id', mine);
  const { error: pErr } = await planned;
  if (pErr) problems.push('zakazane nadoknade nisu otkazane');

  let freed = 0;
  if (toArchive.length && !mErr) {
    const { error: gErr } = await db.from('groups').update({ active: false }).in('id', toArchive).eq('org_id', orgId);
    if (gErr) problems.push('termin nije oslobođen');
    else {
      freed = toArchive.length;
      const { error: sErr } = await db.from('sessions').delete().eq('org_id', orgId).in('group_id', toArchive).eq('status', 'planned').gte('date', today);
      if (sErr) problems.push('zakazane nadoknade grupe nisu otkazane');
    }
  }
  if (scope === 'full') {
    const { error: wErr } = await db.from('group_waitlist').delete().eq('student_id', studentId).eq('org_id', orgId);
    if (wErr) problems.push('učenik je i dalje na listi čekanja');
    // Ispisan učenik: link za roditelje prestaje da važi.
    const { error: lErr } = await db.from('parent_links').update({ revoked: true }).eq('student_id', studentId).eq('org_id', orgId);
    if (lErr) problems.push('link za roditelje nije ugašen');
  }
  return { scope, freed, problems };
}
