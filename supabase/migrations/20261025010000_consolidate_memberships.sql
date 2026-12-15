-- Membership is an account's private relationship metadata. Preserve the
-- deployed REST endpoints, IDs, timestamps and audience policies via a view.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table public.memberships,public.profile_private_settings,public.profiles in share row exclusive mode;
alter table public.profile_private_settings add column membership_links jsonb not null default '{}'::jsonb
 check(jsonb_typeof(membership_links)='object');
insert into public.profile_private_settings(user_id,membership_links)
 select member_id,jsonb_object_agg(creator_id::text,jsonb_build_object('id',id,'created_at',created_at))
 from public.memberships group by member_id
 on conflict(user_id) do update set membership_links=excluded.membership_links;
do $$ begin
 if exists(select 1 from public.memberships m left join public.profile_private_settings s on s.user_id=m.member_id
  where s.user_id is null or (s.membership_links->m.creator_id::text->>'id')::uuid is distinct from m.id
   or (s.membership_links->m.creator_id::text->>'created_at')::timestamptz is distinct from m.created_at)
 or (select count(*) from public.memberships)<>(select count(*) from public.profile_private_settings s cross join lateral jsonb_each(s.membership_links)) then
  raise exception 'Membership preservation mismatch';
 end if;
end $$;

-- The projection exposes only the former relationship fields, never private
-- settings. A creator can see incoming memberships; unrelated users cannot.
create function public.read_membership_links()
returns table(id uuid,creator_id uuid,member_id uuid,created_at timestamptz)
language sql stable security definer set search_path='' as $$
 select (link.value->>'id')::uuid,link.key::uuid,s.user_id,(link.value->>'created_at')::timestamptz
 from public.profile_private_settings s cross join lateral jsonb_each(s.membership_links) link
 where s.user_id=auth.uid() or link.key=auth.uid()::text
  or current_setting('role') not in ('anon','authenticated');
$$;
revoke all on function public.read_membership_links() from public;
grant execute on function public.read_membership_links() to anon,authenticated,service_role;

-- Rebind only policies that depended on the old relation, retaining their exact
-- expressions, roles and restrictive/permissive behavior. Unknown dependencies
-- still make DROP fail atomically; never use CASCADE.
do $$ declare policies jsonb;policy record;ddl text;begin
 select coalesce(jsonb_agg(jsonb_build_object('table',p.polrelid::regclass::text,'name',p.polname,
  'ddl',format('create policy %I on %s as %s for %s to %s%s%s',p.polname,p.polrelid::regclass,
   case when p.polpermissive then 'permissive' else 'restrictive' end,
   case p.polcmd when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update' when 'd' then 'delete' else 'all' end,
   (select string_agg(case when r=0 then 'public' else quote_ident(pg_get_userbyid(r)) end,',') from unnest(p.polroles) r),
   case when p.polqual is null then '' else ' using ('||pg_get_expr(p.polqual,p.polrelid)||')' end,
   case when p.polwithcheck is null then '' else ' with check ('||pg_get_expr(p.polwithcheck,p.polrelid)||')' end))),'[]'::jsonb)
 into policies from pg_policy p where p.polrelid<>'public.memberships'::regclass
 and exists(select 1 from pg_depend d where d.classid='pg_policy'::regclass and d.objid=p.oid and d.refobjid='public.memberships'::regclass);
 for policy in select * from jsonb_to_recordset(policies) as p("table" text,name text,ddl text) loop
  execute format('drop policy %I on %s',policy.name,policy."table");
 end loop;
 drop table public.memberships;
 execute 'create view public.memberships with(security_invoker=true,security_barrier=true) as select * from public.read_membership_links()';
 for ddl in select value->>'ddl' from jsonb_array_elements(policies) loop execute ddl;end loop;
end $$;
revoke all on public.memberships from public,anon,authenticated,service_role;
grant select on public.memberships to anon,authenticated,service_role;
grant insert,delete on public.memberships to authenticated,service_role;

create function public.write_membership_link() returns trigger
language plpgsql security definer set search_path='' as $$
declare target_member uuid;target_creator uuid;begin
 target_member:=case when tg_op='DELETE' then old.member_id else new.member_id end;
 target_creator:=case when tg_op='DELETE' then old.creator_id else new.creator_id end;
 if current_setting('role') in ('anon','authenticated') and (auth.uid() is null or auth.uid() is distinct from target_member) then
  if tg_op='DELETE' then return null;end if;
  raise exception 'Cannot change another membership' using errcode='42501';
 end if;
 if public.is_account_suspended(auth.uid()) then raise exception 'ACCOUNT_SUSPENDED' using errcode='42501';end if;
 if tg_op='DELETE' then
  update public.profile_private_settings set membership_links=membership_links-target_creator::text
  where user_id=target_member and membership_links->target_creator::text->>'id'=old.id::text;
  if not found then return null;end if;
  return old;
 end if;
 if target_member is null or target_creator is null then raise exception 'Missing membership account' using errcode='23502';end if;
 if target_member=target_creator then raise exception 'Cannot join own membership' using errcode='23514';end if;
 perform 1 from public.profiles where id=target_creator for key share;
 if not found then raise exception 'Unknown creator' using errcode='23503';end if;
 new.id:=coalesce(new.id,gen_random_uuid());new.created_at:=coalesce(new.created_at,now());
 -- Serialize duplicate IDs as the former primary key did, including different
 -- members racing to insert a client-supplied ID.
 perform pg_advisory_xact_lock(hashtextextended(new.id::text,250100));
 if exists(select 1 from public.profile_private_settings s cross join lateral jsonb_each(s.membership_links) link where link.value->>'id'=new.id::text) then
  raise exception 'Duplicate membership ID' using errcode='23505';
 end if;
 insert into public.profile_private_settings(user_id) values(target_member) on conflict do nothing;
 update public.profile_private_settings set membership_links=membership_links||jsonb_build_object(target_creator::text,jsonb_build_object('id',new.id,'created_at',new.created_at))
 where user_id=target_member and not(membership_links?target_creator::text);
 if not found then raise exception 'Duplicate membership' using errcode='23505';end if;
 return new;
end $$;
revoke all on function public.write_membership_link() from public,anon,authenticated;
create trigger write_membership_link instead of insert or delete on public.memberships
 for each row execute function public.write_membership_link();
create function public.remove_deleted_membership_creator() returns trigger
language plpgsql security definer set search_path='' as $$ begin
 update public.profile_private_settings set membership_links=membership_links-old.id::text where membership_links?old.id::text;
 return old;
end $$;
revoke all on function public.remove_deleted_membership_creator() from public,anon,authenticated;
create trigger remove_deleted_membership_creator after delete on public.profiles
 for each row execute function public.remove_deleted_membership_creator();

do $$ declare definition text;needle text;begin
 definition:=pg_get_functiondef('public.account_export_tables()'::regprocedure);
 needle:='or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'')';
 if strpos(definition,needle)=0 then raise exception 'Unexpected export source definition';end if;
 execute replace(definition,needle,'or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'',''memberships'')');
 definition:=pg_get_functiondef('public.account_export_rows(uuid,text,integer,timestamptz)'::regprocedure);
 needle:='if p_table=''mentions'' then ordering:=''t.id'';end if;';
 if strpos(definition,needle)=0 then raise exception 'Unexpected export ordering definition';end if;
 execute replace(definition,needle,needle||' if p_table=''memberships'' then ordering:=''t.id'';end if;');
end $$;
notify pgrst,'reload schema';
commit;
