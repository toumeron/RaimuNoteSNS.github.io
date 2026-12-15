begin;
-- Reuse the private distributed quota store; no Worker service-role key needed.
create function public.reserve_video_upload() returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); used integer;
begin
 if actor is null or public.is_account_suspended(actor) then return false;end if;
 if not public.consume_security_quota(actor,'upload') then return false;end if;
 insert into limenote_security.request_limits(actor_id,scope,window_start,attempts)
 values(actor,'video_upload_daily',now(),1)
 on conflict(actor_id,scope) do update set
 attempts=case when request_limits.window_start<now()-interval '24 hours' then 1 else request_limits.attempts+1 end,
 window_start=case when request_limits.window_start<now()-interval '24 hours' then now() else request_limits.window_start end
 returning attempts into used;
 return used<=20;
end $$;
revoke all on function public.reserve_video_upload() from public,anon;
grant execute on function public.reserve_video_upload() to authenticated;
notify pgrst,'reload schema';
commit;
