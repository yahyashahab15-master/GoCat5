-- GoCat account identity fields.
-- Full name is a public creator-profile field; date of birth is private.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS full_name text NOT NULL DEFAULT '';

GRANT SELECT (full_name) ON TABLE public.users TO anon, authenticated;
GRANT INSERT (full_name), UPDATE (full_name) ON TABLE public.users TO authenticated;

CREATE TABLE IF NOT EXISTS public.gocat_account_private (
  user_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  date_of_birth date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.gocat_account_private ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.gocat_account_private FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.gocat_account_private TO authenticated;

DROP POLICY IF EXISTS "GoCat users read own private account details" ON public.gocat_account_private;
CREATE POLICY "GoCat users read own private account details"
ON public.gocat_account_private
FOR SELECT TO authenticated
USING (
  user_id = (SELECT auth.uid())::text
  AND NOT public.is_gocat_banned()
);

DROP POLICY IF EXISTS "GoCat users insert own private account details" ON public.gocat_account_private;
CREATE POLICY "GoCat users insert own private account details"
ON public.gocat_account_private
FOR INSERT TO authenticated
WITH CHECK (
  user_id = (SELECT auth.uid())::text
  AND NOT public.is_gocat_banned()
);

DROP POLICY IF EXISTS "GoCat users update own private account details" ON public.gocat_account_private;
CREATE POLICY "GoCat users update own private account details"
ON public.gocat_account_private
FOR UPDATE TO authenticated
USING (
  user_id = (SELECT auth.uid())::text
  AND NOT public.is_gocat_banned()
)
WITH CHECK (
  user_id = (SELECT auth.uid())::text
  AND NOT public.is_gocat_banned()
);