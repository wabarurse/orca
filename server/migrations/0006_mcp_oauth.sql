create table oauth_clients (id text primary key, name text not null, redirect_uris text not null, secret_sha256 text, manual boolean not null default false, created_at timestamptz not null default now(), last_used timestamptz, approved_at timestamptz, revoked_at timestamptz);
create table oauth_requests (id_sha256 text primary key, client_id text not null references oauth_clients(id) on delete cascade, redirect_uri text not null, code_challenge text not null, state text not null, expires_at timestamptz not null);
create table oauth_codes (code_sha256 text primary key, client_id text not null references oauth_clients(id) on delete cascade, grant_id text not null, redirect_uri text not null, code_challenge text not null, expires_at timestamptz not null, used_at timestamptz);
create table oauth_tokens (token_sha256 text primary key, kind text not null check (kind in ('access', 'refresh')), client_id text not null references oauth_clients(id) on delete cascade, grant_id text not null, expires_at timestamptz not null, created_at timestamptz not null default now(), revoked_at timestamptz, rotated_at timestamptz);
create index oauth_tokens_grant on oauth_tokens (grant_id);
create table server_meta (key text primary key, value text not null);
insert into server_meta (key, value) values ('server_id', 's-' || replace(gen_random_uuid()::text, '-', ''));
