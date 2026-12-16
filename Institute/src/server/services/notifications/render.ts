import type { TenantTransaction } from "@/server/db/rls";
import type {
  EventContent,
  EventRecipient,
  NotificationChannelKey,
} from "@/server/services/notifications/registry";

/**
 * Template rendering (09 §2.2/§4.3): system DEFAULT content lives in code
 * (each handler's `buildContent`); `notification_templates` rows are
 * per-institute OVERRIDES keyed `(template_key, channel, locale)`.
 * Placeholders use `{{name}}` syntax against a WHITELIST — the union of the
 * content's `params` and the recipient's `params`; anything else is left
 * literal, never interpolated (no payload-reaching template injection).
 */

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

/** Substitute whitelisted `{{placeholders}}`; unknown keys stay literal. */
export function substitutePlaceholders(
  template: string,
  params: Readonly<Record<string, string>>,
): string {
  return template.replace(PLACEHOLDER, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : value;
  });
}

export interface TemplateOverride {
  title: string | null;
  body: string;
}

/** Active overrides for one template key: `channel:locale` → body. */
export async function loadTemplateOverrides(
  tx: TenantTransaction,
  templateKey: string,
): Promise<Map<string, TemplateOverride>> {
  const rows = await tx.notificationTemplate.findMany({
    where: { templateKey, isActive: true, deletedAt: null },
    select: { channel: true, locale: true, title: true, body: true },
  });
  const overrides = new Map<string, TemplateOverride>();
  for (const row of rows) {
    overrides.set(`${row.channel}:${row.locale}`, {
      title: row.title,
      body: row.body,
    });
  }
  return overrides;
}

export interface RenderedMessage {
  title: string | null;
  body: string;
}

/**
 * Render one (recipient × channel) message: institute override wins when
 * present; otherwise the handler's default content. Recipient params win
 * over content params (per-recipient enumeration, 09 §5.2 grouping).
 */
export function renderMessage(
  content: EventContent,
  channel: NotificationChannelKey,
  locale: string,
  overrides: ReadonlyMap<string, TemplateOverride>,
  recipient: EventRecipient,
): RenderedMessage {
  const params: Record<string, string> = {
    ...content.params,
    ...recipient.params,
  };
  const override =
    overrides.get(`${channel}:${locale}`) ?? overrides.get(`${channel}:en`);
  if (override !== undefined) {
    return {
      title:
        override.title === null
          ? substitutePlaceholders(content.title, params)
          : substitutePlaceholders(override.title, params),
      body: substitutePlaceholders(override.body, params),
    };
  }
  const defaultBody =
    channel === "sms" && content.smsText !== undefined
      ? content.smsText
      : content.body;
  return {
    title: substitutePlaceholders(content.title, params),
    body: substitutePlaceholders(defaultBody, params),
  };
}
