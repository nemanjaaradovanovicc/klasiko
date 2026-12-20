import { ConfirmButton } from '@/components/confirm';
import { WEEKDAYS, fullName, time } from '@/lib/format';
import type { StudentGroup } from '@/lib/groups';
import { setStudentActive } from '../actions';

// Forma za ispis, ista za vlasnika i predavača. freeable su grupe koje posle ispisa ostaju prazne.
export function UnenrollForm({ student, freeable, message }: { student: { id: string; first_name: string; last_name: string }; freeable: StudentGroup[]; message: string }) {
  return (
    <form action={setStudentActive} className="flex flex-col items-start gap-3">
      <input type="hidden" name="id" value={student.id} />
      <input type="hidden" name="active" value="0" />
      {freeable.map((g) => (
        <label key={g.id} className="flex items-start gap-2 text-[14px] font-semibold text-ink-2">
          <input type="checkbox" name="free_group" value={g.id} defaultChecked className="mt-0.5 h-4 w-4 shrink-0 accent-brand" />
          <span>Oslobodi termin: <b className="text-ink">{g.name}</b> ({[...g.schedule_slots].sort((a, b) => a.weekday - b.weekday || a.start_time.localeCompare(b.start_time)).map((x) => `${WEEKDAYS[x.weekday].toLowerCase()} ${time(x.start_time)}`).join(', ')}). U grupi nema drugih učenika, pa ide u arhivu.</span>
        </label>
      ))}
      <ConfirmButton message={`Ispisati ${fullName(student)}? ${message}`} className="btn btn-sm btn-danger">Ispiši učenika</ConfirmButton>
    </form>
  );
}
