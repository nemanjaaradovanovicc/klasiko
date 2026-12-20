import type { SupabaseClient } from '@supabase/supabase-js';
import { biweeklyAligns } from '@/lib/schedule';

// Koliko slobodnih mesta ima grupa. null = bez ograničenja.
export async function freeSeats(db: SupabaseClient, groupId: string, orgId: string): Promise<number | null> {
  const [{ data: g }, { count }] = await Promise.all([
    db.from('groups').select('capacity').eq('id', groupId).eq('org_id', orgId).maybeSingle(),
    db.from('group_members').select('student_id', { count: 'exact', head: true }).eq('group_id', groupId),
  ]);
  if (!g?.capacity) return null;
  return Math.max(0, g.capacity - (count ?? 0));
}

export type SlotLike = { weekday: number; start_time: string; end_time: string; room_id: string | null; teacher_id: string | null; group_name: string; recurrence?: string | null; anchor_date?: string | null };

function sharesWeek(a: { recurrence?: string | null; anchor_date?: string | null }, b: { recurrence?: string | null; anchor_date?: string | null }): boolean {
  const aBi = a.recurrence === 'biweekly';
  const bBi = b.recurrence === 'biweekly';
  if (!aBi || !bBi) return true;
  if (!a.anchor_date || !b.anchor_date) return true;
  return biweeklyAligns(a.anchor_date, b.anchor_date);
}

// Preklapanje termina: ista sala ili isti predavač u isto vreme. Dva termina svake druge nedelje se ne sudaraju ako padaju u različite nedelje.
export function slotConflicts(slot: Omit<SlotLike, 'group_name'>, others: SlotLike[]): string[] {
  const out: string[] = [];
  const h = (t: string) => t.slice(0, 5);
  for (const o of others) {
    if (o.weekday !== slot.weekday || !sharesWeek(slot, o) || !(h(slot.start_time) < h(o.end_time) && h(o.start_time) < h(slot.end_time))) continue;
    if (slot.room_id && o.room_id === slot.room_id) out.push(`sala je zauzeta (${o.group_name}, ${h(o.start_time)}–${h(o.end_time)})`);
    else if (slot.teacher_id && o.teacher_id === slot.teacher_id) out.push(`predavač već drži čas (${o.group_name}, ${h(o.start_time)}–${h(o.end_time)})`);
  }
  return out;
}

export type GroupSlot = { weekday: number; start_time: string; end_time: string; recurrence: string | null };
export type StudentGroup = {
  id: string;
  name: string;
  active: boolean;
  drop_in: boolean;
  teacher_id: string | null;
  group_members: { student_id: string; students: { active: boolean } | null }[];
  group_waitlist: { student_id: string }[];
  schedule_slots: GroupSlot[];
};

// Grupe koje posle ispisa ovog učenika ostaju prazne, a i dalje drže termin u rasporedu.
// Otvorena grupa nema stalne članove, a kod liste čekanja na mesto dolazi sledeći učenik, pa se te grupe ne diraju.
export function groupsLeftEmpty<T extends StudentGroup>(groups: T[], studentId: string): T[] {
  return groups.filter((g) =>
    g.active && !g.drop_in && g.schedule_slots.length > 0
    && !g.group_members.some((m) => m.student_id !== studentId && m.students?.active)
    && !g.group_waitlist.some((w) => w.student_id !== studentId));
}

export async function loadStudentGroups(db: SupabaseClient, orgId: string, studentId: string): Promise<StudentGroup[]> {
  const { data: mine, error } = await db.from('group_members').select('group_id').eq('student_id', studentId).eq('org_id', orgId);
  if (error) throw new Error(error.message);
  const ids = (mine ?? []).map((m) => m.group_id as string);
  if (!ids.length) return [];
  const { data, error: gErr } = await db
    .from('groups')
    .select('id, name, active, drop_in, teacher_id, group_members(student_id, students(active)), group_waitlist(student_id), schedule_slots(weekday, start_time, end_time, recurrence)')
    .eq('org_id', orgId)
    .in('id', ids)
    .order('name');
  if (gErr) throw new Error(gErr.message);
  return (data ?? []) as unknown as StudentGroup[];
}
