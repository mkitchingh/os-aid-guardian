-- 1: the installation covers all of the account's repositories. Guardian
-- protects nothing new from it until the person picks their app repos.
ALTER TABLE installations ADD COLUMN all_repos INTEGER;
