'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireOrg } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { dateSr, isISODate, isoWeekday, time } from '@/lib/format';
import { isGroupLessonType, lessonPath } from '@/lib/lessons';
import { slotConflicts, type SlotLike } from '@/lib/groups';
import { slotOccursOn } from '@/lib/schedule';
import { makeupDeadline, restorePackageExtensions, rollbackPackageExtensions, syncPackageExtension } from '@/lib/packages-db';
import { nextSessionAudit, type SessionAudit } from '@/lib/session-audit';

export type AttStatus = 'present' | 'absent' | 'excused';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function revalidateLessons() {
  revalidatePath('/prisustvo', 'layout');
  revalidatePath('/ucenici', 'layout');
  revalidatePath('/evidencija-casova');
  revalidatePath('/paketi');
  revalidatePath('/grupe', 'layout');
  revalidatePath('/');
}

function duplicateMessage(makeupStudent: boolean): string {
  return makeupStudent ? 'U tom terminu ovaj učenik već ima čas.' : 'U tom terminu već postoji čas ove grupe.';
}

function endOrHour(start: string, end: string | null): string {
  if (end && end > start.slice(0, 5)) return end.slice(0, 5);
  const [h, m] = start.slice(0, 5).split(':').map(Number);
  const total = Math.min(h * 60 + m + 60, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export async function saveAttendance(input: {
  groupId: string;
  date: string;
  startTime: string;
  status: 'held' | 'cancelled';
  note: string;
  marks: Record<string, AttStatus>;
  notes?: Record<string, string>;
  teacherId?: string | null;
  lessonType?: string | null;
  makeupStudentId?: string | null;
}): Promise<{ ok?: boolean; error?: string }> {
  const ctx = await requireOrg();
  if (!isISODate(input.date) || !/^\d{2}:\d{2}$/.test(input.startTime)) return { error: 'Neispravan datum ili vreme.' };
  if (input.status !== 'held' && input.status !== 'cancelled') return { error: 'Neispravan status časa.' };
  const supabase = await createClient();
  const solo = input.makeupStudentId || null;
  if (solo && !UUID.test(solo)) return { error: 'Neispravan učenik.' };
  const { data: group } = await supabase.from('groups').select('id, teacher_id, drop_in').eq('id', input.groupId).eq('org_id', ctx.org.id).maybeSingle();
  if (!group) return { error: 'Grupa nije pronađena.' };
  let sessionQuery = supabase.from('sessions').select('id, teacher_id, status, note, attendance_recorded_by, attendance_recorded_at, attendance_updated_by, attendance_updated_at, note_updated_by, note_updated_at, attendance(student_id, status)').eq('group_id', input.groupId).eq('org_id', ctx.org.id).eq('date', input.date).eq('start_time', input.startTime + ':00');
  sessionQuery = solo ? sessionQuery.eq('makeup_student_id', solo) : sessionQuery.is('makeup_student_id', null);
  const [{ data: members }, { data: existing }] = await Promise.all([
    solo ? Promise.resolve({ data: [] as { student_id: string }[] }) : supabase.from('group_members').select('student_id').eq('group_id', input.groupId),
    sessionQuery.maybeSingle(),
  ]);
  if (solo && !existing) return { error: 'Nadoknada nije pronađena.' };
  const markIds = Object.keys(input.marks);
  let allowed: Set<string>;
  if (solo) {
    const { data: kid } = await supabase.from('students').select('id').eq('id', solo).eq('org_id', ctx.org.id).maybeSingle();
    if (!kid) return { error: 'Učenik nije pronađen.' };
    allowed = new Set([solo]);
  } else if (group.drop_in && markIds.length) {
    const { data: kids } = await supabase.from('students').select('id').eq('org_id', ctx.org.id).eq('active', true).in('id', markIds);
    allowed = new Set((kids ?? []).map((k) => k.id));
  } else {
    allowed = new Set((members ?? []).map((m) => m.student_id));
  }

  // Čas se vodi na onoga ko ga je držao: predavač na sebe, a vlasnik bira predavača (podrazumevano predavač grupe).
  let teacherId: string | null;
  if (ctx.isOwner) {
    teacherId = input.teacherId !== undefined ? input.teacherId : existing?.teacher_id ?? group.teacher_id ?? null;
    if (teacherId) {
      const { data: t } = await supabase.from('profiles').select('id').eq('id', teacherId).eq('org_id', ctx.org.id).maybeSingle();
      if (!t) teacherId = group.teacher_id ?? null;
    }
  } else {
    teacherId = ctx.userId;
  }

  const lessonType = isGroupLessonType(input.lessonType) ? input.lessonType : null;
  const note = input.note.trim() ? input.note.trim() : null;
  const prevMarks = new Map(((existing?.attendance ?? []) as { student_id: string; status: string }[]).map((a) => [a.student_id, a.status]));
  const nextMarks = Object.entries(input.marks).filter(([sid]) => allowed.has(sid));
  const marksChanged = input.status === 'cancelled'
    ? prevMarks.size > 0
    : nextMarks.some(([sid, status]) => prevMarks.get(sid) !== status);
  const previous: (SessionAudit & { status: string | null; note: string | null }) | null = existing
    ? {
        status: existing.status,
        note: existing.note,
        attendance_recorded_by: existing.attendance_recorded_by,
        attendance_recorded_at: existing.attendance_recorded_at,
        attendance_updated_by: existing.attendance_updated_by,
        attendance_updated_at: existing.attendance_updated_at,
        note_updated_by: existing.note_updated_by,
        note_updated_at: existing.note_updated_at,
      }
    : null;
  // Okidač prepisuje ovo preko auth.uid() kad je prijava tu. Iste kolone šalje i server, istim pravilom.
  const audit = nextSessionAudit({ previous, status: input.status, note, marksChanged, actorId: ctx.userId, at: new Date().toISOString() });
  const payload = { org_id: ctx.org.id, group_id: input.groupId, date: input.date, start_time: input.startTime, status: input.status, note, teacher_id: teacherId, lesson_type: lessonType, ...audit };
  const saved = existing
    ? await supabase.from('sessions').update(payload).eq('id', existing.id).eq('org_id', ctx.org.id).select('id').single()
    : await supabase.from('sessions').insert(payload).select('id').single();
  const session = saved.data;
  const error = saved.error;
  if (error || !session) return { error: error?.code === '23505' ? duplicateMessage(false) : 'Čas nije sačuvan. Proveri da li imaš pristup ovoj grupi.' };

  if (input.status === 'cancelled') {
    const { error: dErr } = await supabase.from('attendance').delete().eq('session_id', session.id);
    if (dErr) return { error: 'Prisustvo nije obrisano: ' + dErr.message };
  } else {
    const rows = nextMarks.map(([student_id, status]) => {
      const row: { session_id: string; student_id: string; org_id: string; status: AttStatus; note?: string | null } = { session_id: session.id, student_id, org_id: ctx.org.id, status };
      if (input.notes) {
        const raw = (input.notes[student_id] ?? '').trim().slice(0, 300);
        row.note = raw || null;
      }
      return row;
    });
    if (rows.length) {
      const { error: aErr } = await supabase.from('attendance').upsert(rows, { onConflict: 'session_id,student_id' });
      if (aErr) return { error: 'Prisustvo nije sačuvano: ' + aErr.message };
    }
  }
  // Produženje roka važi samo za otkazan čas cele grupe. Individualna nadoknada ga ne dira.
  if (!solo) await syncPackageExtension(supabase, ctx.org.id, session.id);
  revalidateLessons();
  return { ok: true };
}

function safeBack(v: FormDataEntryValue | null): string {
  const b = String(v || '');
  return b.startsWith('/') && !b.startsWith('//') ? b : '/prisustvo';
}

// Zakazuje nadoknadu za otkazani čas (nova sesija sa statusom „planned”).
export async function scheduleMakeup(fd: FormData) {
  const ctx = await requireOrg();
  const from = String(fd.get('session_id'));
  const date = String(fd.get('date') || '');
  const start = String(fd.get('start_time') || '');
  const end = String(fd.get('end_time') || '') || null;
  const back = safeBack(fd.get('back'));
  const supabase = await createClient();
  const { data: orig } = await supabase.from('sessions').select('id, group_id, date, status, teacher_id, makeup_student_id, groups(teacher_id)').eq('id', from).eq('org_id', ctx.org.id).is('makeup_student_id', null).maybeSingle();
  if (!orig || orig.status !== 'cancelled' || !isISODate(date) || !/^\d{2}:\d{2}$/.test(start) || (end && end <= start)) {
    redirect(`${back}${back.includes('?') ? '&' : '?'}err=` + encodeURIComponent('Proveri datum i vreme nadoknade.'));
  }
  const deadline = await makeupDeadline(supabase, ctx.org.id, orig.group_id, orig.date);
  if (deadline && date > deadline) {
    redirect(`${back}${back.includes('?') ? '&' : '?'}err=` + encodeURIComponent(`Nadoknada mora da bude do ${dateSr(deadline)}, dok traje paket. Produži paket na stranici Paketi, pa zakaži nadoknadu.`));
  }
  const groupTeacher = (orig.groups as unknown as { teacher_id: string | null } | null)?.teacher_id ?? null;
  const teacherId = ctx.isOwner ? orig.teacher_id ?? groupTeacher : ctx.userId;
  const { error } = await supabase.from('sessions').insert({ org_id: ctx.org.id, group_id: orig.group_id, date, start_time: start, end_time: end, status: 'planned', makeup_for: orig.id, makeup_student_id: null, teacher_id: teacherId, note: 'Nadoknada' });
  if (!error) await syncPackageExtension(supabase, ctx.org.id, orig.id);
  revalidateLessons();
  redirect(`${back}${back.includes('?') ? '&' : '?'}` + (error ? 'err=' + encodeURIComponent(error?.code === '23505' || error.message.includes('duplicate') ? duplicateMessage(false) : error.message) : 'ok=nadoknada'));
}

export async function cancelMakeup(fd: FormData) {
  const ctx = await requireOrg();
  const supabase = await createClient();
  const id = String(fd.get('id'));
  const { data: row } = await supabase.from('sessions').select('makeup_for, makeup_student_id').eq('id', id).eq('org_id', ctx.org.id).eq('status', 'planned').maybeSingle();
  if (!row || (!row.makeup_for && !row.makeup_student_id)) redirect(safeBack(fd.get('back')));
  await supabase.from('sessions').delete().eq('id', id).eq('org_id', ctx.org.id).eq('status', 'planned');
  if (row.makeup_for) await syncPackageExtension(supabase, ctx.org.id, row.makeup_for);
  revalidateLessons();
  const dest = safeBack(fd.get('back'));
  redirect(`${dest}${dest.includes('?') ? '&' : '?'}ok=otkazana`);
}

// Predavač menja samo časove grupa koje predaje. RLS to već čuva; ovo daje jasnu poruku.
async function teachesGroup(supabase: Awaited<ReturnType<typeof createClient>>, ctx: { isOwner: boolean; userId: string; org: { id: string } }, groupId: string): Promise<boolean> {
  if (ctx.isOwner) return true;
  const { data } = await supabase.from('groups').select('id').eq('id', groupId).eq('org_id', ctx.org.id).eq('teacher_id', ctx.userId).maybeSingle();
  return !!data;
}

function withQuery(path: string, key: string, value: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${key}=` + encodeURIComponent(value);
}

// Individualna nadoknada ili dodatni čas za jednog učenika. Ne produžava rok paketa cele grupe.
export async function scheduleIndividualMakeup(fd: FormData) {
  const ctx = await requireOrg();
  const studentId = String(fd.get('student_id') || '');
  const missedId = String(fd.get('missed_session_id') || '');
  const date = String(fd.get('date') || '');
  const start = String(fd.get('start_time') || '');
  const end = String(fd.get('end_time') || '') || null;
  const back = `/ucenici/${studentId}`;
  if (!UUID.test(studentId)) redirect('/ucenici?err=' + encodeURIComponent('Učenik nije pronađen.'));
  const supabase = await createClient();
  const { data: student } = await supabase.from('students').select('id').eq('id', studentId).eq('org_id', ctx.org.id).maybeSingle();
  if (!student || !isISODate(date) || !/^\d{2}:\d{2}$/.test(start) || (end && end <= start)) {
    redirect(withQuery(back, 'err', 'Proveri datum i vreme nadoknade.'));
  }
  let groupId = String(fd.get('group_id') || '');
  let makeupFor: string | null = null;
  if (missedId) {
    if (!UUID.test(missedId)) redirect(withQuery(back, 'err', 'Propušteni čas nije pronađen.'));
    const { data: att } = await supabase.from('attendance').select('status, sessions!inner(id, group_id, date, status)').eq('student_id', studentId).eq('session_id', missedId).eq('org_id', ctx.org.id).maybeSingle();
    const sess = att?.sessions as unknown as { id: string; group_id: string; date: string; status: string } | null;
    if (!att || (att.status !== 'absent' && att.status !== 'excused') || !sess || sess.status !== 'held') {
      redirect(withQuery(back, 'err', 'Izaberi čas na kome učenik nije bio ili je bio opravdano.'));
    }
    groupId = sess.group_id;
    makeupFor = sess.id;
    const { data: already } = await supabase.from('sessions').select('id').eq('org_id', ctx.org.id).eq('makeup_student_id', studentId).eq('makeup_for', sess.id).neq('status', 'cancelled').maybeSingle();
    if (already) redirect(withQuery(back, 'err', 'Za ovaj izostanak već postoji nadoknada.'));
    const deadline = await makeupDeadline(supabase, ctx.org.id, groupId, sess.date);
    if (deadline && date > deadline) {
      redirect(withQuery(back, 'err', `Nadoknada mora da bude do ${dateSr(deadline)}, dok traje paket. Produži paket na stranici Paketi, pa zakaži nadoknadu.`));
    }
  } else {
    if (!UUID.test(groupId)) redirect(withQuery(back, 'err', 'Za dodatni čas izaberi grupu u kojoj je učenik.'));
    const { data: mem } = await supabase.from('group_members').select('student_id').eq('group_id', groupId).eq('student_id', studentId).eq('org_id', ctx.org.id).maybeSingle();
    if (!mem) redirect(withQuery(back, 'err', 'Za dodatni čas učenik mora da bude u izabranoj grupi.'));
  }
  const { data: group } = await supabase.from('groups').select('id, teacher_id').eq('id', groupId).eq('org_id', ctx.org.id).maybeSingle();
  if (!group) redirect(withQuery(back, 'err', 'Grupa nije pronađena.'));
  if (!ctx.isOwner && group.teacher_id !== ctx.userId) redirect(withQuery(back, 'err', 'Nadoknadu zakazuješ samo u grupi koju predaješ.'));
  const { error } = await supabase.from('sessions').insert({
    org_id: ctx.org.id,
    group_id: groupId,
    date,
    start_time: start,
    end_time: end,
    status: 'planned',
    makeup_for: makeupFor,
    makeup_student_id: studentId,
    teacher_id: group.teacher_id,
    lesson_type: 'individualni',
    note: makeupFor ? 'Nadoknada' : 'Dodatni čas',
  });
  revalidateLessons();
  if (error) redirect(withQuery(back, 'err', error.code === '23505' || error.message.includes('duplicate') ? duplicateMessage(true) : error.message));
  redirect(withQuery(back, 'ok', 'nadoknada'));
}

async function overlapWarnings(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string,
  self: { id: string; groupId: string; date: string; start: string; end: string; teacherId: string | null; roomId: string | null },
): Promise<string[]> {
  const wd = isoWeekday(self.date);
  const [{ data: slotRows }, { data: sessionRows }] = await Promise.all([
    supabase.from('schedule_slots').select('weekday, start_time, end_time, room_id, recurrence, anchor_date, group_id, groups!inner(name, teacher_id, room_id, active)').eq('org_id', orgId).eq('weekday', wd).eq('groups.active', true).neq('group_id', self.groupId),
    supabase.from('sessions').select('id, start_time, end_time, teacher_id, groups!inner(name, teacher_id, room_id)').eq('org_id', orgId).eq('date', self.date).neq('id', self.id).neq('group_id', self.groupId).neq('status', 'cancelled'),
  ]);
  type SlotRow = { weekday: number; start_time: string; end_time: string; room_id: string | null; recurrence: string | null; anchor_date: string | null; groups: { name: string; teacher_id: string | null; room_id: string | null } };
  type SessRow = { start_time: string; end_time: string | null; teacher_id: string | null; groups: { name: string; teacher_id: string | null; room_id: string | null } };
  const others: SlotLike[] = [];
  for (const r of (slotRows ?? []) as unknown as SlotRow[]) {
    if (!slotOccursOn(self.date, r)) continue;
    others.push({ weekday: r.weekday, start_time: r.start_time, end_time: r.end_time, room_id: r.room_id ?? r.groups.room_id, teacher_id: r.groups.teacher_id, group_name: r.groups.name, recurrence: r.recurrence, anchor_date: r.anchor_date });
  }
  for (const r of (sessionRows ?? []) as unknown as SessRow[]) {
    others.push({ weekday: wd, start_time: r.start_time, end_time: endOrHour(time(r.start_time), r.end_time ? time(r.end_time) : null), room_id: r.groups.room_id, teacher_id: r.teacher_id ?? r.groups.teacher_id, group_name: r.groups.name, recurrence: 'weekly', anchor_date: null });
  }
  return [...new Set(slotConflicts({ weekday: wd, start_time: self.start, end_time: self.end, room_id: self.roomId, teacher_id: self.teacherId, recurrence: 'weekly', anchor_date: null }, others))];
}

export async function moveSession(fd: FormData) {
  const ctx = await requireOrg();
  const id = String(fd.get('id') || '');
  const date = String(fd.get('date') || '');
  const start = String(fd.get('start_time') || '');
  const end = String(fd.get('end_time') || '') || null;
  const supabase = await createClient();
  const { data: session } = await supabase.from('sessions').select('id, group_id, date, start_time, end_time, status, teacher_id, makeup_for, makeup_student_id').eq('id', id).eq('org_id', ctx.org.id).maybeSingle();
  const back = session ? lessonPath(session.group_id, session.date, session.start_time, session.makeup_student_id) : '/prisustvo';
  if (!session || !isISODate(date) || !/^\d{2}:\d{2}$/.test(start) || (end && end <= start)) {
    redirect(withQuery(back, 'err', 'Proveri datum i vreme. Kraj mora biti posle početka.'));
  }
  if (!(await teachesGroup(supabase, ctx, session.group_id))) redirect(withQuery(back, 'err', 'Premeštaš samo časove grupa koje predaješ.'));
  if (session.makeup_for) {
    const { data: orig } = await supabase.from('sessions').select('id, date, group_id').eq('id', session.makeup_for).eq('org_id', ctx.org.id).maybeSingle();
    if (orig) {
      const deadline = await makeupDeadline(supabase, ctx.org.id, orig.group_id, orig.date);
      if (deadline && date > deadline) redirect(withQuery(back, 'err', `Nadoknada mora da bude do ${dateSr(deadline)}, dok traje paket.`));
    }
  }
  let clashQuery = supabase.from('sessions').select('id').eq('group_id', session.group_id).eq('date', date).eq('start_time', start + ':00').neq('id', session.id);
  clashQuery = session.makeup_student_id ? clashQuery.eq('makeup_student_id', session.makeup_student_id) : clashQuery.is('makeup_student_id', null);
  const { data: clash } = await clashQuery.maybeSingle();
  if (clash) redirect(withQuery(back, 'err', duplicateMessage(!!session.makeup_student_id)));
  const { data: group } = await supabase.from('groups').select('teacher_id, room_id').eq('id', session.group_id).eq('org_id', ctx.org.id).maybeSingle();
  const { error } = await supabase.from('sessions').update({ date, start_time: start, end_time: end }).eq('id', session.id).eq('org_id', ctx.org.id);
  if (error) redirect(withQuery(back, 'err', error.code === '23505' || error.message.includes('duplicate') ? duplicateMessage(!!session.makeup_student_id) : error.message));
  if (!session.makeup_student_id) await syncPackageExtension(supabase, ctx.org.id, session.id);
  const warnings = await overlapWarnings(supabase, ctx.org.id, {
    id: session.id,
    groupId: session.group_id,
    date,
    start,
    end: endOrHour(start, end),
    teacherId: session.teacher_id ?? group?.teacher_id ?? null,
    roomId: group?.room_id ?? null,
  });
  revalidateLessons();
  const next = lessonPath(session.group_id, date, start, session.makeup_student_id);
  redirect(warnings.length ? withQuery(next, 'err', 'Čas je premešten, ali se preklapa: ' + warnings.join('; ') + '.') : withQuery(next, 'ok', 'premesten'));
}

export async function deleteSession(fd: FormData) {
  const ctx = await requireOrg();
  const id = String(fd.get('id') || '');
  const supabase = await createClient();
  const { data: session } = await supabase.from('sessions').select('id, date, status, makeup_for, group_id, start_time, makeup_student_id').eq('id', id).eq('org_id', ctx.org.id).maybeSingle();
  const back = session ? lessonPath(session.group_id, session.date, session.start_time, session.makeup_student_id) : '/prisustvo';
  if (!session || (session.status !== 'held' && session.status !== 'cancelled')) {
    redirect(withQuery(back, 'err', 'Može da se obriše samo održan ili otkazan čas.'));
  }
  if (!(await teachesGroup(supabase, ctx, session.group_id))) redirect(withQuery(back, 'err', 'Brišeš samo časove grupa koje predaješ.'));
  const rolled = await rollbackPackageExtensions(supabase, ctx.org.id, session.id);
  const { error } = await supabase.from('sessions').delete().eq('id', session.id).eq('org_id', ctx.org.id);
  if (error) {
    await restorePackageExtensions(supabase, ctx.org.id, session.id, rolled);
    redirect(withQuery(back, 'err', error.message));
  }
  if (session.makeup_for) await syncPackageExtension(supabase, ctx.org.id, session.makeup_for);
  revalidateLessons();
  redirect(`/prisustvo?datum=${session.date}&ok=obrisan`);
}
