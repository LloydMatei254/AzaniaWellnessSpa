create table if not exists public.site_content (
  id smallint primary key check (id = 1),
  content jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.bookings (
  id uuid primary key,
  service_id text not null,
  service_name text not null,
  duration integer not null check (duration between 15 and 360),
  appointment_date date not null,
  appointment_time time without time zone not null,
  name text not null,
  phone text not null,
  email text not null,
  note text not null default '',
  status text not null check (status in ('confirmed', 'cancelled')),
  created_at timestamptz not null,
  location text not null
);

create index if not exists bookings_schedule_idx
  on public.bookings (appointment_date, appointment_time)
  where status = 'confirmed';

create table if not exists public.azania_rate_limits (
  bucket_key text primary key,
  attempts integer not null check (attempts > 0),
  expires_at timestamptz not null
);

create table if not exists public.admin_sessions (
  session_id text primary key check (session_id ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null
);

create index if not exists admin_sessions_expiry_idx
  on public.admin_sessions (expires_at);

alter table public.site_content enable row level security;
alter table public.bookings enable row level security;
alter table public.azania_rate_limits enable row level security;
alter table public.admin_sessions enable row level security;

revoke all on public.site_content, public.bookings, public.azania_rate_limits, public.admin_sessions from public, anon, authenticated;
grant all on public.site_content, public.bookings, public.azania_rate_limits, public.admin_sessions to service_role;

create or replace function public.reserve_azania_booking(
  p_id uuid,
  p_service_id text,
  p_service_name text,
  p_duration integer,
  p_appointment_date date,
  p_appointment_time time without time zone,
  p_name text,
  p_phone text,
  p_email text,
  p_note text,
  p_location text,
  p_created_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtext(p_appointment_date::text)::bigint);

  if exists (
    select 1
    from public.bookings as existing
    where existing.appointment_date = p_appointment_date
      and existing.status = 'confirmed'
      and existing.appointment_time < p_appointment_time + make_interval(mins => p_duration)
      and existing.appointment_time + make_interval(mins => existing.duration) > p_appointment_time
  ) then
    raise exception using errcode = '23P01', message = 'appointment_slot_taken';
  end if;

  insert into public.bookings (
    id, service_id, service_name, duration, appointment_date, appointment_time,
    name, phone, email, note, status, created_at, location
  ) values (
    p_id, p_service_id, p_service_name, p_duration, p_appointment_date, p_appointment_time,
    p_name, p_phone, p_email, p_note, 'confirmed', p_created_at, p_location
  );
end;
$$;

create or replace function public.consume_azania_rate_limit(
  p_key text,
  p_limit integer,
  p_window_ms integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  current_attempts integer;
begin
  if p_key !~ '^[a-f0-9]{64}$' or p_limit < 1 or p_window_ms < 1 then
    raise exception using errcode = '22023', message = 'invalid_rate_limit_parameters';
  end if;

  insert into public.azania_rate_limits as current_bucket (bucket_key, attempts, expires_at)
  values (p_key, 1, clock_timestamp() + make_interval(secs => p_window_ms / 1000.0))
  on conflict (bucket_key) do update
  set attempts = case
        when current_bucket.expires_at <= clock_timestamp() then 1
        else current_bucket.attempts + 1
      end,
      expires_at = case
        when current_bucket.expires_at <= clock_timestamp()
          then clock_timestamp() + make_interval(secs => p_window_ms / 1000.0)
        else current_bucket.expires_at
      end
  returning attempts into current_attempts;

  delete from public.azania_rate_limits
  where expires_at < clock_timestamp() - interval '1 day';

  return current_attempts <= p_limit;
end;
$$;

create or replace function public.reset_azania_rate_limit(p_key text)
returns void
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  delete from public.azania_rate_limits where bucket_key = p_key;
$$;

revoke execute on function public.reserve_azania_booking(uuid, text, text, integer, date, time without time zone, text, text, text, text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.consume_azania_rate_limit(text, integer, integer) from public, anon, authenticated;
revoke execute on function public.reset_azania_rate_limit(text) from public, anon, authenticated;
grant execute on function public.reserve_azania_booking(uuid, text, text, integer, date, time without time zone, text, text, text, text, text, timestamptz) to service_role;
grant execute on function public.consume_azania_rate_limit(text, integer, integer) to service_role;
grant execute on function public.reset_azania_rate_limit(text) to service_role;
