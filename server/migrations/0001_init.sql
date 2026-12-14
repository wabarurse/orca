create table devices (id text primary key, name text not null unique, token_sha256 text not null unique, created_at timestamptz not null default now(), last_seen timestamptz, revoked_at timestamptz);
create table pairings (code_sha256 text primary key, device_name text not null, expires_at timestamptz not null);
create table bubbles (id text primary key, name text not null default '', rev bigint not null default 0, purged_rev bigint not null default 0, created_at timestamptz not null default now(), deleted_at timestamptz);
create table items (bubble_id text not null references bubbles(id) on delete cascade, key text not null, stamp text not null, rev bigint not null, deleted boolean not null, hash text not null, body text, size integer not null, device_id text not null, updated_at timestamptz not null default now(), primary key (bubble_id, key));
create index items_rev on items (bubble_id, rev);
create table plugins (name text primary key, hash text not null, stamp text not null, device_id text not null);
create table plugin_blobs (name text not null, hash text not null, tarball bytea not null, size integer not null, created_at timestamptz not null default now(), replaced_at timestamptz, primary key (name, hash));
create table cursors (device_id text not null, scope text not null, rev bigint not null, synced_at timestamptz not null default now(), primary key (device_id, scope));
create table snapshots (id bigserial primary key, taken_at timestamptz not null default now(), reason text not null, payload jsonb not null);
