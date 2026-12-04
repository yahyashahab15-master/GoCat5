create table if not exists public.gocat_policy_acceptances (
  user_id text not null references public.users(id) on delete cascade,
  policy_version text not null,
  terms_accepted boolean not null default false,
  privacy_accepted boolean not null default false,
  community_guidelines_accepted boolean not null default false,
  age_confirmed boolean not null default false,
  accepted_at timestamptz not null default now(),
  primary key (user_id, policy_version),
  constraint gocat_policy_acceptances_all_required
    check (terms_accepted and privacy_accepted and community_guidelines_accepted and age_confirmed)
);

alter table public.gocat_policy_acceptances enable row level security;
revoke all on table public.gocat_policy_acceptances from public, anon, authenticated;
grant select, insert on table public.gocat_policy_acceptances to authenticated;

drop policy if exists "Users can read their own GoCat policy acceptance" on public.gocat_policy_acceptances;
create policy "Users can read their own GoCat policy acceptance"
on public.gocat_policy_acceptances
for select to authenticated
using (user_id = (select auth.uid())::text);

drop policy if exists "Users can record their own GoCat policy acceptance" on public.gocat_policy_acceptances;
create policy "Users can record their own GoCat policy acceptance"
on public.gocat_policy_acceptances
for insert to authenticated
with check (user_id = (select auth.uid())::text);
