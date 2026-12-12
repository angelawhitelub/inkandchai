-- Every order gets a "last changed" time, stamped by the database itself on any
-- change. The admin then fetches only orders changed since its saved copy
-- instead of all 37,000+ (owner, 12 Dec 2026: "admin panel is too slow").
-- Safe to run more than once. Run in Supabase > SQL Editor.

alter table public.orders add column if not exists updated_at timestamptz not null default now();

create or replace function public.orders_touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists orders_touch_updated_at on public.orders;
create trigger orders_touch_updated_at
  before update on public.orders
  for each row execute function public.orders_touch_updated_at();

create index if not exists orders_updated_at_idx on public.orders (updated_at);
