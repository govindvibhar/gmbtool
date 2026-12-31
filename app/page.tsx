import { Activity, ArrowUpRight, ChartNoAxesCombined, Globe, MapPin } from "lucide-react";

import Link from "next/link";

const modules = [
  { title: "Website audit", description: "Identify technical SEO issues and actionable improvements.", icon: Globe },
  { title: "Search visibility", description: "Track keyword performance and local search opportunities.", icon: ChartNoAxesCombined },
  { title: "Business Profile", description: "Manage and optimize your Google Business Profile.", icon: MapPin },
];

export default function Home() {
  return (
    <main className="min-h-screen">
      <header className="mx-auto flex max-w-6xl items-center justify-between border-b px-6 py-5">
        <Link href="/" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
          <Activity className="size-7 text-primary" aria-hidden="true" />
          RankPulse
        </Link>
        <nav aria-label="Account" className="flex items-center gap-3 sm:gap-5"><Link href="/login" className="text-sm font-medium text-primary hover:underline">Sign in</Link><Link href="/signup" className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">Get started</Link></nav>
      </header>
      <section className="mx-auto max-w-6xl px-6 py-16 sm:py-24">
        <div className="max-w-3xl">
          <h1 className="text-4xl leading-tight font-semibold tracking-tight sm:text-6xl">Know what holds your website back.</h1>
          <p className="mt-6 max-w-xl text-lg leading-8 text-muted-foreground">Bring website audits, keyword visibility and local business optimization into one place.</p>
          <Link href="/signup" className="mt-8 inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-3 font-medium text-primary-foreground hover:opacity-90">Get started <ArrowUpRight className="size-4" aria-hidden="true" /></Link>
        </div>
        <section id="tools" className="mt-16 grid gap-4 sm:grid-cols-3" aria-label="RankPulse tools">
          {modules.map(({ title, description, icon: Icon }) => (
            <article key={title} className="rounded-xl border bg-card p-6">
              <Icon className="mb-5 size-7 text-primary" aria-hidden="true" />
              <h2 className="text-lg font-semibold">{title}</h2>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{description}</p>
            </article>
          ))}
        </section>
      </section>
    </main>
  );
}
