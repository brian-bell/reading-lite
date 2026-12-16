-- The typed sign-in code (ADR 0001): a login challenge's mail carries a short
-- code beside its link. Only the code's HMAC is stored; code_attempts counts
-- wrong guesses and stops the code, not the link. NULL on email-change rows.
ALTER TABLE auth_challenges ADD COLUMN code_hmac text;
ALTER TABLE auth_challenges ADD COLUMN code_attempts integer NOT NULL DEFAULT 0;

-- The local mailbox (LOCAL_MAIL_SINK) shows what the mail carried.
ALTER TABLE dev_mail_outbox ADD COLUMN code text;
