-- Where to send alerts for a repo. Must be a verified destination address in
-- the Cloudflare account while Guardian runs on the Workers free plan.
ALTER TABLE repos ADD COLUMN notify_email TEXT;
