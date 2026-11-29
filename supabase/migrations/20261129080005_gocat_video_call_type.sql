ALTER TABLE public.gocat_voice_call_invites
  ADD COLUMN IF NOT EXISTS call_type text NOT NULL DEFAULT 'audio'
  CHECK (call_type IN ('audio','video'));
