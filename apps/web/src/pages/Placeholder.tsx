export function Placeholder({
  title,
  body,
  milestone,
}: {
  title: string;
  body: string;
  milestone?: string;
}) {
  return (
    <section className="mx-auto max-w-3xl">
      <h1 className="text-xl font-semibold tracking-tight text-slate-100">{title}</h1>
      <div className="mt-4 rounded-lg border border-dashed border-slate-700 bg-slate-900/40 p-8 text-sm text-slate-400">
        <p>{body}</p>
        {milestone && <p className="mt-3 text-xs text-slate-500">Arrives in {milestone}.</p>}
      </div>
    </section>
  );
}
