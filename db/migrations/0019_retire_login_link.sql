-- The emailed sign-in link is retired (ADR 0001): a login challenge is
-- redeemed only by its typed code, so it stores no link secret. Email-change
-- challenges keep theirs. Clearing the stored login secrets means a sign-in
-- link mailed before this release has nothing left to match.
ALTER TABLE auth_challenges ALTER COLUMN secret_hmac DROP NOT NULL;
UPDATE auth_challenges SET secret_hmac = NULL WHERE purpose = 'login';

-- The local mailbox (LOCAL_MAIL_SINK): a sign-in mail carries a code and no link.
ALTER TABLE dev_mail_outbox ALTER COLUMN verify_url DROP NOT NULL;
