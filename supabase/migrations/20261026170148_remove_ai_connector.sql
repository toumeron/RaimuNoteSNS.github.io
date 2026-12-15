begin;
set local lock_timeout='5s';
update public.profile_private_settings
set account_records=coalesce(account_records,'{}'::jsonb)-'ai_connections'-'ai_local_chats'
where account_records ?| array['ai_connections','ai_local_chats'];
drop function if exists public.limenote_ai_connection(text,uuid,uuid,jsonb);
notify pgrst,'reload schema';
commit;
