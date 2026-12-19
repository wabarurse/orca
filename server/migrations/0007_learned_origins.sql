create table server_origins (kind text primary key, origin text not null, seen_at timestamptz not null default now());
alter table oauth_requests add column issuer text not null default '';
alter table oauth_requests add column form_sha256 text;
