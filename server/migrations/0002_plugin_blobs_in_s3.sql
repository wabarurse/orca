delete from plugins;
delete from plugin_blobs;
alter table plugin_blobs drop column tarball;
alter table plugin_blobs rename to plugin_versions;
alter table plugin_versions alter column size type bigint;
alter table plugin_versions add column device_id text not null default '';
alter table plugin_versions add column stamp text not null default '';
alter table plugin_versions add column files jsonb not null default '[]';
create table blobs (sha256 text primary key, size bigint not null, created_at timestamptz not null default now());
