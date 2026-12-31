create table plugin_deletions (name text primary key, hash text not null, stamp text not null, device_id text not null, deleted_at timestamptz not null default now());
