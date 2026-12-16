import { cn } from "@/lib/utils";

/**
 * Label/value pairs for detail pages — a responsive definition list.
 * Values are ReactNodes so callers can drop in badges, links or formatted
 * money; nullish/empty values render an em-dash.
 */

export interface InfoGridItem {
  label: string;
  value: React.ReactNode;
}

export function InfoGrid({
  items,
  columns = 2,
  className,
}: {
  items: readonly InfoGridItem[];
  /** Column count at `sm` and up (always 1 on mobile). */
  columns?: 1 | 2 | 3;
  className?: string;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-x-6 gap-y-4",
        columns === 2 && "sm:grid-cols-2",
        columns === 3 && "sm:grid-cols-2 lg:grid-cols-3",
        className,
      )}
    >
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs font-medium text-muted-foreground">
            {item.label}
          </dt>
          <dd className="text-sm break-words">
            {item.value === null ||
            item.value === undefined ||
            item.value === "" ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              item.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
