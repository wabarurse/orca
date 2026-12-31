create table plugin_deletions (name text primary key, hash text not null, stamp text not null, device_id text not null, deleted_at timestamptz not null default now());
alter table bubbles add column deleted_stamp text;
update bubbles set deleted_stamp = lpad((extract(epoch from deleted_at) * 1000)::bigint::text, 13, '0') || ':000000:d-00000000' where deleted_at is not null;
