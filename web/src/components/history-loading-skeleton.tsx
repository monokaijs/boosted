export function HistoryLoadingSkeleton() {
  return (
    <div role="status" className="pointer-events-none sticky top-2 z-10 h-0 shrink-0">
      <span className="sr-only">Loading earlier messages…</span>
      <div
        aria-hidden="true"
        data-slot="history-loading-skeleton"
        className="absolute left-1/2 top-0 w-56 max-w-full -translate-x-1/2 rounded-xl border border-border bg-background px-3 py-2 shadow-sm"
      >
        <div className="flex animate-pulse items-center gap-3 motion-reduce:animate-none">
          <div className="size-6 shrink-0 rounded-full bg-muted-foreground/20" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-1.5 w-full rounded-full bg-muted-foreground/20" />
            <div className="h-1.5 w-2/3 rounded-full bg-muted-foreground/15" />
          </div>
        </div>
      </div>
    </div>
  );
}
