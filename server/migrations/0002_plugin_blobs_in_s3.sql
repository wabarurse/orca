do $$
begin
  if exists (select 1 from plugin_blobs) or exists (select 1 from plugins) then
    raise exception 'plugin bundles stored in Postgres (tarball bytea) cannot be converted automatically: this migration would drop them. Back up plugin_blobs if you need the bytes, run "delete from plugins; delete from plugin_blobs;" yourself once every device has the plugin installed (the next orca sync uploads it again as files), then start the server again';
  end if;
end $$;
delete from plugins;
delete from plugin_blobs;
alter table plugin_blobs drop column tarball;
alter table plugin_blobs rename to plugin_versions;
alter table plugin_versions alter column size type bigint;
alter table plugin_versions add column device_id text not null default '';
alter table plugin_versions add column stamp text not null default '';
alter table plugin_versions add column files jsonb not null default '[]';
create table blobs (sha256 text primary key, size bigint not null, created_at timestamptz not null default now());
