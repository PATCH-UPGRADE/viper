import type { RawEmailPayload } from "@/features/inbox/types";

/** A demo email in the shape `SourceRecord.raw` holds for a real one. */
export function seedEmailRaw(email: {
  id: string;
  from: string;
  subject: string;
  text: string | null;
}): RawEmailPayload {
  return {
    object: "email",
    id: email.id,
    to: ["security@hospital.example"],
    from: email.from,
    created_at: "2026-01-15T09:00:00.000Z",
    subject: email.subject,
    bcc: null,
    cc: null,
    reply_to: null,
    html: null,
    text: email.text,
    headers: null,
    message_id: `<${email.id}@seed.viper.example>`,
    attachments: [],
  };
}
