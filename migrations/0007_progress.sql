-- Where a build attempt stands, for the person's Guardian page: which attempt,
-- whether it is waiting to retry, and when Guardian tries next.
ALTER TABLE repos ADD COLUMN progress TEXT;
