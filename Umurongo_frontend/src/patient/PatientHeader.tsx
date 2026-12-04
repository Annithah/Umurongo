import { useI18n } from '../lib/i18n';

/** Top bar of every patient page: the facility and the language switch (Kinyarwanda by default). */
export default function PatientHeader({ facility }: { facility: string }) {
  const { lang, setLang } = useI18n();
  return (
    <header className="sticky top-0 z-20 bg-navy text-white">
      <div className="mx-auto flex max-w-md items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <img src="/favicon-64.png" alt="" width={32} height={32} className="rounded-lg bg-white" />
          <div className="min-w-0">
            <p className="font-heading text-lg font-black leading-tight">Umurongo</p>
            <p className="truncate text-xs text-white/80">{facility}</p>
          </div>
        </div>
        <button className="min-h-touch rounded-xl border border-white/30 px-3 text-sm font-bold" onClick={() => setLang(lang === 'RW' ? 'EN' : 'RW')} lang={lang === 'RW' ? 'en' : 'rw'}>
          {lang === 'RW' ? 'English' : 'Ikinyarwanda'}
        </button>
      </div>
    </header>
  );
}
