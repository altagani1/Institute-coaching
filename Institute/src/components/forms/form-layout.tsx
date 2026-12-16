import { cn } from "@/lib/utils";

/**
 * Form layout primitives (06 §5): consistent vertical rhythm for every
 * feature form. `FormSection` groups related fields under an optional
 * heading; `FormRow` places fields side by side on wider screens and stacks
 * them on mobile. Both are server-renderable.
 */

export function FormSection({
  title,
  description,
  children,
  className,
}: {
  title?: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <fieldset className={cn("flex flex-col gap-4", className)}>
      {title !== undefined || description !== undefined ? (
        <div className="flex flex-col gap-0.5">
          {title !== undefined ? (
            <legend className="text-sm font-semibold">{title}</legend>
          ) : null}
          {description !== undefined ? (
            <p className="text-sm text-muted-foreground">{description}</p>
          ) : null}
        </div>
      ) : null}
      {children}
    </fieldset>
  );
}

export function FormRow({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-4 sm:grid-cols-2 [&>*]:min-w-0",
        className,
      )}
    >
      {children}
    </div>
  );
}
