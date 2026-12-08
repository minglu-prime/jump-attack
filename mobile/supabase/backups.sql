-- Jump Attack 云端备份：每个账号每天一份整库快照（同一天多次同步会覆盖当天那份），只有本人能读写。
-- 在 Supabase 项目左侧的 SQL Editor 里粘贴整段，点 Run（脚本幂等，新旧项目均可重复执行）。

create table if not exists public.backups (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  backup_date date not null,
  updated_at timestamptz not null default now(),
  device text not null,
  schema_version integer not null,
  hash text not null,
  data jsonb not null,
  primary key (user_id, backup_date)
);

-- 按账号取最新一份快照的覆盖索引，避免扫描该账号历史所有天的整库 JSONB。
create index if not exists backups_user_updated
  on public.backups (user_id, updated_at desc)
  include (hash, device, schema_version);

alter table public.backups enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'backups' and policyname = 'own backups: read'
  ) then
    create policy "own backups: read" on public.backups for select to authenticated
      using ((select auth.uid()) = user_id);
  end if;
  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'backups' and policyname = 'own backups: add'
  ) then
    create policy "own backups: add" on public.backups for insert to authenticated
      with check ((select auth.uid()) = user_id);
  end if;
  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'backups' and policyname = 'own backups: replace'
  ) then
    create policy "own backups: replace" on public.backups for update to authenticated
      using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
  end if;
end
$$;
-- 没有删除权限：App 删不掉云端的历史备份，只能在 Supabase 控制台里删。

grant select, insert, update on public.backups to authenticated;

-- 强制使用服务端 clock_timestamp() 作为 updated_at，防止设备时钟偏差导致较新上传被旧设备忽略。
create or replace function public.backups_stamp_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists trg_backups_stamp_updated_at on public.backups;
create trigger trg_backups_stamp_updated_at
  before insert or update on public.backups
  for each row
  execute function public.backups_stamp_updated_at();

-- 原子 CAS 上传：按用户加事务级 advisory lock，核对云端最新 hash 与 p_expected_hash 一致后才写入，
-- 防止多设备并发上传静默覆盖（不匹配时返回 conflict = true 与当前最新 hash）。
create or replace function public.upsert_backup_cas(
  p_backup_date date,
  p_expected_hash text,
  p_hash text,
  p_device text,
  p_schema_version integer,
  p_data jsonb
)
returns table (ok boolean, conflict boolean, latest_hash text, updated_at timestamptz)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_latest_hash text;
  v_updated_at timestamptz;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select b.hash, b.updated_at
    into v_latest_hash, v_updated_at
    from public.backups b
   where b.user_id = v_uid
   order by b.updated_at desc
   limit 1;

  if v_latest_hash is not null and (p_expected_hash is null or v_latest_hash <> p_expected_hash) then
    return query select false, true, v_latest_hash, v_updated_at;
    return;
  end if;

  insert into public.backups (user_id, backup_date, device, schema_version, hash, data)
  values (v_uid, p_backup_date, p_device, p_schema_version, p_hash, p_data)
  on conflict (user_id, backup_date) do update
    set device = excluded.device,
        schema_version = excluded.schema_version,
        hash = excluded.hash,
        data = excluded.data
  returning public.backups.updated_at into v_updated_at;

  return query select true, false, p_hash, v_updated_at;
end;
$$;

grant execute on function public.upsert_backup_cas(date, text, text, text, integer, jsonb) to authenticated;
