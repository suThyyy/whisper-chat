-- Contract v1.1.0 (2026-11-24)
-- Attachment.reservedMessageId: messageId bound at upload reservation. No foreign key: the
-- message does not exist yet when the upload is reserved; Attachment.messageId (FK) is set once
-- the committed message is linked.
ALTER TABLE "Attachment" ADD COLUMN "reservedMessageId" UUID;
CREATE INDEX "Attachment_reservedMessageId_idx" ON "Attachment"("reservedMessageId");

-- Message.recallControl: the verified signed recall control, served to audience devices in
-- place of the envelope so they can verify the signature before marking the message recalled.
ALTER TABLE "Message" ADD COLUMN "recallControl" JSONB;
