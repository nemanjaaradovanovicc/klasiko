'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { getCtx } from '@/lib/auth';
import { audit } from '@/lib/audit';

export async function changePassword(_: { error?: string } | undefined, formData: FormData) {
  const p1 = String(formData.get('password') || '');
  const p2 = String(formData.get('password2') || '');
  if (p1.length < 8) return { error: 'Lozinka mora imati bar 8 znakova.' };
  if (p1 !== p2) return { error: 'Lozinke se ne poklapaju.' };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  const { error } = await supabase.auth.updateUser({ password: p1 });
  if (error) return { error: 'Lozinka nije promenjena. Probaj neku drugu.' };
  await supabase.from('profiles').update({ must_change_password: false }).eq('id', user.id);
  redirect('/?ok=lozinka');
}

// Svako (i predavač) menja svoje ime. Uloga i škola su zaštićene okidačem protect_profile.
export async function updateOwnName(formData: FormData) {
  const ctx = await getCtx();
  const fullName = String(formData.get('full_name') || '').trim().slice(0, 120);
  if (!fullName) redirect('/lozinka?err=' + encodeURIComponent('Unesi ime i prezime.'));
  const supabase = await createClient();
  const { error } = await supabase.from('profiles').update({ full_name: fullName }).eq('id', ctx.userId);
  if (error) redirect('/lozinka?err=' + encodeURIComponent(error.message));
  await audit({ userId: ctx.userId, email: ctx.email }, 'team.name', { orgId: ctx.profile.org_id ?? undefined, target: fullName, details: { userId: ctx.userId } });
  revalidatePath('/', 'layout');
  redirect('/lozinka?ok=ime');
}
