-- An alert address waiting for the person to click Cloudflare's verification
-- link. It moves to notify_email once Cloudflare says it is verified.
ALTER TABLE repos ADD COLUMN notify_pending TEXT;
