-- Zapažanje o učeniku na času i individualna nadoknada (jedan učenik, ne cela grupa).
-- Migracija se može pokrenuti više puta.
-- Postojeće RLS politike na attendance i sessions su po redu, ne po koloni, pa pokrivaju i nove kolone.
-- Roditeljski link ne ide kroz ove politike (čita servisni ključ) i ne sme da bira attendance.note.

alter table attendance add column if not exists note text;
comment on column attendance.note is 'Kratko zapažanje o ovom učeniku na času. Ne vidi ga roditelj. Dnevnik iz 011 i dalje gleda samo promenu statusa, ne ovu kolonu.';

alter table sessions add column if not exists makeup_student_id uuid;
do $$ begin
  alter table sessions add constraint sessions_makeup_student_id_fkey
    foreign key (makeup_student_id) references students(id) on delete cascade;
exception when duplicate_object then null; end $$;
comment on column sessions.makeup_student_id is 'Ako je popunjeno, čas je individualna nadoknada ili dodatni čas samo za tog učenika. makeup_for pokazuje na propušteni čas, ili je prazno za dodatni čas.';

create index if not exists sessions_makeup_student_idx on sessions(makeup_student_id) where makeup_student_id is not null;

-- Grupni čas ostaje jedinstven po grupi, datumu i vremenu.
-- Individualna nadoknada sme u isti termin kao grupni čas, ali ne dvaput za istog učenika.
alter table sessions drop constraint if exists sessions_group_id_date_start_time_key;
create unique index if not exists sessions_group_slot_uidx
  on sessions (group_id, date, start_time)
  where makeup_student_id is null;
create unique index if not exists sessions_individual_slot_uidx
  on sessions (group_id, date, start_time, makeup_student_id)
  where makeup_student_id is not null;

-- Učenik nadoknade mora biti iz iste škole. check_same_org ostaje kakav jeste; ovo je dodatna provera.
create or replace function public.check_session_makeup_student() returns trigger
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  if new.makeup_student_id is not null then
    select org_id into o from students where id = new.makeup_student_id;
    if o is distinct from new.org_id then
      raise exception 'Učenik ne pripada ovoj školi';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists sessions_makeup_student_org on sessions;
create trigger sessions_makeup_student_org before insert or update on sessions
  for each row execute function public.check_session_makeup_student();
