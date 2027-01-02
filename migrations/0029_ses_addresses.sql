-- For sending through Amazon SES instead of Cloudflare. SES can email any
-- address, so Guardian confirms addresses itself with a link in its own email.
-- confirmed_at is when the person pressed the button, or NULL while waiting.
-- asked_at is when the last confirmation email went out.
CREATE TABLE email_addresses (
  email TEXT PRIMARY KEY,
  confirmed_at INTEGER,
  asked_at INTEGER NOT NULL
);

-- Addresses Amazon SES stopped sending to, read from its suppression list.
-- Guardian doesn't send to them, so a bounce doesn't repeat.
CREATE TABLE email_suppressed (
  email TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
);
