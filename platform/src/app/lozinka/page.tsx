import Link from 'next/link';
import { getCtx } from '@/lib/auth';
import { PasswordForm } from './form';
import { updateOwnName } from './actions';

export const metadata = { title: 'Ime i lozinka' };

export default async function PasswordPage({ searchParams }: { searchParams: Promise<{ ok?: string; err?: string }> }) {
  const ctx = await getCtx();
  const sp = await searchParams;
  const first = ctx.profile.must_change_password;
  return (
    <main className="grid min-h-dvh place-items-center bg-soft px-4 py-10">
      <div className="w-full max-w-sm">
        <h1 className="text-center text-[26px] font-extrabold tracking-tight text-brand">
          {first ? 'Postavi svoju lozinku' : 'Ime i lozinka'}
        </h1>
        <p className="mb-6 mt-1 text-center text-[15px] font-semibold text-mut">
          {first ? 'Dobio/la si privremenu lozinku. Pre početka postavi svoju, od bar 8 znakova.' : ctx.email}
        </p>
        {!first && (
          <div className="card mb-4 p-6">
            {sp.ok === 'ime' && <p className="mb-3 rounded-xl bg-ok-soft px-3 py-2 text-[14px] font-bold text-ink">Ime je sačuvano.</p>}
            {sp.err && <p className="mb-3 rounded-xl bg-coral-soft px-3 py-2 text-[14px] font-bold text-coral-dark">{sp.err}</p>}
            <form action={updateOwnName} className="flex flex-col gap-3">
              <label className="block"><span className="label">Tvoje ime i prezime</span><input name="full_name" className="input" maxLength={120} required defaultValue={ctx.profile.full_name ?? ''} /></label>
              <p className="text-[12px] font-semibold text-mut">Ovo ime vide vlasnik, raspored i izveštaji.</p>
              <div><button className="btn btn-soft">Sačuvaj ime</button></div>
            </form>
          </div>
        )}
        <div className="card p-6">
          <PasswordForm />
        </div>
        {!first && <p className="mt-4 text-center"><Link href="/" className="text-[14px] font-bold text-brand">← Nazad</Link></p>}
      </div>
    </main>
  );
}
