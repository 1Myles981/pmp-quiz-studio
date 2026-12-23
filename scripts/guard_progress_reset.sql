begin;
create or replace function public.guard_pmp_reset()
returns trigger language plpgsql set search_path = pg_catalog as $$
declare
  prior text := nullif(old.payload->>'reset_id', '');
  incoming text := nullif(new.payload->>'reset_id', '');
begin
  if prior is not null and
     (incoming is null or coalesce(new.payload->>'reset_from', incoming) is distinct from prior) then
    raise exception 'stale progress after reset';
  end if;
  new.payload := new.payload - 'reset_from';
  return new;
end;
$$;
revoke all on function public.guard_pmp_reset() from public;
create or replace trigger guard_pmp_reset
before update of payload on public.pmp_user_progress
for each row execute function public.guard_pmp_reset();
commit;
