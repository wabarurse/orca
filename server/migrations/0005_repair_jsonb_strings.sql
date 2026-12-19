update plugin_versions set files = (files #>> '{}')::jsonb where jsonb_typeof(files) = 'string';
update snapshots set payload = (payload #>> '{}')::jsonb where jsonb_typeof(payload) = 'string';
