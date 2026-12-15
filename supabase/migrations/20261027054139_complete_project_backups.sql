begin;
-- One MVCC statement snapshot: all owners, including private and auth records.
-- No public API access to this export; only the existing backup worker can call it.
create or replace function public.project_backup_snapshot() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare relation record; tables jsonb:='[]'; rows jsonb; definition jsonb;
begin
 for relation in
  select n.nspname,c.relname from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','auth','storage','supabase_migrations') and c.relkind in ('r','p') and not c.relispartition
  order by n.nspname,c.relname
 loop
  execute format('select coalesce(jsonb_agg(to_jsonb(t)),''[]''::jsonb) from %I.%I t',relation.nspname,relation.relname) into rows;
  tables:=tables||jsonb_build_array(jsonb_build_object('schema',relation.nspname,'name',relation.relname,'rows',rows,'count',jsonb_array_length(rows)));
 end loop;
 select jsonb_build_object(
  'columns',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from information_schema.columns t where table_schema in ('public','auth','storage')),
  'constraints',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'table',c.relname,'name',k.conname,'definition',pg_get_constraintdef(k.oid))),'[]') from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid=k.conrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth','storage')),
  'indexes',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from pg_catalog.pg_indexes t where schemaname in ('public','auth','storage')),
  'policies',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from pg_catalog.pg_policies t where schemaname in ('public','auth','storage')),
  'views',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from pg_catalog.pg_views t where schemaname='public'),
  'functions',(select coalesce(jsonb_agg(jsonb_build_object('name',p.proname,'definition',pg_get_functiondef(p.oid))),'[]') from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind in ('f','p')),
  'triggers',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'table',c.relname,'definition',pg_get_triggerdef(t.oid))),'[]') from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid=t.tgrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace where not t.tgisinternal and n.nspname in ('public','auth','storage')),
  'types',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',t.typname,'label',e.enumlabel,'order',e.enumsortorder)),'[]') from pg_catalog.pg_enum e join pg_catalog.pg_type t on t.oid=e.enumtypid join pg_catalog.pg_namespace n on n.oid=t.typnamespace where n.nspname in ('public','auth','storage')),
  'sequences',(select coalesce(jsonb_agg(to_jsonb(s)),'[]') from pg_catalog.pg_sequences s where schemaname in ('public','auth','storage')),
  'grants',(select coalesce(jsonb_agg(to_jsonb(g)),'[]') from information_schema.table_privileges g where table_schema in ('public','auth','storage')),
  'rls',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'table',c.relname,'enabled',c.relrowsecurity,'forced',c.relforcerowsecurity)),'[]') from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth','storage') and c.relkind in ('r','p')),
  'extensions',(select coalesce(jsonb_agg(jsonb_build_object('name',extname,'version',extversion)),'[]') from pg_catalog.pg_extension),
  'jobs',(select coalesce(jsonb_agg(to_jsonb(j)),'[]') from cron.job j)
 ) into definition;
 return jsonb_build_object('format','limenote-project-backup-v1','capturedAt',statement_timestamp(),'database',current_database(),'tables',tables,'schema',definition);
end $$;
revoke all on function public.project_backup_snapshot() from public,anon,authenticated;
grant execute on function public.project_backup_snapshot() to service_role;
notify pgrst,'reload schema';
commit;
