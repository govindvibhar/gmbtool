"use client";

import { Building2, CheckCircle2, ChevronLeft, ChevronRight, LoaderCircle, Search } from "lucide-react";
import { useId, useState } from "react";
import type { GmbLocationSummary } from "@/lib/gmb/client";

const PAGE_SIZE = 12;
const LOCATION_LIMIT = 1000;

interface GmbLocationDirectoryProps {
  locations: readonly GmbLocationSummary[];
  selectedLocationName: string;
  hasMore: boolean;
  loading: boolean;
  disabled?: boolean;
  onSelect: (locationName: string) => void;
  onLoadMore: () => void;
}

const buttonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm font-medium transition hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

export function GmbLocationDirectory({ locations, selectedLocationName, hasMore, loading, disabled = false, onSelect, onLoadMore }: GmbLocationDirectoryProps) {
  const inputId = useId();
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const busy = disabled || loading;
  const search = query.trim().toLocaleLowerCase();
  const filtered = locations.filter((location) =>
    !search || location.title?.toLocaleLowerCase().includes(search) || location.name.toLocaleLowerCase().includes(search),
  );
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const offset = (currentPage - 1) * PAGE_SIZE;
  const visible = filtered.slice(offset, offset + PAGE_SIZE);
  const selected = locations.find((location) => location.name === selectedLocationName);
  const canLoadMore = hasMore && locations.length < LOCATION_LIMIT;

  return (
    <section aria-labelledby={titleId} aria-busy={loading} className="min-w-0 space-y-4 rounded-xl border bg-background p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={titleId} className="flex items-center gap-2 text-base font-semibold"><Building2 aria-hidden="true" className="size-5 shrink-0 text-primary" /> Business locations</h3>
          <p className="mt-1 text-sm text-muted-foreground">{locations.length.toLocaleString()} {locations.length === 1 ? "location" : "locations"} loaded{hasMore ? " · additional results available" : ""}</p>
        </div>
        {selected && <div className="min-w-0 max-w-full rounded-lg bg-accent px-3 py-2 text-sm text-accent-foreground"><span className="block text-xs font-medium">Managing</span><span className="block break-all font-semibold">{selected.title || selected.name}</span></div>}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={inputId} className="text-sm font-medium">Search loaded locations</label>
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" />
          <input id={inputId} type="search" value={query} maxLength={200} placeholder="Business name or location ID" disabled={busy} onChange={(event) => { setQuery(event.target.value); setPage(1); }} className="min-h-11 w-full rounded-lg border bg-card py-2 pl-9 pr-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60" />
        </div>
      </div>
      {visible.length > 0 ? (
        <ul className="grid list-none gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {visible.map((location) => {
            const active = location.name === selectedLocationName;
            return (
              <li key={location.name} className="min-w-0">
                <button type="button" aria-pressed={active} disabled={busy} onClick={() => { if (!busy && !active) onSelect(location.name); }} className={`flex min-h-20 w-full items-start gap-3 rounded-lg border p-3 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${active ? "border-primary bg-accent" : "bg-card hover:bg-muted"}`}>
                  <Building2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-semibold">{location.title || "Unnamed business"}</span>
                    <span className="mt-1 block break-all text-xs text-muted-foreground">{location.name}</span>
                    {active && <span className="mt-2 flex items-center gap-1 text-xs font-semibold text-primary"><CheckCircle2 aria-hidden="true" className="size-3.5" /> Selected</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p role="status" className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{search ? "No loaded locations match your search." : loading ? "Loading locations…" : "No locations loaded."}{canLoadMore ? " Load more from Google to search additional locations." : ""}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-xs text-muted-foreground">{filtered.length === 0 ? "0 matching locations" : `Showing ${offset + 1}–${offset + visible.length} of ${filtered.length} matching locations`}</p>
        {pageCount > 1 && <div className="flex flex-wrap items-center gap-2">
          <button type="button" aria-label="Previous location page" className={buttonClass} disabled={busy || currentPage === 1} onClick={() => setPage(currentPage - 1)}><ChevronLeft aria-hidden="true" className="size-4" /> Previous</button>
          <span className="text-xs tabular-nums text-muted-foreground">{currentPage} / {pageCount}</span>
          <button type="button" aria-label="Next location page" className={buttonClass} disabled={busy || currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>Next <ChevronRight aria-hidden="true" className="size-4" /></button>
        </div>}
      </div>
      {canLoadMore && <button type="button" className={buttonClass} disabled={busy} onClick={() => { if (!busy) onLoadMore(); }}>{loading && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />} {loading ? "Loading locations…" : "Load more locations from Google"}</button>}
      {hasMore && !canLoadMore && <p className="text-xs text-muted-foreground">The 1,000-location display limit has been reached. Additional locations are not shown.</p>}
    </section>
  );
}
