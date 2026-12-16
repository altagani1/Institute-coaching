import { CalendarClockIcon } from "lucide-react";

import { WidgetFrame } from "@/features/dashboard/components/widget-frame";

/**
 * Upcoming tests placeholder (07 §6.3 #9): the frame ships now so the grid
 * is stable; Stage G's `test-sessions` module wires the 14-day query
 * (`test-sessions:{iid}:upcoming`, `'hours'`) into this slot.
 */
export function UpcomingTestsWidget() {
  return (
    <WidgetFrame
      title="Upcoming tests"
      icon={CalendarClockIcon}
      footerHref="/test-sessions"
      footerLabel="Test sessions"
    >
      <p className="py-6 text-sm text-muted-foreground">
        Coming soon — scheduled tests will appear here once the assessment
        module ships.
      </p>
    </WidgetFrame>
  );
}
