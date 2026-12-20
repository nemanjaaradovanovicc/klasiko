import { describe, expect, it } from 'vitest';
import { matchRows, matchesSearch, statementKeys, suggestAllocation, type MatchCharge, type StatementRow } from '@/lib/match';
import { mapStatementColumns, toAmount, toDate } from '@/lib/statement';
import { attendanceStats, dateTimeSr, formatMoney, formatTotals, isISODate, parsePeriod, periodLabel, currentPeriod, absenceStreaks } from '@/lib/format';
import { fixImportedPhone, intlPhone, phoneKey, waUrl } from '@/lib/phone';
import { installmentPlan } from '@/lib/charges';
import { allocateUsage, packageOverview, expiryAfterCancellations, packageBalance, packageReminderText, shouldRemindPackage, suggestedExpiry } from '@/lib/packages';
import { teacherUnenrollScope } from '@/lib/unenroll';
import { slotOccursOn } from '@/lib/schedule';
import { familySuggestions } from '@/lib/families';
import { groupsLeftEmpty, slotConflicts, type StudentGroup } from '@/lib/groups';
import { familyReference, ipsPayload, studentReference } from '@/lib/ips';
import { trialReminderDue } from '@/lib/billing';
import { isTrialOutcome, trialStats, trialsByTeacher } from '@/lib/trials';
import { NO_TEACHER, isWithTeacher, studentsPerTeacher, teacherIdsOf } from '@/lib/students';
import { activeMemberCount, aggregateTeacherMonth, inferLessonType, isGroupLessonType, lessonPath, lessonTypeForSession, sumTeacherLessons } from '@/lib/lessons';
import { attendanceSummary, nextSessionAudit, sessionAuditView } from '@/lib/session-audit';

const charges: MatchCharge[] = [
  { id: 'ana-10', period: '2026-10', remaining: 4000, first_name: 'Ana', last_name: 'Petrović', parent_name: 'Marija Petrović', ref_no: 1042 },
  { id: 'ana-11', period: '2026-11', remaining: 4000, first_name: 'Ana', last_name: 'Petrović', parent_name: 'Marija Petrović', ref_no: 1042 },
  { id: 'luka-11', period: '2026-11', remaining: 3150, first_name: 'Luka', last_name: 'Ilić', parent_name: 'Dragan Ilić', ref_no: 1043 },
  { id: 'mina-11', period: '2026-11', remaining: 4500, first_name: 'Mina', last_name: 'Đorđević', parent_name: 'Jelena Đorđević', ref_no: 1044, family: 'f1' },
  { id: 'vuk-11', period: '2026-11', remaining: 4500, first_name: 'Vuk', last_name: 'Đorđević', parent_name: 'Jelena Đorđević', ref_no: 1045, family: 'f1' },
];
const r = (payer: string, purpose: string, reference: string, amount: number): StatementRow => ({ date: '2026-11-05', amount, payer, purpose, reference });

describe('uparivanje izvoda', () => {
  it('prepoznaje poziv na broj, broj učenika i imena', () => {
    const res = matchRows([
      r('PETROVIC MARIJA', 'Clanarina', '00 1042-202611', 4000),
      r('ILIC DRAGAN BEOGRAD', 'uplata 1043', '', 3150),
      r('Jelena Djordjevic', 'Mina Djordjevic novembar', '', 4500),
      r('Jelena Đorđević', 'članarina Vuk', '', 4500),
      r('Petar Marković', 'pozajmica', '', 12000),
      r('Neko', 'isplata', '', -500),
    ], charges);
    expect(res.map((x) => x.chargeId)).toEqual(['ana-11', 'luka-11', 'mina-11', 'vuk-11', null]);
  });
  it('dvoje dece bez imena traži proveru', () => {
    const amb = matchRows([r('Jelena Djordjevic', 'novembar', '', 4500)], charges)[0];
    expect(amb.score).toBeLessThan(55);
    expect(amb.reason).toContain('više');
  });
  it('poziv na broj bez crte se prepoznaje', () => {
    expect(matchRows([r('X', '', '1042202611', 4000)], charges)[0]).toMatchObject({ chargeId: 'ana-11', reason: 'poziv na broj' });
    expect(matchRows([r('X', '', '00 1042202611', 4000)], charges)[0].chargeId).toBe('ana-11');
  });
  it('tuđi duži broj nije isti učenik (11042-202611)', () => {
    expect(matchRows([r('X', '', '11042-202611', 4000)], charges)[0].chargeId).toBeNull();
  });
  it('godina u svrsi nije broj učenika', () => {
    const c = [{ ...charges[0], id: 'x', ref_no: 2026, first_name: 'Mika', last_name: 'Lazić', parent_name: null }];
    expect(matchRows([r('Neko Drugi', 'racun 2026', '', 4000)], c)[0].chargeId).toBeNull();
    expect(matchRows([r('Neko Drugi', '', '2026-202610', 4000)], c)[0].chargeId).toBe('x');
  });
  it('veća uplata se raspoređuje na starija dugovanja istog učenika', () => {
    const res = matchRows([r('X', '', '1042-202611', 8000)], charges)[0];
    expect(res.allocations).toEqual([{ chargeId: 'ana-11', amount: 4000 }, { chargeId: 'ana-10', amount: 4000 }]);
    expect(res.leftover).toBe(0);
  });
  it('uplata za dvoje dece iz iste porodice se deli, a višak ostaje kao avans', () => {
    const res = matchRows([r('X', '', '1044-000000', 10000)], charges)[0];
    expect(res.allocations).toEqual([{ chargeId: 'mina-11', amount: 4500 }, { chargeId: 'vuk-11', amount: 4500 }]);
    expect(res.leftover).toBe(1000);
  });
  it('dva reda istog imena idu na dva različita meseca', () => {
    const res = matchRows([r('Marija Petrović', 'Ana Petrović', '', 4000), r('Marija Petrović', 'Ana Petrović', '', 4000)], charges);
    expect(res.map((x) => x.chargeId).sort()).toEqual(['ana-10', 'ana-11']);
  });
  it('isti red izvoda ima isti ključ, a dva ista reda u jednom izvodu dobijaju različit', () => {
    const a = r('Ana', 'x', '1', 100);
    expect(statementKeys([a])[0]).toBe(statementKeys([{ ...a }])[0]);
    const [k1, k2] = statementKeys([a, { ...a }]);
    expect(k1).not.toBe(k2);
  });
  it('raspodela ne ide na tuđe dete bez porodice', () => {
    const { allocations, leftover } = suggestAllocation(5000, charges[2], charges);
    expect(allocations).toEqual([{ chargeId: 'luka-11', amount: 3150 }]);
    expect(leftover).toBe(1850);
  });
});

describe('čitanje izvoda', () => {
  it.each([
    ['4.000', 4000], ['4.000,00', 4000], ['4,000.00', 4000], ['4000', 4000], ['4000,5', 4000.5], ['4000.5', 4000.5],
    ['1.234.567,89', 1234567.89], ['12.50', 12.5], ['4,000', 4000], ['-500,00', -500], ['RSD 2.990,00', 2990], ['', 0],
  ])('iznos %s', (input, expected) => expect(toAmount(input)).toBe(expected));
  it('broj iz Excel-a ostaje isti', () => expect(toAmount(1234.5)).toBe(1234.5));
  it('datumi', () => {
    expect(toDate('5.11.2026.')).toBe('2026-11-05');
    expect(toDate('2026-11-05 10:00')).toBe('2026-11-05');
    expect(toDate('')).toBeNull();
  });
  it('kolona Uplatilac nije iznos', () => {
    const m = mapStatementColumns(['Datum', 'Uplatilac', 'Svrha', 'Poziv na broj', 'Iznos uplate']);
    expect(m).toMatchObject({ date: 0, payer: 1, purpose: 2, reference: 3, amount: 4 });
  });
});

describe('format', () => {
  it('neispravan mesec postaje tekući, a periodLabel ne pada', () => {
    expect(parsePeriod('2026-13')).toBe(currentPeriod());
    expect(parsePeriod('2026-00')).toBe(currentPeriod());
    expect(parsePeriod('2026-11')).toBe('2026-11');
    expect(periodLabel('2026-13')).toBe('2026-13');
    expect(periodLabel('2026-11')).toBe('Novembar 2026.');
  });
  it('datum mora da postoji', () => {
    expect(isISODate('2026-02-31')).toBe(false);
    expect(isISODate('2026-02-28')).toBe(true);
    expect(isISODate(null)).toBe(false);
  });
  it('opravdani izostanci se ne računaju u procenat', () => {
    expect(attendanceStats([{ status: 'present' }, { status: 'absent' }, { status: 'excused' }])).toEqual({ present: 1, absent: 1, excused: 1, counted: 2, pct: 50 });
    expect(attendanceStats([{ status: 'excused' }]).pct).toBeNull();
  });
  it('niz izostanaka', () => {
    const rows = [{ student_id: 'a', status: 'absent', date: '2026-11-03' }, { student_id: 'a', status: 'excused', date: '2026-11-02' }, { student_id: 'a', status: 'absent', date: '2026-11-01' }, { student_id: 'a', status: 'present', date: '2026-10-30' }];
    expect(absenceStreaks(rows)[0].streak).toBe(2);
  });
  it('prazan zbir koristi valutu škole, a stavke ostaju u svojoj valuti', () => {
    expect(formatTotals([], 'EUR')).toBe('0 EUR');
    expect(formatTotals([], 'eur')).toBe('0 EUR');
    expect(formatMoney(0, 'EUR')).toBe('0 EUR');
    expect(formatTotals([])).toBe('0 RSD');
    expect(formatTotals([{ amount: 12.5, currency: 'EUR' }, { amount: 1000, currency: 'RSD' }], 'EUR')).toBe('12,50 EUR · 1.000 RSD');
  });
});

describe('telefon', () => {
  it.each([
    ['0641234567', '381641234567'], ['+381 64 123 4567', '381641234567'], ['00381641234567', '381641234567'], ['381641234567', '381641234567'], ['641234567', '381641234567'], ['064/123-45-67', '381641234567'], ['', ''],
  ])('%s', (input, expected) => expect(intlPhone(input)).toBe(expected));
  it('Excel broj dobija nulu', () => {
    expect(fixImportedPhone(641234567)).toBe('0641234567');
    expect(fixImportedPhone('0641234567')).toBe('0641234567');
    expect(fixImportedPhone('+381641234567')).toBe('+381641234567');
    expect(fixImportedPhone(null)).toBeNull();
  });
  it('isti broj u različitim zapisima', () => expect(phoneKey('064 123 4567')).toBe(phoneKey('+381641234567')));
  it('WhatsApp link', () => expect(waUrl('0641234567', 'a b')).toBe('https://wa.me/381641234567?text=a%20b'));
});

describe('rate i paketi', () => {
  it('rate daju tačan zbir i prelaze u novu godinu', () => {
    const plan = installmentPlan(10000, 3, '2026-11');
    expect(plan.map((p) => p.period)).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(plan.reduce((a, p) => a + p.amount, 0)).toBe(10000);
  });
  const pkg = { student_id: 's', group_id: 'g', classes_total: 8, purchased_at: '2026-10-01', expires_at: null };
  it('paket: ostaje kupljeno minus odslušano od kupovine', () => {
    const presence = [{ student_id: 's', group_id: 'g', date: '2026-09-30' }, { student_id: 's', group_id: 'g', date: '2026-10-02' }, { student_id: 's', group_id: 'g', date: '2026-10-09' }];
    expect(packageBalance([pkg], presence, '2026-11-05')).toEqual({ total: 8, used: 2, remaining: 6, expired: false });
  });
  it('istekao paket se ne računa', () => {
    expect(packageBalance([{ ...pkg, expires_at: '2026-10-31' }], [], '2026-11-05')).toEqual({ total: 0, used: 0, remaining: 0, expired: true });
  });
});

describe('porodice i termini', () => {
  const s = (id: string, phone: string | null, family: string | null = null) => ({ id, first_name: id, last_name: '', parent_phone: phone, parent_email: null, family_id: family });
  it('isti telefon je predlog, a već povezana porodica nije', () => {
    expect(familySuggestions([s('a', '0641234567'), s('b', '+381641234567'), s('c', '0651111111')]).map((l) => l.map((x) => x.id))).toEqual([['a', 'b']]);
    expect(familySuggestions([s('a', '0641234567', 'f'), s('b', '0641234567', 'f')])).toEqual([]);
  });
  const other = { weekday: 1, start_time: '17:00:00', end_time: '18:00:00', room_id: 'r1', teacher_id: 't1', group_name: 'A' };
  it('preklapanje sale i predavača', () => {
    expect(slotConflicts({ weekday: 1, start_time: '17:30', end_time: '18:30', room_id: 'r1', teacher_id: null }, [other])[0]).toContain('sala');
    expect(slotConflicts({ weekday: 1, start_time: '17:30', end_time: '18:30', room_id: 'r2', teacher_id: 't1' }, [other])[0]).toContain('predavač');
    expect(slotConflicts({ weekday: 1, start_time: '18:00', end_time: '19:00', room_id: 'r1', teacher_id: 't1' }, [other])).toEqual([]);
    expect(slotConflicts({ weekday: 2, start_time: '17:00', end_time: '18:00', room_id: 'r1', teacher_id: 't1' }, [other])).toEqual([]);
  });
  const bi = { weekday: 7, start_time: '18:00', end_time: '19:00', room_id: 'r1', teacher_id: 't1', group_name: 'Radionica', recurrence: 'biweekly' as const };
  it('dva termina svake druge nedelje se ne preklapaju ako padaju u suprotne nedelje', () => {
    expect(slotConflicts({ ...bi, anchor_date: '2026-11-08' }, [{ ...bi, anchor_date: '2026-11-15', group_name: 'Stariji' }])).toEqual([]);
    expect(slotConflicts({ ...bi, anchor_date: '2026-11-08' }, [{ ...bi, anchor_date: '2026-11-22', group_name: 'Stariji' }])[0]).toContain('sala');
  });
});

describe('termini koji se oslobađaju ispisom', () => {
  const slot = { weekday: 2, start_time: '17:00:00', end_time: '17:45:00', recurrence: 'weekly' };
  const member = (student_id: string, active = true) => ({ student_id, students: { active } });
  const g = (over: Partial<StudentGroup> = {}): StudentGroup => ({ id: 'g', name: 'Klavir Ana', active: true, drop_in: false, teacher_id: 't1', group_members: [member('ana')], group_waitlist: [], schedule_slots: [slot], ...over });
  const ids = (x: StudentGroup) => groupsLeftEmpty([x], 'ana').length;
  it('grupa u kojoj je samo taj učenik oslobađa termin', () => {
    expect(ids(g())).toBe(1);
    expect(ids(g({ group_members: [member('ana'), member('luka', false)] }))).toBe(1);
  });
  it('grupa sa drugim učenikom, listom čekanja ili bez termina se ne dira', () => {
    expect(ids(g({ group_members: [member('ana'), member('luka')] }))).toBe(0);
    expect(ids(g({ group_waitlist: [{ student_id: 'mina' }] }))).toBe(0);
    expect(ids(g({ schedule_slots: [] }))).toBe(0);
    expect(ids(g({ drop_in: true }))).toBe(0);
    expect(ids(g({ active: false }))).toBe(0);
  });
});

describe('ispis koji radi predavač', () => {
  const g = (teacher_id: string | null, active = true) => ({ teacher_id, active });
  it('učenik samo iz njegovih grupa se ispisuje iz škole', () => {
    expect(teacherUnenrollScope([g('t1')], [], 't1')).toBe('full');
    expect(teacherUnenrollScope([g('t1'), g('t2', false)], [g('t1')], 't1')).toBe('full');
  });
  it('učenik koji ide ili čeka mesto i kod drugog izlazi samo iz njegovih grupa', () => {
    expect(teacherUnenrollScope([g('t1'), g('t2')], [], 't1')).toBe('own');
    expect(teacherUnenrollScope([g('t1'), g(null)], [], 't1')).toBe('own');
    expect(teacherUnenrollScope([g('t1')], [g('t2')], 't1')).toBe('own');
  });
  it('tuđeg učenika ne može', () => {
    expect(teacherUnenrollScope([g('t2')], [], 't1')).toBe('none');
    expect(teacherUnenrollScope([g('t1', false)], [], 't1')).toBe('none');
    expect(teacherUnenrollScope([], [g('t1')], 't1')).toBe('none');
  });
});

describe('paketi časova', () => {
  it('rok je 10 nedelja za jedan čas nedeljno, 5 za dva, 8 za radionicu svake druge nedelje', () => {
    expect(suggestedExpiry('2026-01-05', 10, 1)).toBe('2026-03-16');
    expect(suggestedExpiry('2026-01-05', 10, 2)).toBe('2026-02-09');
    expect(suggestedExpiry('2026-01-05', 4, 0.5)).toBe('2026-03-02');
  });
  it('otkazan čas bez nadoknade produžava rok za nedelju dana', () => {
    expect(expiryAfterCancellations('2026-01-05', 10, 1, ['2026-01-12', '2026-04-01'])).toBe('2026-03-23');
  });
  it('stariji paket prvi troši održane časove', () => {
    const used = allocateUsage(
      [
        { id: 'a', classes_total: 2, purchased_at: '2026-01-01', expires_at: '2026-03-01' },
        { id: 'b', classes_total: 2, purchased_at: '2026-02-01', expires_at: '2026-04-01' },
      ],
      [
        { session_id: '1', date: '2026-01-10' },
        { session_id: '2', date: '2026-01-17' },
        { session_id: '3', date: '2026-02-10' },
      ],
    );
    expect(used.get('a')).toBe(2);
    expect(used.get('b')).toBe(1);
  });
  it('podsetnik ide kad je ostao tačno jedan čas', () => {
    expect(shouldRemindPackage(9, 10, false)).toBe(true);
    expect(shouldRemindPackage(8, 10, false)).toBe(false);
    expect(shouldRemindPackage(1, 1, false)).toBe(false);
    expect(shouldRemindPackage(9, 10, true)).toBe(false);
  });
  it('čas svake druge nedelje pada samo u parnim nedeljama od primera', () => {
    const slot = { weekday: 7, recurrence: 'biweekly', anchor_date: '2026-11-08' };
    expect(slotOccursOn('2026-11-08', slot)).toBe(true);
    expect(slotOccursOn('2026-11-15', slot)).toBe(false);
    expect(slotOccursOn('2026-11-22', slot)).toBe(true);
    expect(slotOccursOn('2026-11-09', slot)).toBe(false);
  });
  it('tekst podsetnika sadrži uputstvo za uplatu', () => {
    const text = packageReminderText({ school: 'Škola', student: 'Ana', used: 9, total: 10, price: 250, currency: 'EUR', instructions: 'PayPal: skola@example.com', bankAccount: null, link: null });
    expect(text).toContain('PayPal: skola@example.com');
    expect(text).toContain('250 EUR');
  });
});

describe('IPS QR', () => {
  it('sadrži račun, iznos i poziv na broj', () => {
    const p = ipsPayload({ account: '160-5100000000-99', payee: 'Škola', amount: 4000, purpose: 'Clanarina', reference: studentReference(1042, '2026-11') })!;
    expect(p).toContain('R:160000510000000099');
    expect(p).toContain('I:RSD4000,00');
    expect(p).toContain('RO:001042-202611');
  });
  it('poziv za ceo dug prepoznaje uparivanje', () => {
    expect(familyReference(1042)).toBe('1042-000000');
  });
});

describe('podsetnik za probni period', () => {
  const due = (trial_ends_at: string | null, trial_reminder_key: string | null = null, status: 'trial' | 'active' = 'trial') => trialReminderDue({ status, trial_ends_at, trial_reminder_key }, '2026-06-15');
  it('javlja se 3 dana pre isteka i posle isteka', () => {
    expect(due('2026-06-19')).toBeNull();
    expect(due('2026-06-18')).toMatchObject({ kind: 'soon', days: 3, key: '2026-06-18:soon' });
    expect(due('2026-06-15')).toMatchObject({ kind: 'soon', days: 0 });
    expect(due('2026-06-14')).toMatchObject({ kind: 'ended', days: -1, key: '2026-06-14:ended' });
    expect(due('2026-06-12')).toMatchObject({ kind: 'ended' });
    expect(due('2026-06-11')).toBeNull();
  });
  it('isti podsetnik ide samo jednom, a produžen period ga dobija ponovo', () => {
    expect(due('2026-06-16', '2026-06-16:soon')).toBeNull();
    expect(due('2026-06-14', '2026-06-14:ended')).toBeNull();
    expect(due('2026-06-14', '2026-06-14:soon')).toMatchObject({ kind: 'ended' });
    expect(due('2026-06-17', '2026-06-16:ended')).toMatchObject({ kind: 'soon' });
  });
  it('samo za škole u probnom periodu', () => {
    expect(due('2026-06-16', null, 'active')).toBeNull();
    expect(due(null)).toBeNull();
  });
});

describe('probni časovi', () => {
  const rows = [
    { outcome: 'enrolled', teacher_id: 't1' },
    { outcome: 'enrolled', teacher_id: 't1' },
    { outcome: 'declined', teacher_id: 't1' },
    { outcome: 'pending', teacher_id: 't2' },
    { outcome: 'declined', teacher_id: null },
  ];
  it('broji ishode, a procenat računa samo od onih sa ishodom', () => {
    expect(trialStats(rows)).toEqual({ total: 5, enrolled: 2, declined: 2, pending: 1, pct: 50 });
    expect(trialStats([{ outcome: 'pending' }])).toEqual({ total: 1, enrolled: 0, declined: 0, pending: 1, pct: null });
    expect(trialStats([])).toEqual({ total: 0, enrolled: 0, declined: 0, pending: 0, pct: null });
  });
  it('deli brojke po predavaču, od onoga sa najviše probnih', () => {
    const out = trialsByTeacher(rows, new Map([['t1', 'Jelena']]));
    expect(out.map((t) => [t.name, t.total, t.enrolled, t.declined, t.pending, t.pct])).toEqual([
      ['Jelena', 3, 2, 1, 0, 67],
      ['Bez predavača', 1, 0, 1, 0, 0],
      ['Bivši korisnik', 1, 0, 0, 1, null],
    ]);
  });
  it('prihvata samo poznate ishode', () => {
    expect(['pending', 'enrolled', 'declined'].every(isTrialOutcome)).toBe(true);
    expect(isTrialOutcome('maybe')).toBe(false);
    expect(isTrialOutcome(null)).toBe(false);
  });
});

describe('učenici po predavaču', () => {
  const g = (teacher_id: string | null, active = true) => ({ groups: { teacher_id, active } });
  const ana = { group_members: [g('milica'), g('milica'), g('jovana')] };
  const luka = { group_members: [g('milica')] };
  const mina = { group_members: [g(null)] };
  const vuk = { group_members: [] };
  const sara = { group_members: [g('jovana', false), { groups: null }] };
  it('učenik se vodi kod predavača svake svoje aktivne grupe, jednom', () => {
    expect(teacherIdsOf(ana)).toEqual(['milica', 'jovana']);
    expect(teacherIdsOf(sara)).toEqual([]); // Arhivirana grupa se ne računa.
    expect(isWithTeacher(ana, 'jovana')).toBe(true);
    expect(isWithTeacher(luka, 'jovana')).toBe(false);
  });
  it('bez predavača su učenici bez grupe ili u grupi bez predavača', () => {
    expect([ana, luka, mina, vuk, sara].map((s) => isWithTeacher(s, NO_TEACHER))).toEqual([false, false, true, true, true]);
  });
  it('broji učenike po predavaču', () => {
    expect([...studentsPerTeacher([ana, luka, mina, vuk, sara])].sort()).toEqual([[NO_TEACHER, 3], ['jovana', 1], ['milica', 2]]);
  });
});

describe('vrsta časa', () => {
  it('prihvata samo četiri vrste grupe, ne i probni', () => {
    expect(['individualni', 'duo', 'grupni', 'radionica'].every(isGroupLessonType)).toBe(true);
    expect(isGroupLessonType('probni')).toBe(false);
    expect(isGroupLessonType(null)).toBe(false);
    expect(isGroupLessonType('')).toBe(false);
    expect(lessonPath('g1', '2026-03-12', '17:00:00')).toBe('/prisustvo/g1?datum=2026-03-12&vreme=17:00');
    expect(lessonPath('g1', '2026-03-12', '17:00', 'stu')).toBe('/prisustvo/g1?datum=2026-03-12&vreme=17:00&ucenik=stu');
  });
  it('prazna vrsta se zaključuje iz otvorene grupe i broja aktivnih članova', () => {
    expect(inferLessonType({ dropIn: true, activeMembers: 1 })).toBe('radionica');
    expect(inferLessonType({ lessonType: null, activeMembers: 1 })).toBe('individualni');
    expect(inferLessonType({ activeMembers: 2 })).toBe('duo');
    expect(inferLessonType({ activeMembers: 0 })).toBe('grupni');
    expect(inferLessonType({ activeMembers: 8 })).toBe('grupni');
    expect(inferLessonType({ lessonType: 'duo', dropIn: true, activeMembers: 1 })).toBe('duo');
    expect(inferLessonType({ lessonType: 'probni', activeMembers: 2 })).toBe('duo');
  });
  it('broji samo aktivne članove', () => {
    expect(activeMemberCount([{ active: true }, { active: false }, { active: null }, {}])).toBe(1);
    expect(activeMemberCount([])).toBe(0);
  });
  it('vrsta na času ima prednost nad grupom', () => {
    expect(lessonTypeForSession({ sessionType: 'individualni', groupType: 'grupni', dropIn: true, activeMembers: 6 })).toBe('individualni');
    expect(lessonTypeForSession({ sessionType: 'probni', groupType: null, dropIn: true })).toBe('radionica');
    expect(lessonTypeForSession({ sessionType: null, groupType: 'radionica', activeMembers: 1 })).toBe('radionica');
  });
});

describe('časovi po predavaču', () => {
  const names = new Map([['ana', 'Ana'], ['maja', 'Maja']]);
  const groups = [
    { id: 'g1', teacherId: 'ana', lessonType: null, dropIn: false, activeMembers: 1 },
    { id: 'g2', teacherId: 'ana', lessonType: null, dropIn: false, activeMembers: 2 },
    { id: 'g3', teacherId: 'maja', lessonType: 'grupni', dropIn: false, activeMembers: 1 },
    { id: 'open', teacherId: 'maja', lessonType: null, dropIn: true, activeMembers: 0 },
  ];
  const rows = aggregateTeacherMonth({
    names,
    groups,
    sessions: [
      { status: 'held', teacherId: null, groupId: 'g1', minutes: 60 },
      { status: 'held', teacherId: 'ana', groupId: 'g2', minutes: 45 },
      { status: 'held', teacherId: 'ana', groupId: 'g3', minutes: 30, lessonType: 'individualni' },
      { status: 'cancelled', teacherId: 'ana', groupId: 'g1', minutes: 60 },
      { status: 'planned', teacherId: 'ana', groupId: 'g1', minutes: 60 },
      { status: 'held', teacherId: null, groupId: 'open', minutes: 50 },
      { status: 'held', teacherId: null, groupId: 'missing', minutes: 60 },
    ],
    trials: [{ teacherId: 'maja' }, { teacherId: null }],
    expenses: [
      { teacherId: 'ana', amount: 10, currency: 'RSD', kind: 'zoom' },
      { teacherId: 'maja', amount: 3, currency: 'EUR', kind: 'zoom' },
      { teacherId: 'maja', amount: 99, currency: 'RSD', kind: 'sala' },
      { teacherId: 'luka', amount: 5, currency: 'RSD', kind: 'zoom' },
    ],
  });

  it('deli održane časove na probni, individualni, duo, grupni i radionicu', () => {
    const ana = rows.find((r) => r.id === 'ana');
    const maja = rows.find((r) => r.id === 'maja');
    const none = rows.find((r) => r.id === 'none');
    expect(ana).toMatchObject({
      held: 3,
      cancelled: 1,
      minutes: 135,
      counts: { probni: 0, individualni: 2, duo: 1, grupni: 0, radionica: 0 },
      zoom: [{ amount: 10, currency: 'RSD' }],
    });
    // Čas grupe Maje koji je Ana održala ide Ani, a vrsta sa časa (individualni) pobedi upisanu grupnu.
    expect(maja).toMatchObject({
      held: 2,
      cancelled: 0,
      minutes: 50,
      counts: { probni: 1, individualni: 0, duo: 0, grupni: 0, radionica: 1 },
      zoom: [{ amount: 3, currency: 'EUR' }],
    });
    expect(none).toMatchObject({ name: 'Bez predavača', held: 2, minutes: 60, counts: { probni: 1, grupni: 1, individualni: 0, duo: 0, radionica: 0 } });
  });
  it('predavač samo sa Zoom troškom ulazi u izveštaj, a druga vrsta troška ne', () => {
    expect(rows.find((r) => r.id === 'luka')).toMatchObject({ name: 'Bivši korisnik', held: 0, minutes: 0, zoom: [{ amount: 5, currency: 'RSD' }] });
    expect(rows.find((r) => r.id === 'maja')?.zoom).toEqual([{ amount: 3, currency: 'EUR' }]);
  });
  it('zbir ne meša valute i sabira vrste', () => {
    const total = sumTeacherLessons(rows);
    expect(total.counts).toEqual({ probni: 2, individualni: 2, duo: 1, grupni: 1, radionica: 1 });
    expect(total.held).toBe(7);
    expect(total.cancelled).toBe(1);
    expect(total.minutes).toBe(245);
    expect(total.zoom).toEqual([{ amount: 15, currency: 'RSD' }, { amount: 3, currency: 'EUR' }]);
  });
  it('redosled je od najviše održanih časova, pa po imenu', () => {
    expect(rows.map((r) => r.id)).toEqual(['ana', 'none', 'maja', 'luka']);
  });
});

describe('upis časa', () => {
  const at = '2026-11-25T13:30:00.000Z';
  const later = '2026-11-25T15:00:00.000Z';
  it('datum i vreme su po Beogradu', () => {
    expect(dateTimeSr('2026-11-25T13:30:00.000Z')).toBe('25. 11. 2026. 14:30');
    expect(dateTimeSr('2026-07-25T12:30:00.000Z')).toBe('25. 7. 2026. 14:30');
  });
  it('prvi upis je Uneo, ista beleška u istom trenutku nije izmena', () => {
    const row = nextSessionAudit({ previous: null, status: 'held', note: 'Radili smo', marksChanged: true, actorId: 'ana', at });
    expect(sessionAuditView(row)).toEqual({ entered: { by: 'ana', at }, changed: null });
    expect(attendanceSummary('held', [{ status: 'present' }, { status: 'present' }, { status: 'absent' }])).toBe('2/3 prisutno');
    expect(attendanceSummary('cancelled', [])).toBe('Otkazan');
  });
  it('naknadna izmena oznake ili beleške je Izmenio, a prvi upis ostaje', () => {
    const first = nextSessionAudit({ previous: null, status: 'held', note: null, marksChanged: false, actorId: 'ana', at });
    const marks = nextSessionAudit({ previous: { ...first, status: 'held', note: null }, status: 'held', note: null, marksChanged: true, actorId: 'marko', at: later });
    expect(sessionAuditView(marks)).toEqual({ entered: { by: 'ana', at }, changed: { by: 'marko', at: later } });
    const note = nextSessionAudit({ previous: { ...first, status: 'held', note: null }, status: 'held', note: 'Domaći', marksChanged: false, actorId: 'ana', at: later });
    expect(sessionAuditView(note).changed).toEqual({ by: 'ana', at: later });
    const same = nextSessionAudit({ previous: { ...first, status: 'held', note: null }, status: 'held', note: null, marksChanged: false, actorId: 'marko', at: later });
    expect(sessionAuditView(same).changed).toBeNull();
  });
  it('planirani čas postaje prvi upis, a ne izmena', () => {
    const row = nextSessionAudit({
      previous: { status: 'planned', note: 'Nadoknada', attendance_recorded_by: null, attendance_recorded_at: null, attendance_updated_by: null, attendance_updated_at: null, note_updated_by: null, note_updated_at: null },
      status: 'held', note: 'Nadoknada', marksChanged: true, actorId: 'ana', at,
    });
    expect(sessionAuditView(row)).toEqual({ entered: { by: 'ana', at }, changed: null });
  });
});

describe('pregled paketa po učenicima', () => {
  const b = (o: Partial<Parameters<typeof packageOverview>[0][number]>) => ({ student_id: 's1', group_id: 'g1', name: 'Ana A', group: 'Klavir', total: 10, remaining: 5, expired: false, expires_at: '2027-02-01', paid_at: '2026-12-01', ...o });

  it('sabira pakete koji važe i ne broji istekle', () => {
    const rows = packageOverview([b({}), b({ remaining: 10, expires_at: '2027-04-01', paid_at: null }), b({ remaining: 3, expired: true, expires_at: '2026-11-01' })], []);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'active', total: 20, remaining: 15, expires_at: '2027-04-01', unpaid: true });
  });

  it('paket bez roka znači da red nema rok', () => {
    expect(packageOverview([b({}), b({ expires_at: null })], [])[0].expires_at).toBeNull();
  });

  it('istekao paket i učenik bez paketa idu na kraj, ostali od najmanje preostalih', () => {
    const rows = packageOverview(
      [b({ student_id: 's1', name: 'Ana A', remaining: 4 }), b({ student_id: 's2', name: 'Bojan B', remaining: 1 }), b({ student_id: 's3', name: 'Ceca C', expired: true, expires_at: '2026-10-01' })],
      [
        { student_id: 's1', group_id: 'g1', name: 'Ana A', group: 'Klavir' },
        { student_id: 's4', group_id: 'g1', name: 'Ana Z', group: 'Klavir' },
      ],
    );
    expect(rows.map((r) => [r.student_id, r.status])).toEqual([['s2', 'active'], ['s1', 'active'], ['s4', 'none'], ['s3', 'expired']]);
    expect(rows[3]).toMatchObject({ remaining: 0, total: 0, expires_at: '2026-10-01', unpaid: false });
  });

  it('isti učenik u dve grupe ima dva reda', () => {
    expect(packageOverview([b({}), b({ group_id: 'g2', group: 'Gitara' })], [])).toHaveLength(2);
  });
});
