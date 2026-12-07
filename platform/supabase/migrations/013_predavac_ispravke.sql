-- Predavač dobija ispravke koje je do sada imao samo vlasnik, ali samo za grupe koje predaje:
--   * izmena termina svoje grupe (dodavanje i brisanje termina ostaje vlasniku);
--   * izmena i brisanje obaveštenja za svoju grupu (obaveštenja „svima” ostaju vlasniku);
--   * pregled zaduženja učenika iz svoje grupe, upis i ispravka uplate na tom zaduženju (bez brisanja i bez avansa).
-- Premeštanje i brisanje časa, nadoknada i zapažanje već idu kroz postojeće politike sessions_write i attendance_write.
-- Ime menja svako sam sebi kroz profiles_update_self; uloga i škola su zaštićeni okidačem protect_profile.
-- Migracija se može pokrenuti više puta.

-- ---------- Termini ----------
drop policy if exists slots_teacher_update on schedule_slots;
create policy slots_teacher_update on schedule_slots for update
  using (is_member_of(org_id) and teaches_group(group_id))
  with check (is_member_of(org_id) and teaches_group(group_id));

-- ---------- Obaveštenja ----------
drop policy if exists ann_teacher_update on announcements;
create policy ann_teacher_update on announcements for update
  using (is_member_of(org_id) and group_id is not null and teaches_group(group_id))
  with check (is_member_of(org_id) and group_id is not null and teaches_group(group_id));
drop policy if exists ann_teacher_delete on announcements;
create policy ann_teacher_delete on announcements for delete
  using (is_member_of(org_id) and group_id is not null and teaches_group(group_id));

-- ---------- Zaduženja i uplate ----------
-- Zaduženje vezano za grupu koju predavač drži, za učenika iz njegove grupe (ili za otvorenu grupu tog predavača).
create or replace function public.teaches_group_charge(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from charges ch
    join groups g on g.id = ch.group_id
    where ch.id = c
      and g.teacher_id = auth.uid()
      and (
        exists (select 1 from group_members gm join groups g2 on g2.id = gm.group_id where gm.student_id = ch.student_id and g2.teacher_id = auth.uid())
        or g.drop_in
      )
  );
$$;

drop policy if exists charges_teacher_select on charges;
create policy charges_teacher_select on charges for select
  using (is_member_of(org_id) and teaches_group_charge(id));

drop policy if exists payments_teacher_select on payments;
create policy payments_teacher_select on payments for select
  using (is_member_of(org_id) and charge_id is not null and teaches_group_charge(charge_id));

drop policy if exists payments_teacher_insert on payments;
create policy payments_teacher_insert on payments for insert
  with check (
    is_member_of(org_id) and charge_id is not null and teaches_group_charge(charge_id)
    and exists (select 1 from charges ch where ch.id = payments.charge_id and ch.student_id = payments.student_id and ch.org_id = payments.org_id)
  );

drop policy if exists payments_teacher_update on payments;
create policy payments_teacher_update on payments for update
  using (is_member_of(org_id) and charge_id is not null and teaches_group_charge(charge_id))
  with check (
    is_member_of(org_id) and charge_id is not null and teaches_group_charge(charge_id)
    and exists (select 1 from charges ch where ch.id = payments.charge_id and ch.student_id = payments.student_id and ch.org_id = payments.org_id)
  );
