import { Card, Skeleton } from './ui';

export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <Card>
      <ul className="divide-y divide-zinc-100" aria-hidden="true">
        {Array.from({ length: rows }).map((_, i) => (
          <li key={i} className="flex items-center justify-between px-4 py-3">
            <div className="space-y-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-5 w-20" />
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function PageSkeleton({ label, kind }: { label: string; kind: 'home' | 'list' | 'invoice' | 'form' }) {
  return (
    <div className="space-y-4" aria-busy="true" aria-label={label} role="status">
      <Skeleton className="h-8 w-44" />
      {kind === 'home' && (
        <div className="grid grid-cols-2 gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i} className="p-4">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="mt-2 h-6 w-28" />
            </Card>
          ))}
        </div>
      )}
      {kind === 'list' && <ListSkeleton />}
      {kind === 'invoice' && (
        <>
          <Card className="space-y-3 p-4">
            <Skeleton className="h-7 w-40" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-10 w-full" />
          </Card>
          <Card className="space-y-2 p-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </Card>
        </>
      )}
      {kind === 'form' && (
        <>
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </>
      )}
    </div>
  );
}
