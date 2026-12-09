alter table blobs add column object text;
update blobs set object = 'blobs/' || substr(sha256, 1, 2) || '/' || sha256;
alter table blobs alter column object set not null;
alter table blobs add column unused_since timestamptz;
