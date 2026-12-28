-- First-time setup help (see Setup in src/state.ts), for the person's page: JSON, null when off.
ALTER TABLE repos ADD COLUMN setup TEXT;
