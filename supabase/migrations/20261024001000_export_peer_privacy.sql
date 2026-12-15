begin;
set local lock_timeout='3s';
-- Exports run as service_role, so ordinary column grants cannot redact peers.
-- Preserve the existing source allowlist, ownership, pagination and view support.
do $$ declare definition text; needle text := 'return output;'; replacement text := $patch$
 if p_table='direct_messages' then
  select coalesce(jsonb_agg((row-'hidden_by') || jsonb_build_object(
   'hidden_for_me',coalesce(row->'hidden_by' ? p_user_id::text,false))),'[]'::jsonb)
  into output from jsonb_array_elements(output) row;
 elsif p_table='account_reviews' then
  select coalesce(jsonb_agg((row-'liked_by') || jsonb_build_object(
   'likes_count',jsonb_array_length(coalesce(row->'liked_by','[]'::jsonb)),
   'liked_by_me',coalesce(row->'liked_by' ? p_user_id::text,false))),'[]'::jsonb)
  into output from jsonb_array_elements(output) row;
 end if;
 return output;
$patch$;
begin
 definition:=pg_get_functiondef('public.account_export_rows(uuid,text,integer,timestamptz)'::regprocedure);
 if strpos(definition,needle)=0 then raise exception 'Unexpected export function; review before applying';end if;
 execute replace(definition,needle,replacement);
end $$;
revoke all on function public.account_export_rows(uuid,text,integer,timestamptz) from public,anon,authenticated;
grant execute on function public.account_export_rows(uuid,text,integer,timestamptz) to service_role;
notify pgrst,'reload schema';
commit;
