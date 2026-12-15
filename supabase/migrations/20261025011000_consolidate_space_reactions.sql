-- Reuse the existing private account store for short-lived reaction events.
-- Anonymous listeners still receive only emoji/ID/time from get_space_state.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table public.space_reactions,public.profile_private_settings,public.spaces in share row exclusive mode;
alter table public.profile_private_settings add column space_reaction_events jsonb not null default '{}'::jsonb
 check(jsonb_typeof(space_reaction_events)='object');
insert into public.profile_private_settings(user_id,space_reaction_events)
 select user_id,jsonb_object_agg(id::text,jsonb_build_object('space_id',space_id,'emoji',emoji,'created_at',created_at))
 from public.space_reactions group by user_id
 on conflict(user_id) do update set space_reaction_events=excluded.space_reaction_events;
do $$ begin
 if exists(select 1 from public.space_reactions r left join public.profile_private_settings s using(user_id)
  where s.user_id is null or not(s.space_reaction_events?r.id::text)
  or s.space_reaction_events->r.id::text->>'space_id' is distinct from r.space_id
  or s.space_reaction_events->r.id::text->>'emoji' is distinct from r.emoji
  or (s.space_reaction_events->r.id::text->>'created_at')::timestamptz is distinct from r.created_at)
 or (select count(*) from public.space_reactions)<>(select count(*) from public.profile_private_settings s cross join lateral jsonb_each(s.space_reaction_events)) then
  raise exception 'Space reaction preservation mismatch';
 end if;
end $$;
drop table public.space_reactions;
create view public.space_reactions with(security_invoker=true) as
 select event.key::uuid as id,event.value->>'space_id' as space_id,s.user_id,
 event.value->>'emoji' as emoji,(event.value->>'created_at')::timestamptz as created_at
 from public.profile_private_settings s cross join lateral jsonb_each(s.space_reaction_events) event;
revoke all on public.space_reactions from public,anon,authenticated,service_role;
grant select,insert,delete on public.space_reactions to service_role;
create function public.write_space_reaction_event() returns trigger
language plpgsql set search_path='' as $$ begin
 if public.is_account_suspended(auth.uid()) then raise exception 'ACCOUNT_SUSPENDED' using errcode='42501';end if;
 if tg_op='DELETE' then
  update public.profile_private_settings set space_reaction_events=space_reaction_events-old.id::text where user_id=old.user_id;
  return old;
 end if;
 if new.user_id is null or new.space_id is null or new.emoji is null then raise exception 'Missing reaction field' using errcode='23502';end if;
 if new.emoji not in ('❤️','👏','😂','🎉','👍','🔥','😲','😢','💜','💯','✊','👎','👋','✋') then
  raise exception 'Invalid reaction emoji' using errcode='23514';
 end if;
 perform 1 from public.spaces where id=new.space_id for key share;
 if not found then raise exception 'Unknown space' using errcode='23503';end if;
 new.id:=coalesce(new.id,gen_random_uuid());new.created_at:=coalesce(new.created_at,now());
 perform pg_advisory_xact_lock(hashtextextended(new.id::text,250110));
 if exists(select 1 from public.profile_private_settings where space_reaction_events?new.id::text) then
  raise exception 'Duplicate space reaction ID' using errcode='23505';
 end if;
 insert into public.profile_private_settings(user_id) values(new.user_id) on conflict do nothing;
 update public.profile_private_settings set space_reaction_events=space_reaction_events||jsonb_build_object(new.id::text,jsonb_build_object('space_id',new.space_id,'emoji',new.emoji,'created_at',new.created_at)) where user_id=new.user_id;
 return new;
end $$;
revoke all on function public.write_space_reaction_event() from public,anon,authenticated;
create trigger write_space_reaction_event instead of insert or delete on public.space_reactions
 for each row execute function public.write_space_reaction_event();
create function public.remove_deleted_space_reactions() returns trigger
language plpgsql security definer set search_path='' as $$ begin
 update public.profile_private_settings s set space_reaction_events=coalesce((select jsonb_object_agg(event.key,event.value)
  from jsonb_each(s.space_reaction_events) event where event.value->>'space_id'<>old.id),'{}'::jsonb)
 where exists(select 1 from jsonb_each(s.space_reaction_events) event where event.value->>'space_id'=old.id);
 return old;
end $$;
revoke all on function public.remove_deleted_space_reactions() from public,anon,authenticated;
create trigger remove_deleted_space_reactions after delete on public.spaces
 for each row execute function public.remove_deleted_space_reactions();

-- Prevent the former per-user rate check racing across simultaneous RPCs.
do $$ declare definition text;needle text;begin
 definition:=pg_get_functiondef('public.react_live_space(text,text)'::regprocedure);
 needle:='if exists(select 1 from space_reactions';
 if strpos(definition,needle)=0 then raise exception 'Unexpected reaction RPC definition';end if;
 execute replace(definition,needle,'perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text||p_space_id,250111)); '||needle);
 definition:=pg_get_functiondef('public.account_export_tables()'::regprocedure);
 needle:='or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'',''memberships'')';
 if strpos(definition,needle)=0 then raise exception 'Unexpected export source definition';end if;
 execute replace(definition,needle,'or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'',''memberships'',''space_reactions'')');
 definition:=pg_get_functiondef('public.account_export_rows(uuid,text,integer,timestamptz)'::regprocedure);
 needle:='if p_table=''memberships'' then ordering:=''t.id'';end if;';
 if strpos(definition,needle)=0 then raise exception 'Unexpected export ordering definition';end if;
 execute replace(definition,needle,needle||' if p_table=''space_reactions'' then ordering:=''t.id'';end if;');
end $$;
notify pgrst,'reload schema';
commit;
