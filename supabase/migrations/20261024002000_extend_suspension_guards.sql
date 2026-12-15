begin;
set local lock_timeout='3s';
-- The original one-time installation predates communities, scheduled posts and
-- watch history. Cover all current tables, including SECURITY DEFINER writes.
do $$ declare t record; begin
 for t in select c.oid,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind in ('r','p')
 loop
  if not exists(select 1 from pg_trigger where tgrelid=t.oid and tgname='security_suspended_write' and not tgisinternal) then
   execute format('create trigger security_suspended_write before insert or update or delete or truncate on public.%I for each statement execute function limenote_security.guard_suspended_write()',t.relname);
  end if;
 end loop;
end $$;
commit;
