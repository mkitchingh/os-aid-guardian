-- got_mac 0 records a build that never got a Mac, so Guardian can learn which
-- hours GitHub has Macs free. weekly_note is the opt-in Sunday "all good" email.
ALTER TABLE runner_waits ADD COLUMN got_mac INTEGER NOT NULL DEFAULT 1;
ALTER TABLE repos ADD COLUMN weekly_note INTEGER NOT NULL DEFAULT 0;
