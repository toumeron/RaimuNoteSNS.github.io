-- Account-owned records share the existing private account store; managed
-- reference content shares the existing hashtag catalog. Public REST views
-- retain their column types, grants, validation and activity triggers.
begin;
set local lock_timeout='5s';
set local statement_timeout='120s';
do $$ begin
 if (select count(*) from pg_tables where schemaname='public')<>31 then
  raise exception 'Expected 31 physical public tables before consolidation';
 end if;
end $$;

-- Lock only relations actually altered/dropped. Referenced parents need only
-- the normal CREATE TRIGGER lock, which permits reads (including auth.users).
-- NOWAIT aborts a busy attempt rather than waiting in a lock cycle.
do $$ declare relation record;targets oid[];begin
 select array_agg(c.oid) into targets from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname='public' and c.relname=any(array['profile_private_settings','reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state']);
 for relation in select c.oid::regclass as name,case when c.oid=any(targets) then 'access exclusive' else 'share row exclusive' end as mode
 from pg_class c where c.oid=any(targets) or c.oid in(select confrelid from pg_constraint where conrelid=any(targets) and contype='f') order by c.oid loop
  execute format('lock table %s in %s mode nowait',relation.name,relation.mode);
 end loop;
end $$;

do $$ begin
 if not exists(select 1 from pg_roles where rolname='limenote_collection_api') then
  create role limenote_collection_api nologin inherit nobypassrls;
 end if;
end $$;
grant authenticated to limenote_collection_api;
-- Supabase's postgres is not a superuser; ownership transfer requires SET ROLE.
grant limenote_collection_api to postgres;
grant usage on schema public,auth,limenote_security to limenote_collection_api;
grant create on schema public to limenote_collection_api;
grant usage on schema limenote_security to service_role;

-- The hidden column includes push keys and review reaction identities. Do not
-- inherit the previous table-wide client SELECT grant for this new storage.
do $$ declare names text;begin
 select string_agg(quote_ident(attname),',') into names from pg_attribute
 where attrelid='public.profile_private_settings'::regclass and attnum>0 and not attisdropped;
 revoke select on public.profile_private_settings from authenticated;
 execute 'grant select('||names||') on public.profile_private_settings to authenticated';
end $$;
alter table public.profile_private_settings add column account_records jsonb not null default '{}'::jsonb
 check(jsonb_typeof(account_records)='object');
grant select(user_id,account_records),insert(user_id,account_records),update(account_records)
 on public.profile_private_settings to limenote_collection_api;
create policy collection_api_read on public.profile_private_settings for select to limenote_collection_api using(true);
create policy collection_api_insert on public.profile_private_settings for insert to limenote_collection_api with check(true);
create policy collection_api_update on public.profile_private_settings for update to limenote_collection_api using(true) with check(true);

-- Capture schema contracts, not application data, into a fixed allowlist.
-- All data copies, equality checks and old table removal are one transaction.
do $migration$
declare names text[]:=array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state'];
 name text;t oid;c record;spec jsonb;specs jsonb:='{}';cols jsonb;keys text[];owner_col text;store text;
 policies jsonb;checks jsonb;uniques jsonb;partial_uniques jsonb;fks jsonb;triggers jsonb;grants jsonb;column_grants jsonb;
 expressions text;permissive text;restrictive text;policy record;operation text;role_condition text;expr text;
 definition text;dependents jsonb:='[]';saved_functions jsonb:='[]';item jsonb;view_columns text;
 before_count bigint;after_count bigint;source_data jsonb;dest_data jsonb;read_expr text;
begin
 foreach name in array names loop execute format('lock table public.%I in share row exclusive mode',name);end loop;
 lock table public.profile_private_settings in share row exclusive mode;
 foreach name in array names loop
  t:=to_regclass('public.'||name);
  select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'notnull',a.attnotnull,'default',pg_get_expr(d.adbin,d.adrelid)) order by a.attnum)
  into cols from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
  where a.attrelid=t and a.attnum>0 and not a.attisdropped;
  select array_agg(a.attname order by k.n) into keys from pg_constraint con
  cross join lateral unnest(con.conkey) with ordinality k(num,n)
  join pg_attribute a on a.attrelid=t and a.attnum=k.num where con.conrelid=t and con.contype='p';
  if keys is null then raise exception 'Missing primary key for %',name;end if;
  select coalesce(jsonb_agg(pg_get_expr(conbin,conrelid)),'[]') into checks from pg_constraint where conrelid=t and contype='c';
  select coalesce(jsonb_agg(to_jsonb(u.cols)),'[]') into uniques from (
   select array_agg(a.attname order by k.n) cols from pg_constraint con
   cross join lateral unnest(con.conkey) with ordinality k(num,n)
   join pg_attribute a on a.attrelid=t and a.attnum=k.num where con.conrelid=t and con.contype in('p','u') group by con.oid) u;
  select coalesce(jsonb_agg(jsonb_build_object('column',a.attname,'target',format('%I.%I',pn.nspname,parent.relname),'target_column',b.attname,'delete',con.confdeltype)),'[]') into fks
  from pg_constraint con join pg_attribute a on a.attrelid=t and a.attnum=con.conkey[1]
  join pg_attribute b on b.attrelid=con.confrelid and b.attnum=con.confkey[1]
  join pg_class parent on parent.oid=con.confrelid join pg_namespace pn on pn.oid=parent.relnamespace
  where con.conrelid=t and con.contype='f' and cardinality(con.conkey)=1;
  if exists(select 1 from pg_constraint where conrelid=t and contype='f' and cardinality(conkey)<>1) then raise exception 'Unsupported composite foreign key on %',name;end if;
  if exists(select 1 from pg_constraint where conrelid=t and contype='f' and (confupdtype not in('a','r') or condeferrable)) then raise exception 'Unsupported foreign key timing/update action on %',name;end if;
  -- Partial/expression uniqueness must not silently disappear.
  if exists(select 1 from pg_index i where i.indrelid=t and i.indisunique and i.indexprs is not null) then raise exception 'Unsupported expression unique index on %',name;end if;
  select coalesce(jsonb_agg(jsonb_build_object('columns',u.cols,'predicate',u.predicate)),'[]') into partial_uniques from (
   select array_agg(a.attname order by k.n) cols,pg_get_expr(i.indpred,i.indrelid) predicate from pg_index i
   cross join lateral unnest(i.indkey) with ordinality k(num,n) join pg_attribute a on a.attrelid=t and a.attnum=k.num
   where i.indrelid=t and i.indisunique and i.indpred is not null and k.n<=i.indnkeyatts group by i.indexrelid,i.indpred,i.indrelid)u;
  select coalesce(jsonb_agg(jsonb_build_object('name',tgname,'sql',pg_get_triggerdef(oid),'before',(tgtype&2)<>0,'row',(tgtype&1)<>0)),'[]') into triggers
  from pg_trigger where tgrelid=t and not tgisinternal;
  select coalesce(jsonb_agg(to_jsonb(p)),'[]') into policies from (select pp.policyname,pp.permissive,pp.roles,pp.cmd,pp.qual,pp.with_check from pg_policies pp where pp.schemaname='public' and pp.tablename=name)p;
  select coalesce(jsonb_agg(to_jsonb(g)),'[]') into grants from (select grantee,privilege_type from information_schema.role_table_grants where table_schema='public' and table_name=name and grantee in('anon','authenticated','service_role'))g;
  select coalesce(jsonb_agg(to_jsonb(g)),'[]') into column_grants from (select grantee,privilege_type,column_name from information_schema.role_column_grants where table_schema='public' and table_name=name and grantee in('anon','authenticated','service_role'))g;
  owner_col:=case name when 'account_reviews' then 'author_id' when 'user_lists' then 'owner_id' else 'user_id' end;
  store:=case when name in('hashtags','custom_emojis','news_summaries','news_generation_state') then 'catalog' else 'account' end;
  spec:=jsonb_build_object('columns',cols,'keys',keys,'checks',checks,'uniques',uniques,'partial_uniques',partial_uniques,'fks',fks,'triggers',triggers,'grants',grants,'column_grants',column_grants,'owner',owner_col,'store',store);
  -- Preserve permissive OR / restrictive AND for each original client role.
  foreach operation in array array['SELECT','INSERT','UPDATE','DELETE'] loop
   permissive:='false';restrictive:='true';
   for policy in select * from jsonb_to_recordset(policies) as p(policyname text,permissive text,roles text[],cmd text,qual text,with_check text) where p.cmd in(operation,'ALL') loop
    role_condition:=case when 'public'=any(policy.roles) then 'true' else format('current_setting(''role'')=any(%L::text[])',policy.roles) end;
    expr:=case when operation='INSERT' then coalesce(policy.with_check,policy.qual,'true') else coalesce(policy.qual,'true') end;
    if policy.permissive='PERMISSIVE' then permissive:=permissive||' or ('||role_condition||' and ('||expr||'))';
    else restrictive:=restrictive||' and (not ('||role_condition||') or ('||expr||'))';end if;
   end loop;
   spec:=spec||jsonb_build_object(lower(operation),'('||permissive||') and ('||restrictive||')');
  end loop;
  -- UPDATE checks can differ from its USING predicate.
  permissive:='false';restrictive:='true';
  for policy in select * from jsonb_to_recordset(policies) as p(policyname text,permissive text,roles text[],cmd text,qual text,with_check text) where p.cmd in('UPDATE','ALL') loop
   role_condition:=case when 'public'=any(policy.roles) then 'true' else format('current_setting(''role'')=any(%L::text[])',policy.roles) end;
   expr:=coalesce(policy.with_check,policy.qual,'true');
   if policy.permissive='PERMISSIVE' then permissive:=permissive||' or ('||role_condition||' and ('||expr||'))';
   else restrictive:=restrictive||' and (not ('||role_condition||') or ('||expr||'))';end if;
  end loop;
  spec:=spec||jsonb_build_object('update_check','('||permissive||') and ('||restrictive||')');
  specs:=specs||jsonb_build_object(name,spec);
  -- The sole known external view dependency is rebound after conversion.
  for c in select distinct v.oid,v.relname from pg_depend d join pg_rewrite r on d.classid='pg_rewrite'::regclass and r.oid=d.objid join pg_class v on v.oid=r.ev_class where d.refobjid=t and v.oid<>t loop
   if c.relname<>'trending_hashtags' then raise exception 'Unknown dependent view: %',c.relname;end if;
   dependents:=dependents||jsonb_build_array(jsonb_build_object('name',c.relname,'sql',pg_get_viewdef(c.oid)));
  end loop;
  for c in select distinct p.oid,p.oid::regprocedure::text signature,p.proname from pg_depend d join pg_proc p on d.classid='pg_proc'::regclass and p.oid=d.objid join pg_type typ on d.refobjid=typ.oid where typ.typrelid=t loop
   if c.proname<>'my_community_memberships' then raise exception 'Unknown row type dependency: %',c.signature;end if;
   saved_functions:=saved_functions||jsonb_build_array(jsonb_build_object('signature',c.signature,'sql',pg_get_functiondef(c.oid)));
  end loop;
 end loop;
 execute format('create function public.account_record_spec(kind text) returns jsonb language sql immutable set search_path='''' as %L',format('select %L::jsonb -> kind',specs::text));
 revoke all on function public.account_record_spec(text) from public;
 grant execute on function public.account_record_spec(text) to anon,authenticated,service_role,limenote_collection_api;

 -- Extend/rename an existing public dictionary; no extra physical table.
 alter table public.hashtags rename to content_catalog;
 alter table public.content_catalog alter column tag drop not null;
 alter table public.content_catalog add column record_kind text not null default 'hashtags',add column record_key text,add column record_data jsonb;
 update public.content_catalog set record_key=jsonb_build_array(id)::text,record_data=jsonb_build_object('id',id,'tag',tag,'created_at',created_at);
 alter table public.content_catalog alter column record_key set not null,alter column record_data set not null;
 alter table public.content_catalog add constraint content_catalog_kind check(record_kind in('hashtags','custom_emojis','news_summaries','news_generation_state')),
 add constraint content_catalog_document check(jsonb_typeof(record_data)='object'),add constraint content_catalog_key unique(record_kind,record_key);
 for c in select tgname from pg_trigger where tgrelid='public.content_catalog'::regclass and not tgisinternal loop execute format('drop trigger %I on public.content_catalog',c.tgname);end loop;
 for c in select polname from pg_policy where polrelid='public.content_catalog'::regclass loop execute format('drop policy %I on public.content_catalog',c.polname);end loop;
 revoke all on public.content_catalog from public,anon,authenticated;
 grant all on public.content_catalog to limenote_collection_api,service_role;
 create policy collection_catalog_api on public.content_catalog to limenote_collection_api using(true) with check(true);
 -- Retain the existing trending view's FK-free dictionary join without
 -- replacing/locking that view. Other catalog types and payloads stay hidden.
 grant select(id,tag) on public.content_catalog to anon,authenticated;
 create policy catalog_public_tags on public.content_catalog for select to anon,authenticated using(record_kind='hashtags');

 foreach name in array names loop
  if name='hashtags' then continue;end if;
  spec:=specs->name;
  select 'jsonb_build_array('||string_agg(format('r.%I',v),',')||')::text' into expressions from jsonb_array_elements_text(spec->'keys')v;
  if spec->>'store'='catalog' then
   execute format('insert into public.content_catalog(record_kind,record_key,record_data) select %L,%s,to_jsonb(r) from public.%I r',name,expressions,name);
   execute format('select exists((select to_jsonb(r) from public.%I r except all select record_data from public.content_catalog where record_kind=%L) union all (select record_data from public.content_catalog where record_kind=%L except all select to_jsonb(r) from public.%I r))',name,name,name,name) into c;
  else
   execute format('insert into public.profile_private_settings(user_id,account_records) select %I,jsonb_build_object(%L,jsonb_object_agg(%s,to_jsonb(r))) from public.%I r group by %I on conflict(user_id) do update set account_records=public.profile_private_settings.account_records||excluded.account_records',spec->>'owner',name,expressions,name,spec->>'owner');
   execute format('select exists((select to_jsonb(r) from public.%I r except all select entry.value from public.profile_private_settings s cross join lateral jsonb_each(coalesce(s.account_records->%L,''{}'')) entry) union all (select entry.value from public.profile_private_settings s cross join lateral jsonb_each(coalesce(s.account_records->%L,''{}'')) entry except all select to_jsonb(r) from public.%I r))',name,name,name,name) into c;
  end if;
  if c.exists then raise exception 'Exact record preservation mismatch: %',name;end if;
 end loop;
 -- Recreate type-dependent functions after the compatibility row types exist.
 for item in select * from jsonb_array_elements(saved_functions) loop execute 'drop function '||(item->>'signature');end loop;
 -- The old trending view points at the renamed base. Replace it after all views exist.
 foreach name in array names loop
  if name<>'hashtags' then execute format('drop table public.%I',name);end if;
 end loop;
 -- Stubs establish typed row projections; read helpers are installed below.
 foreach name in array names loop
  spec:=specs->name;
  select string_agg(format('null::%s as %I',v->>'type',v->>'name'),',' order by n) into view_columns from jsonb_array_elements(spec->'columns') with ordinality a(v,n);
  execute format('create view public.%I with(security_invoker=true) as select %s where false',name,view_columns);
 end loop;
 for item in select * from jsonb_array_elements(saved_functions) loop
  execute item->>'sql';execute 'revoke all on function '||(item->>'signature')||' from public,anon';execute 'grant execute on function '||(item->>'signature')||' to authenticated';
 end loop;
end $migration$;

create function limenote_security.raw_account_records(kind text) returns setof jsonb
language plpgsql stable set search_path='' as $$
declare spec jsonb:=public.account_record_spec(kind);begin
 if spec is null then raise exception 'Unsupported record collection';end if;
 if spec->>'store'='catalog' then return query select record_data from public.content_catalog where record_kind=kind;
 else return query select entry.value from public.profile_private_settings s cross join lateral jsonb_each(coalesce(s.account_records->kind,'{}')) entry;end if;
end $$;
revoke all on function limenote_security.raw_account_records(text) from public,anon,authenticated;
grant execute on function limenote_security.raw_account_records(text) to service_role,limenote_collection_api;

-- The NOLOGIN owner inherits client RLS on posts/profiles. It can read only the
-- hidden storage column additionally, never bypassing nested audience policies.
create function public.read_visible_account_records(kind text) returns setof jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,pg_temp as $$
declare spec jsonb:=public.account_record_spec(kind);types text;allowed_columns text[];all_columns boolean;begin
 if spec is null then raise exception 'Unsupported record collection';end if;
 -- The callable helper must not bypass the logical table's SELECT grant.
 select exists(select 1 from jsonb_array_elements(spec->'grants') g
  where g->>'grantee'=current_setting('role') and g->>'privilege_type'='SELECT') into all_columns;
 select array_agg(g->>'column_name') into allowed_columns from jsonb_array_elements(spec->'column_grants') g
  where g->>'grantee'=current_setting('role') and g->>'privilege_type'='SELECT';
 if not all_columns and allowed_columns is null then return;end if;
 select string_agg(format('%I %s',v->>'name',v->>'type'),',') into types from jsonb_array_elements(spec->'columns')v;
 return query execute format('select case when $3 then doc else (select coalesce(jsonb_object_agg(e.key,e.value),''{}''::jsonb) from jsonb_each(doc) e where e.key=any($2)) end from limenote_security.raw_account_records($1) doc cross join lateral jsonb_to_record(doc) as %I(%s) where %s',kind,types,spec->>'select') using kind,allowed_columns,all_columns;
end $$;
alter function public.read_visible_account_records(text) owner to limenote_collection_api;
revoke all on function public.read_visible_account_records(text) from public;
grant execute on function public.read_visible_account_records(text) to anon,authenticated,service_role;

-- Preserve PostgreSQL SECURITY DEFINER callers' former RLS bypass. The caller
-- identity is read here before entering any definer function, never an argument.
create function public.read_account_records(kind text) returns setof jsonb
language plpgsql stable set search_path='' as $$ begin
 if current_user in('anon','authenticated') then return query select * from public.read_visible_account_records(kind);
 else return query select * from limenote_security.raw_account_records(kind);end if;
end $$;
revoke all on function public.read_account_records(text) from public;
grant execute on function public.read_account_records(text) to anon,authenticated,service_role,limenote_collection_api;

create function public.guard_account_record() returns trigger
language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare spec jsonb:=public.account_record_spec(tg_table_name);doc jsonb;predicate text;allowed boolean;begin
 perform pg_advisory_xact_lock(hashtextextended(tg_table_name,250200));
 if public.is_account_suspended(auth.uid()) then raise exception 'ACCOUNT_SUSPENDED' using errcode='42501';end if;
 if current_user in('anon','authenticated') then
  doc:=case when tg_op='INSERT' then to_jsonb(new) else to_jsonb(old) end;
  predicate:=spec->>lower(tg_op);
  execute format('select (%s) from jsonb_populate_record(null::public.%I,$1) as %I',predicate,tg_table_name,tg_table_name) into allowed using doc;
  if allowed is distinct from true then
   if tg_op in('DELETE','UPDATE') then return null;end if;
   raise exception 'Record ownership or audience denied' using errcode='42501';
  end if;
 end if;
 if tg_op='DELETE' then return old;else return new;end if;
end $$;
revoke all on function public.guard_account_record() from public,anon,authenticated;

create function public.check_account_record() returns trigger
language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare spec jsonb:=public.account_record_spec(tg_table_name);doc jsonb:=to_jsonb(new);c jsonb;allowed boolean;predicate text;begin
 if tg_op='UPDATE' and current_user in('anon','authenticated') then
  execute format('select (%s) from jsonb_populate_record(null::public.%I,$1) as %I',spec->>'update_check',tg_table_name,tg_table_name) into allowed using doc;
  if allowed is distinct from true then raise exception 'Record ownership or audience denied' using errcode='42501';end if;
 end if;
 for c in select * from jsonb_array_elements(spec->'columns') loop
  if (c->>'notnull')::boolean and (doc->(c->>'name') is null or doc->(c->>'name')='null'::jsonb) then raise exception 'Missing record field: %',c->>'name' using errcode='23502';end if;
 end loop;
 for predicate in select * from jsonb_array_elements_text(spec->'checks') loop
  execute format('select (%s) from jsonb_populate_record(null::public.%I,$1) as %I',predicate,tg_table_name,tg_table_name) into allowed using doc;
  if allowed=false then raise exception 'Invalid record content' using errcode='23514';end if;
 end loop;
 return new;
end $$;
revoke all on function public.check_account_record() from public,anon,authenticated;

-- Native FK checks ignore parent RLS and lock the referenced row. Keep that
-- behavior in a trigger-only definer, after client ownership/audience checks.
create function limenote_security.check_account_record_foreign_keys() returns trigger
language plpgsql security definer set search_path='' as $$
declare spec jsonb:=public.account_record_spec(tg_table_name);doc jsonb:=to_jsonb(new);fk jsonb;found_parent boolean;begin
 for fk in select * from jsonb_array_elements(spec->'fks') loop
  if doc->(fk->>'column') is null or doc->(fk->>'column')='null'::jsonb then continue;end if;
  execute format('select true from %s where %I::text=$1 for key share',fk->>'target',fk->>'target_column') into found_parent using doc->>(fk->>'column');
  if found_parent is distinct from true then raise exception 'Unknown referenced record' using errcode='23503';end if;
 end loop;
 return new;
end $$;
revoke all on function limenote_security.check_account_record_foreign_keys() from public,anon,authenticated;

create function limenote_security.account_record_key(kind text,doc jsonb) returns text
language sql immutable set search_path='' as $$
 select jsonb_agg(doc->field order by n)::text from jsonb_array_elements_text(public.account_record_spec(kind)->'keys') with ordinality a(field,n)
$$;
revoke all on function limenote_security.account_record_key(text,jsonb) from public,anon,authenticated;
grant execute on function limenote_security.account_record_key(text,jsonb) to service_role,limenote_collection_api;

create function public.store_account_record() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare kind text:=tg_table_name;spec jsonb:=public.account_record_spec(kind);doc jsonb;prior jsonb;stored jsonb;key text;old_key text;owner_id uuid;old_owner uuid;unique_cols jsonb;partial_unique jsonb;predicate text;duplicate boolean;applies boolean;begin
 perform pg_advisory_xact_lock(hashtextextended(kind,250200));
 doc:=case when tg_op='DELETE' then to_jsonb(old) else to_jsonb(new) end;
 key:=limenote_security.account_record_key(kind,doc);
 if tg_op<>'INSERT' then
  prior:=to_jsonb(old);old_key:=limenote_security.account_record_key(kind,prior);
  select value into stored from limenote_security.raw_account_records(kind) value where limenote_security.account_record_key(kind,value)=old_key;
  if stored is null then return null;end if;
  if stored is distinct from prior then raise exception 'Record changed; retry the operation' using errcode='40001';end if;
 end if;
 if tg_op<>'DELETE' then
  for unique_cols in select * from jsonb_array_elements(spec->'uniques') loop
   select string_agg(format('r.%I is not null and r.%I=n.%I',field,field,field),' and ') into predicate from jsonb_array_elements_text(unique_cols) field;
   execute format('select exists(select 1 from limenote_security.raw_account_records($2) value cross join lateral jsonb_populate_record(null::public.%I,value) r cross join lateral jsonb_populate_record(null::public.%I,$1) n where (%s) and ($3 is null or limenote_security.account_record_key($2,value)<>$3))',kind,kind,predicate) into duplicate using doc,kind,old_key;
   if duplicate then raise exception 'Duplicate record' using errcode='23505';end if;
  end loop;
  for partial_unique in select * from jsonb_array_elements(spec->'partial_uniques') loop
   execute format('select (%s) from jsonb_populate_record(null::public.%I,$1) r',partial_unique->>'predicate',kind) into applies using doc;
   if applies is distinct from true then continue;end if;
   select string_agg(format('r.%I is not null and r.%I=n.%I',field,field,field),' and ') into predicate from jsonb_array_elements_text(partial_unique->'columns')field;
   execute format('select exists(select 1 from limenote_security.raw_account_records($2) value cross join lateral jsonb_populate_record(null::public.%I,value) r where exists(select 1 from jsonb_populate_record(null::public.%I,$1) n where %s) and (%s) and ($3 is null or limenote_security.account_record_key($2,value)<>$3))',kind,kind,predicate,partial_unique->>'predicate') into duplicate using doc,kind,old_key;
   if duplicate then raise exception 'Duplicate partial record key' using errcode='23505';end if;
  end loop;
 end if;
 if spec->>'store'='catalog' then
  if tg_op='DELETE' then delete from public.content_catalog where record_kind=kind and record_key=old_key;
  elsif tg_op='INSERT' then insert into public.content_catalog(id,record_kind,record_key,record_data,tag) values(case when kind='hashtags' then (doc->>'id')::uuid else gen_random_uuid() end,kind,key,doc,case when kind='hashtags' then doc->>'tag' end);
  else update public.content_catalog set id=case when kind='hashtags' then (doc->>'id')::uuid else id end,record_key=key,record_data=doc,tag=case when kind='hashtags' then doc->>'tag' end where record_kind=kind and record_key=old_key;end if;
 else
  owner_id:=(doc->>(spec->>'owner'))::uuid;
  if tg_op<>'INSERT' then
   old_owner:=(prior->>(spec->>'owner'))::uuid;
   update public.profile_private_settings set account_records=jsonb_set(account_records,array[kind],coalesce(account_records->kind,'{}')-old_key) where user_id=old_owner;
  end if;
  if tg_op<>'DELETE' then
   insert into public.profile_private_settings(user_id) values(owner_id) on conflict do nothing;
   update public.profile_private_settings set account_records=jsonb_set(account_records,array[kind],coalesce(account_records->kind,'{}')||jsonb_build_object(key,doc)) where user_id=owner_id;
  end if;
 end if;
 if tg_op='DELETE' then return old;else return new;end if;
end $$;
alter function public.store_account_record() owner to limenote_collection_api;
revoke all on function public.store_account_record() from public,anon,authenticated;

do $$ declare kind text;spec jsonb;columns text;types text;c jsonb;definition text;old_name text;new_name text;events text;grant_row jsonb;begin
 foreach kind in array array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state'] loop
  spec:=public.account_record_spec(kind);
  select string_agg(format('%I',v->>'name'),',' order by n),string_agg(format('%I %s',v->>'name',v->>'type'),',' order by n) into columns,types from jsonb_array_elements(spec->'columns') with ordinality a(v,n);
  execute format('create or replace view public.%I with(security_invoker=true,security_barrier=true) as select %s from public.read_account_records(%L) doc cross join lateral jsonb_to_record(doc) as r(%s)',kind,columns,kind,types);
  execute format('revoke all on public.%I from public,anon,authenticated,service_role',kind);
  for grant_row in select * from jsonb_array_elements(spec->'grants') loop
   if grant_row->>'privilege_type' in('SELECT','INSERT','UPDATE','DELETE') then execute format('grant %s on public.%I to %I',grant_row->>'privilege_type',kind,grant_row->>'grantee');end if;
  end loop;
  for grant_row in select * from jsonb_array_elements(spec->'column_grants') loop
   if grant_row->>'privilege_type' in('SELECT','INSERT','UPDATE','DELETE') then execute format('grant %s(%I) on public.%I to %I',grant_row->>'privilege_type',grant_row->>'column_name',kind,grant_row->>'grantee');end if;
  end loop;
  -- Computed PostgREST joins pass a whole row. For column-restricted reads,
  -- the projection has already removed all forbidden values (they become
  -- NULL); allow that sanitized row to be passed to the join function.
  for grant_row in select distinct jsonb_build_object('grantee',g->>'grantee') from jsonb_array_elements(spec->'column_grants')g where g->>'privilege_type'='SELECT' loop
   execute format('grant select on public.%I to %I',kind,grant_row->>'grantee');
  end loop;
  for c in select * from jsonb_array_elements(spec->'columns') loop
   if c->>'default' is not null then execute format('alter view public.%I alter column %I set default %s',kind,c->>'name',c->>'default');end if;
  end loop;
  execute format('create trigger a_collection_guard instead of insert or update or delete on public.%I for each row execute function public.guard_account_record()',kind);
  -- PostgreSQL passes each INSTEAD OF trigger's returned NEW to the next one.
  -- Thus existing validators still normalize NEW before checks/storage and
  -- existing activity/counter triggers run only after successful storage.
  for c in select * from jsonb_array_elements(spec->'triggers') loop
   if not(c->>'row')::boolean then continue;end if;
   definition:=c->>'sql';old_name:=c->>'name';
   new_name:=case when (c->>'before')::boolean then 'b_' else 'z_' end||old_name;
   definition:=replace(definition,format('TRIGGER %I ',old_name),format('TRIGGER %I ',new_name));
   definition:=replace(replace(definition,' BEFORE ',' INSTEAD OF '),' AFTER ',' INSTEAD OF ');
   execute definition;
  end loop;
  execute format('create trigger c_collection_check instead of insert or update on public.%I for each row execute function public.check_account_record()',kind);
  execute format('create trigger d_collection_foreign_keys instead of insert or update on public.%I for each row execute function limenote_security.check_account_record_foreign_keys()',kind);
  execute format('create trigger m_collection_store instead of insert or update or delete on public.%I for each row execute function public.store_account_record()',kind);
 end loop;
 -- The existing trending view continues to use the retained catalog id/tag
 -- columns; it is neither dropped nor replaced during this migration.
end $$;

-- Explicit computed relationships replace catalog-inferred foreign keys for
-- existing PostgREST embedding (including legacy column-name hints).
create function public.posts(public.reposts) returns setof public.posts rows 1 language sql stable set search_path='' as $$select * from public.posts where id=($1).post_id$$;
create function public.post_id(public.reposts) returns setof public.posts rows 1 language sql stable set search_path='' as $$select * from public.posts where id=($1).post_id$$;
create function public.comments(public.reply_reposts) returns setof public.comments rows 1 language sql stable set search_path='' as $$select * from public.comments where id=($1).comment_id$$;
create function public.profiles(public.reposts) returns setof public.profiles rows 1 language sql stable set search_path='' as $$select * from public.profiles where id=($1).user_id$$;
create function public.profiles(public.reply_reposts) returns setof public.profiles rows 1 language sql stable set search_path='' as $$select * from public.profiles where id=($1).user_id$$;
create function public.profiles(public.external_reposts) returns setof public.profiles rows 1 language sql stable set search_path='' as $$select * from public.profiles where id=($1).user_id$$;
create function public.profiles(public.user_lists) returns setof public.profiles rows 1 language sql stable set search_path='' as $$select * from public.profiles where id=($1).owner_id$$;
create function public.profiles(public.community_members) returns setof public.profiles rows 1 language sql stable set search_path='' as $$select * from public.profiles where id=($1).user_id$$;
do $$ declare f regprocedure;begin
 for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in('posts','post_id','comments','profiles') and p.proargtypes[0] in('public.reposts'::regtype,'public.reply_reposts'::regtype,'public.external_reposts'::regtype,'public.user_lists'::regtype,'public.community_members'::regtype) loop
  execute 'revoke all on function '||f||' from public';execute 'grant execute on function '||f||' to anon,authenticated,service_role';
 end loop;
end $$;

-- Server RPCs used table-only ON CONFLICT. They call this backend-only helper
-- instead, preserving the same conflict keys and update fields under a lock.
create function limenote_security.upsert_account_record(kind text,doc jsonb,conflict_columns text[],update_columns text[])
returns jsonb language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare spec jsonb:=public.account_record_spec(kind);existing jsonb;predicate text;names text;values_sql text;assignments text;result jsonb;begin
 if spec is null then raise exception 'Unsupported record collection';end if;
 perform pg_advisory_xact_lock(hashtextextended(kind,250200));
 select string_agg(format('r.%I=n.%I',c,c),' and ') into predicate from unnest(conflict_columns)c;
 execute format('select value from limenote_security.raw_account_records($2) value cross join lateral jsonb_populate_record(null::public.%I,value) r cross join lateral jsonb_populate_record(null::public.%I,$1) n where %s',kind,kind,predicate) into existing using doc,kind;
 if existing is not null and cardinality(update_columns)=0 then return existing;end if;
 if existing is null then
  select string_agg(quote_ident(c),','),string_agg(format('r.%I',c),',') into names,values_sql from jsonb_object_keys(doc)c;
  execute format('insert into public.%I(%s) select %s from jsonb_populate_record(null::public.%I,$1) r returning to_jsonb(%I.*)',kind,names,values_sql,kind,kind) into result using doc;
 else
  select string_agg(format('%I=r.%I',c,c),',') into assignments from unnest(update_columns)c;
  execute format('update public.%I t set %s from jsonb_populate_record(null::public.%I,$1) r where limenote_security.account_record_key($2,to_jsonb(t))=$3 returning to_jsonb(t.*)',kind,assignments,kind)
  into result using doc,kind,limenote_security.account_record_key(kind,existing);
 end if;
 return result;
end $$;
revoke all on function limenote_security.upsert_account_record(text,jsonb,text[],text[]) from public,anon,authenticated,service_role;

-- Keep former FK deletion effects, including activity/list cleanup triggers.
create function limenote_security.cascade_account_records() returns trigger
language plpgsql security definer set search_path='' as $$
declare kind text;fk jsonb;spec jsonb;before jsonb:=to_jsonb(old);begin
 foreach kind in array array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state'] loop
  spec:=public.account_record_spec(kind);
  for fk in select * from jsonb_array_elements(spec->'fks') loop
   if to_regclass(fk->>'target') is distinct from tg_relid then continue;end if;
   if fk->>'delete'='c' then execute format('delete from public.%I where %I::text=$1',kind,fk->>'column') using before->>(fk->>'target_column');
   elsif fk->>'delete'='n' then execute format('update public.%I set %I=null where %I::text=$1',kind,fk->>'column',fk->>'column') using before->>(fk->>'target_column');
   else raise exception 'Unsupported FK delete action';end if;
  end loop;
 end loop;
 return old;
end $$;
revoke all on function limenote_security.cascade_account_records() from public,anon,authenticated;
create function limenote_security.guard_account_record_parent_key() returns trigger
language plpgsql security definer set search_path='' as $$
declare kind text;fk jsonb;old_doc jsonb:=to_jsonb(old);new_doc jsonb:=to_jsonb(new);referenced boolean;begin
 foreach kind in array array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state'] loop
  for fk in select * from jsonb_array_elements(public.account_record_spec(kind)->'fks') loop
   if to_regclass(fk->>'target') is distinct from tg_relid or old_doc->(fk->>'target_column') is not distinct from new_doc->(fk->>'target_column') then continue;end if;
   select exists(select 1 from limenote_security.raw_account_records(kind) doc where doc->(fk->>'column')=old_doc->(fk->>'target_column')) into referenced;
   if referenced then raise exception 'Referenced parent key cannot change' using errcode='23503';end if;
  end loop;
 end loop;
 return new;
end $$;
revoke all on function limenote_security.guard_account_record_parent_key() from public,anon,authenticated;
do $$ declare target text;columns text;begin
 for target in select distinct f->>'target' from unnest(array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state']) kind
 cross join lateral jsonb_array_elements(public.account_record_spec(kind)->'fks') f loop
  -- Account rows must be cleaned before private-settings ON DELETE CASCADE.
  -- Other parents are already gone when counter/member-count triggers run,
  -- as with native FK cascades (updating a tuple being deleted is invalid).
  execute format('create trigger a_collection_cascade %s delete on %s for each row execute function limenote_security.cascade_account_records()',case when to_regclass(target)='public.profiles'::regclass then 'before' else 'after' end,target);
  select string_agg(distinct quote_ident(f->>'target_column'),',') into columns from unnest(array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state']) kind
   cross join lateral jsonb_array_elements(public.account_record_spec(kind)->'fks') f where f->>'target'=target;
  execute format('create trigger a_collection_parent_key before update of %s on %s for each row execute function limenote_security.guard_account_record_parent_key()',columns,target);
 end loop;
end $$;

do $rewrite$
declare d text;needle text;replacement text;f record;kind text;begin
 -- AFTER trigger return values were ignored on a table. INSTEAD OF triggers
 -- must return the row to preserve affected counts and INSERT RETURNING.
 d:=pg_get_functiondef('public.community_member_count()'::regprocedure);
 if strpos(d,'return null;')=0 then raise exception 'Unexpected community counter trigger';end if;
 execute replace(d,'return null;','if tg_op=''DELETE'' then return old;else return new;end if;');
 d:=pg_get_functiondef('public.sync_post_hashtags()'::regprocedure);
 needle:='insert into public.hashtags(tag) values(m) on conflict(tag) do update set tag=excluded.tag returning id into hid;';
 if strpos(d,needle)=0 then raise exception 'Unexpected hashtag sync';end if;
 execute replace(d,needle,'hid:=public.ensure_catalog_hashtag(m);');
 d:=pg_get_functiondef('public.create_post_with_hashtags(uuid,text,text[])'::regprocedure);
 needle:='insert into public.hashtags(tag) values(v_tag) on conflict(tag) do update set tag=excluded.tag returning id into v_tag_id;';
 if strpos(d,needle)=0 then raise exception 'Unexpected hashtag create RPC';end if;
 execute replace(d,needle,'v_tag_id:=public.ensure_catalog_hashtag(v_tag);');
 d:=pg_get_functiondef('public.claim_news_generation(text,boolean)'::regprocedure);
 needle:=$q$insert into public.news_generation_state(source,last_completed_at)
  select p_source,max(created_at) from public.news_summaries
  where source=p_source and public_sources_verified=true
  on conflict(source) do nothing;$q$;
 if strpos(d,needle)=0 then raise exception 'Unexpected news claim RPC';end if;
 execute replace(d,needle,$q$perform limenote_security.upsert_account_record('news_generation_state',jsonb_build_object('source',p_source,'last_completed_at',(select max(created_at) from public.news_summaries where source=p_source and public_sources_verified=true)),array['source'],'{}'::text[]);$q$);
 d:=pg_get_functiondef('public.save_push_subscription(text,text,text,text)'::regprocedure);
 needle:=$q$insert into public.push_subscriptions
    (user_id, endpoint, p256dh, auth, user_agent, updated_at)
  values
    (auth.uid(), p_endpoint, p_p256dh, p_auth, p_user_agent, now())
  on conflict (endpoint) do update
    set user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent,
        updated_at = now();$q$;
 if strpos(d,needle)=0 then raise exception 'Unexpected push save RPC';end if;
 execute replace(d,needle,$q$perform limenote_security.upsert_account_record('push_subscriptions',jsonb_build_object('user_id',auth.uid(),'endpoint',p_endpoint,'p256dh',p_p256dh,'auth',p_auth,'user_agent',p_user_agent,'updated_at',now()),array['endpoint'],array['user_id','p256dh','auth','user_agent','updated_at']);$q$);
 d:=pg_get_functiondef('public.submit_account_review(uuid,integer,text,text)'::regprocedure);
 needle:=$q$insert into public.account_reviews(profile_id,author_id,rating,title,content)
    values(target_profile,auth.uid(),stars,btrim(coalesce(review_title,'')),btrim(review_content))
    on conflict(profile_id,author_id) do update set rating=excluded.rating,title=excluded.title,
      content=excluded.content,updated_at=now()
    returning id into review_id;$q$;
 if strpos(d,needle)=0 then raise exception 'Unexpected review submit RPC';end if;
 execute replace(d,needle,$q$review_id:=(limenote_security.upsert_account_record('account_reviews',jsonb_build_object('profile_id',target_profile,'author_id',auth.uid(),'rating',stars,'title',btrim(coalesce(review_title,'')),'content',btrim(review_content),'updated_at',now()),array['profile_id','author_id'],array['rating','title','content','updated_at'])->>'id')::uuid;$q$);
 d:=pg_get_functiondef('public.join_live_space(text,boolean)'::regprocedure);
 needle:=$q$insert into space_members(space_id,user_id,anonymous,role) values(p_space_id,auth.uid(),p_anonymous and room.host_id<>auth.uid(),case when room.host_id=auth.uid() then 'host' else 'listener' end)
    on conflict(space_id,user_id) do update set anonymous=excluded.anonymous,role=excluded.role,heartbeat_at=now() returning * into member;$q$;
 if strpos(d,needle)=0 then raise exception 'Unexpected space join RPC';end if;
 execute replace(d,needle,$q$select * into member from jsonb_populate_record(null::public.space_members,limenote_security.upsert_account_record('space_members',jsonb_build_object('space_id',p_space_id,'user_id',auth.uid(),'anonymous',p_anonymous and room.host_id<>auth.uid(),'role',case when room.host_id=auth.uid() then 'host' else 'listener' end,'heartbeat_at',now()),array['space_id','user_id'],array['anonymous','role','heartbeat_at']));$q$);
 d:=pg_get_functiondef('public.community_action(uuid,text,uuid,boolean)'::regprocedure);
 needle:=$q$insert into public.community_members(community_id,user_id,status) values(cid,actor,case when c.join_mode='open' or own.status='invited' then 'active' else 'pending' end)
  on conflict(community_id,user_id) do update set status=excluded.status;$q$;
 if strpos(d,needle)=0 then raise exception 'Unexpected community join RPC';end if;
 execute replace(d,needle,$q$perform limenote_security.upsert_account_record('community_members',jsonb_build_object('community_id',cid,'user_id',actor,'status',case when c.join_mode='open' or own.status='invited' then 'active' else 'pending' end),array['community_id','user_id'],array['status']);$q$);
 -- Lock before mutating RPCs read the record projections. A view's FOR UPDATE
 -- cannot lock the underlying JSON document like its former table row.
 for f in select p.oid,pg_get_functiondef(p.oid) definition from pg_proc p
  where p.pronamespace='public'::regnamespace and p.prolang=(select oid from pg_language where lanname='plpgsql')
   and p.proname not in('guard_account_record','check_account_record','store_account_record') loop
  d:=f.definition;replacement:='';
  foreach kind in array array['reposts','reply_reposts','external_reposts','account_reviews','user_lists','space_members','push_subscriptions','community_members','hashtags','custom_emojis','news_summaries','news_generation_state'] loop
   if d ~* ('(insert into|update|delete from) (public[.])?'||kind||'[ (]') or strpos(d,'upsert_account_record('||quote_literal(kind))>0 then
    replacement:=replacement||format('perform pg_advisory_xact_lock(hashtextextended(%L,250200)); ',kind);
   end if;
  end loop;
  if replacement<>'' then execute regexp_replace(d,'\mbegin\M','begin '||replacement,'i');end if;
 end loop;
 d:=pg_get_functiondef('public.account_export_tables()'::regprocedure);
 needle:='or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'',''memberships'',''space_reactions'')';
 if strpos(d,needle)=0 then raise exception 'Unexpected export source list';end if;
 execute replace(d,needle,'or c.table_name in (''user_entitlements'',''poll_votes'',''mentions'',''memberships'',''space_reactions'',''reposts'',''reply_reposts'',''external_reposts'',''account_reviews'',''user_lists'',''space_members'',''push_subscriptions'',''community_members'',''custom_emojis'')');
 d:=pg_get_functiondef('public.account_export_rows(uuid,text,integer,timestamptz)'::regprocedure);
 needle:='if ordering is null then';
 if strpos(d,needle)=0 then raise exception 'Unexpected export ordering';end if;
 replacement:=$q$if p_table in ('reposts','external_reposts') then ordering:='t.post_id,t.user_id';elsif p_table='community_members' then ordering:='t.community_id,t.user_id';elsif p_table in ('reply_reposts','account_reviews','user_lists','space_members','push_subscriptions','custom_emojis') then ordering:='t.id';end if; $q$;
 d:=replace(d,needle,replacement||needle);
 -- The logical record views already export these rows with the original
 -- privacy redaction. Never export the hidden backing column a second time.
 needle:='return output;';
 if strpos(d,needle)=0 then raise exception 'Unexpected export redaction';end if;
 execute replace(d,needle,$q$if p_table='profile_private_settings' then select coalesce(jsonb_agg(value-'account_records'),'[]'::jsonb) into output from jsonb_array_elements(output);end if; return output;$q$);
end $rewrite$;
create function public.ensure_catalog_hashtag(tag_value text) returns uuid
language plpgsql security definer set search_path='' as $$ begin
 if (current_setting('role') in('anon','authenticated') and auth.uid() is null)
  or public.is_account_suspended(auth.uid()) or tag_value is null or char_length(tag_value) not between 1 and 100 then raise exception 'Invalid hashtag' using errcode='42501';end if;
 return (limenote_security.upsert_account_record('hashtags',jsonb_build_object('tag',tag_value),array['tag'],'{}'::text[])->>'id')::uuid;
end $$;
revoke all on function public.ensure_catalog_hashtag(text) from public,anon;
grant execute on function public.ensure_catalog_hashtag(text) to authenticated,service_role;
notify pgrst,'reload schema';
revoke create on schema public from limenote_collection_api;
do $$ begin
 if (select count(*) from pg_tables where schemaname='public')<>20 then
  raise exception 'Expected 20 physical public tables after consolidation';
 end if;
end $$;
commit;
