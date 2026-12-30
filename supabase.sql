-- Organize Your Life - Supabase schema
-- Run in Supabase SQL Editor.
-- Supabase Auth manages authentication and login sessions.
-- pgcrypto is referenced by search_path rather than public.
-- Username-only registration in the frontend uses a hidden synthetic
-- <username>@example.com address for Supabase Auth.
-- Disable "Confirm email" in Supabase Authentication settings; no real inbox
-- exists for synthetic addresses.

SET search_path TO extensions, pg_catalog;

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username text NOT NULL UNIQUE,
  display_name text,
  email text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.organizations (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  external_id text NOT NULL UNIQUE,
  name text NOT NULL,
  provider text,
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.organization_memberships (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner', 'admin', 'member')),
  is_active boolean NOT NULL DEFAULT true,
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS public.login_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  organization_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  ip_address inet,
  user_agent text,
  provider_subject text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.friendships (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  requester_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  addressee_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'blocked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (requester_id, addressee_id),
  CHECK (requester_id <> addressee_id)
);

CREATE INDEX IF NOT EXISTS friendships_requester_idx
  ON public.friendships (requester_id);
CREATE INDEX IF NOT EXISTS friendships_addressee_idx
  ON public.friendships (addressee_id);

CREATE INDEX IF NOT EXISTS organization_memberships_org_idx
  ON public.organization_memberships (organization_id);
CREATE INDEX IF NOT EXISTS organization_memberships_user_idx
  ON public.organization_memberships (user_id);
CREATE INDEX IF NOT EXISTS login_audit_user_created_idx
  ON public.login_audit (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = extensions, pg_catalog
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_set_updated_at ON public.profiles;
CREATE TRIGGER profiles_set_updated_at
BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS organizations_set_updated_at ON public.organizations;
CREATE TRIGGER organizations_set_updated_at
BEFORE UPDATE ON public.organizations
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = extensions, pg_catalog
AS $$
DECLARE
  base_username text;
  candidate_username text;
  suffix integer := 0;
BEGIN
  base_username := lower(coalesce(
    NEW.raw_user_meta_data->>'username',
    split_part(coalesce(NEW.email, 'user'), '@', 1),
    'user'
  ));
  base_username := regexp_replace(base_username, '[^a-z0-9_-]', '-', 'g');
  base_username := left(nullif(base_username, ''), 55);
  candidate_username := base_username;

  WHILE EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.username = candidate_username
  ) LOOP
    suffix := suffix + 1;
    candidate_username := left(base_username, 45) || '-' || suffix;
  END LOOP;

  INSERT INTO public.profiles (id, username, display_name, email)
  VALUES (
    NEW.id,
    candidate_username,
    coalesce(NEW.raw_user_meta_data->>'display_name', base_username),
    NEW.email
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_email_for_username(p_username text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = auth, public, pg_catalog
AS $$
  SELECT u.email
  FROM auth.users u
  JOIN public.profiles p ON p.id = u.id
  WHERE lower(p.username) = lower(btrim(p_username))
    AND p.is_active
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.lookup_email_for_username(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_email_for_username(text) TO anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
AFTER INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

-- Diagnostics:
-- auth.users and public.profiles should contain matching rows after signup.
-- If an auth user exists without a profile, inspect Postgres Logs for
-- public.handle_new_auth_user errors.

CREATE OR REPLACE FUNCTION public.is_org_member(target_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = extensions, pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_memberships m
    WHERE m.organization_id = target_organization_id
      AND m.user_id = auth.uid()
      AND m.is_active
  );
$$;

CREATE OR REPLACE FUNCTION public.is_org_admin(target_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = extensions, pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_memberships m
    WHERE m.organization_id = target_organization_id
      AND m.user_id = auth.uid()
      AND m.is_active
      AND m.role IN ('owner', 'admin')
  )
  OR EXISTS (
    SELECT 1
    FROM public.organizations o
    WHERE o.id = target_organization_id
      AND o.owner_id = auth.uid()
  );
$$;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.send_friend_request(p_username text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  target_user uuid;
  existing_status text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT p.id INTO target_user
  FROM public.profiles p
  WHERE lower(p.username) = lower(btrim(p_username))
  LIMIT 1;

  IF target_user IS NULL THEN
    RETURN 'not_found';
  END IF;
  IF target_user = auth.uid() THEN
    RETURN 'self';
  END IF;

  SELECT f.status INTO existing_status
  FROM public.friendships f
  WHERE (f.requester_id = auth.uid() AND f.addressee_id = target_user)
     OR (f.requester_id = target_user AND f.addressee_id = auth.uid())
  LIMIT 1;

  IF existing_status IS NOT NULL THEN
    RETURN CASE WHEN existing_status = 'accepted' THEN 'accepted' ELSE 'already_requested' END;
  END IF;

  INSERT INTO public.friendships (requester_id, addressee_id, status)
  VALUES (auth.uid(), target_user, 'pending');
  RETURN 'sent';
END;
$$;

GRANT EXECUTE ON FUNCTION public.send_friend_request(text) TO authenticated;

DROP FUNCTION IF EXISTS public.get_my_friendships();
CREATE FUNCTION public.get_my_friendships()
RETURNS TABLE(id uuid, other_user_id uuid, username text, display_name text, status text, direction text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
  SELECT
    f.id,
    CASE WHEN f.requester_id = auth.uid() THEN f.addressee_id ELSE f.requester_id END,
    p.username,
    p.display_name,
    f.status,
    CASE WHEN f.addressee_id = auth.uid() THEN 'incoming' ELSE 'outgoing' END
  FROM public.friendships f
  JOIN public.profiles p
    ON p.id = CASE WHEN f.requester_id = auth.uid() THEN f.addressee_id ELSE f.requester_id END
  WHERE f.requester_id = auth.uid() OR f.addressee_id = auth.uid();
$$;

GRANT EXECUTE ON FUNCTION public.get_my_friendships() TO authenticated;

CREATE OR REPLACE FUNCTION public.accept_friend_request(p_friendship_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  changed_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  UPDATE public.friendships f
  SET status = 'accepted', updated_at = now()
  WHERE f.id = p_friendship_id
    AND f.addressee_id = auth.uid()
    AND f.status = 'pending';

  GET DIAGNOSTICS changed_count = ROW_COUNT;
  IF changed_count = 0 THEN
    RETURN 'not_found';
  END IF;
  RETURN 'accepted';
END;
$$;

GRANT EXECUTE ON FUNCTION public.accept_friend_request(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_friend_request(p_friendship_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  deleted_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  DELETE FROM public.friendships f
  WHERE f.id = p_friendship_id
    AND f.requester_id = auth.uid()
    AND f.status = 'pending';

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RETURN 'not_found';
  END IF;
  RETURN 'cancelled';
END;
$$;

GRANT EXECUTE ON FUNCTION public.cancel_friend_request(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.reject_friend_request(p_friendship_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  deleted_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  DELETE FROM public.friendships f
  WHERE f.id = p_friendship_id
    AND f.addressee_id = auth.uid()
    AND f.status = 'pending';

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RETURN 'not_found';
  END IF;
  RETURN 'rejected';
END;
$$;

GRANT EXECUTE ON FUNCTION public.reject_friend_request(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.remove_friend(p_friendship_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  deleted_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  DELETE FROM public.friendships f
  WHERE f.id = p_friendship_id
    AND (f.requester_id = auth.uid() OR f.addressee_id = auth.uid())
    AND f.status = 'accepted';

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RETURN 'not_found';
  END IF;
  RETURN 'removed';
END;
$$;

GRANT EXECUTE ON FUNCTION public.remove_friend(uuid) TO authenticated;

CREATE TABLE IF NOT EXISTS public.calendar_events (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_date date NOT NULL,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.calendar_event_shares (
  event_id uuid NOT NULL REFERENCES public.calendar_events(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);

CREATE INDEX IF NOT EXISTS calendar_events_owner_date_idx
  ON public.calendar_events(owner_id, event_date);
CREATE INDEX IF NOT EXISTS calendar_event_shares_user_idx
  ON public.calendar_event_shares(user_id);

CREATE OR REPLACE FUNCTION public.create_calendar_event(
  p_event_date date,
  p_title text,
  p_participant_ids uuid[] DEFAULT '{}'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  event_id uuid;
  participant_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF btrim(p_title) = '' THEN RAISE EXCEPTION 'Title is required'; END IF;

  INSERT INTO public.calendar_events(owner_id, event_date, title)
  VALUES (auth.uid(), p_event_date, btrim(p_title))
  RETURNING id INTO event_id;

  FOREACH participant_id IN ARRAY coalesce(p_participant_ids, ARRAY[]::uuid[])
  LOOP
    IF participant_id <> auth.uid()
       AND EXISTS (
         SELECT 1 FROM public.friendships f
         WHERE f.status = 'accepted'
           AND ((f.requester_id = auth.uid() AND f.addressee_id = participant_id)
             OR (f.addressee_id = auth.uid() AND f.requester_id = participant_id))
       )
    THEN
      INSERT INTO public.calendar_event_shares(event_id, user_id)
      VALUES (event_id, participant_id)
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;

  RETURN event_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_calendar_event(date, text, uuid[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_visible_calendar_events()
RETURNS TABLE(
  id uuid,
  event_date date,
  title text,
  owner_id uuid,
  is_owner boolean,
  owner_username text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
  SELECT e.id, e.event_date, e.title, e.owner_id,
         e.owner_id = auth.uid(),
         p.username
  FROM public.calendar_events e
  JOIN public.profiles p ON p.id = e.owner_id
  WHERE e.owner_id = auth.uid()
     OR EXISTS (
       SELECT 1 FROM public.calendar_event_shares s
       WHERE s.event_id = e.id AND s.user_id = auth.uid()
     );
$$;

GRANT EXECUTE ON FUNCTION public.get_visible_calendar_events() TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_calendar_event(p_event_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  deleted_count integer;
BEGIN
  DELETE FROM public.calendar_events
  WHERE id = p_event_id AND owner_id = auth.uid();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN CASE WHEN deleted_count > 0 THEN 'deleted' ELSE 'not_found' END;
END;
$$;

GRANT EXECUTE ON FUNCTION public.delete_calendar_event(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.remove_calendar_event_share(p_event_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  removed_count integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;

  DELETE FROM public.calendar_event_shares
  WHERE event_id = p_event_id AND user_id = auth.uid();
  GET DIAGNOSTICS removed_count = ROW_COUNT;

  RETURN CASE WHEN removed_count > 0 THEN 'removed' ELSE 'not_found' END;
END;
$$;

GRANT EXECUTE ON FUNCTION public.remove_calendar_event_share(uuid) TO authenticated;

ALTER TABLE public.calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.calendar_event_shares ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS calendar_events_owner_all ON public.calendar_events;
CREATE POLICY calendar_events_owner_all ON public.calendar_events
FOR ALL TO authenticated
USING (owner_id = auth.uid())
WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS calendar_event_shares_participant_select ON public.calendar_event_shares;
CREATE POLICY calendar_event_shares_participant_select ON public.calendar_event_shares
FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR EXISTS (
    SELECT 1 FROM public.calendar_events e
    WHERE e.id = event_id AND e.owner_id = auth.uid()
  )
);

DROP POLICY IF EXISTS calendar_event_shares_participant_delete ON public.calendar_event_shares;
CREATE POLICY calendar_event_shares_participant_delete ON public.calendar_event_shares
FOR DELETE TO authenticated
USING (user_id = auth.uid());

-- Refresh PostgREST schema cache after changing friendship RPC signatures.
NOTIFY pgrst, 'reload schema';

DROP POLICY IF EXISTS friendships_participant_select ON public.friendships;
CREATE POLICY friendships_participant_select ON public.friendships
FOR SELECT TO authenticated
USING (requester_id = auth.uid() OR addressee_id = auth.uid());

DROP POLICY IF EXISTS friendships_requester_insert ON public.friendships;
CREATE POLICY friendships_requester_insert ON public.friendships
FOR INSERT TO authenticated
WITH CHECK (requester_id = auth.uid());

DROP POLICY IF EXISTS friendships_participant_update ON public.friendships;
CREATE POLICY friendships_participant_update ON public.friendships
FOR UPDATE TO authenticated
USING (requester_id = auth.uid() OR addressee_id = auth.uid())
WITH CHECK (requester_id = auth.uid() OR addressee_id = auth.uid());

DROP POLICY IF EXISTS profiles_self_select ON public.profiles;
CREATE POLICY profiles_self_select ON public.profiles
FOR SELECT TO authenticated
USING (id = auth.uid());

DROP POLICY IF EXISTS profiles_self_update ON public.profiles;
CREATE POLICY profiles_self_update ON public.profiles
FOR UPDATE TO authenticated
USING (id = auth.uid())
WITH CHECK (id = auth.uid());

DROP POLICY IF EXISTS organizations_member_select ON public.organizations;
CREATE POLICY organizations_member_select ON public.organizations
FOR SELECT TO authenticated
USING (public.is_org_member(id) OR owner_id = auth.uid());

DROP POLICY IF EXISTS organizations_create ON public.organizations;
CREATE POLICY organizations_create ON public.organizations
FOR INSERT TO authenticated
WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS organizations_owner_admin_update ON public.organizations;
CREATE POLICY organizations_owner_admin_update ON public.organizations
FOR UPDATE TO authenticated
USING (owner_id = auth.uid() OR public.is_org_admin(id))
WITH CHECK (owner_id = auth.uid() OR public.is_org_admin(id));

DROP POLICY IF EXISTS memberships_own_or_admin_select ON public.organization_memberships;
CREATE POLICY memberships_own_or_admin_select ON public.organization_memberships
FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR public.is_org_admin(organization_id)
);

DROP POLICY IF EXISTS memberships_admin_insert ON public.organization_memberships;
CREATE POLICY memberships_admin_insert ON public.organization_memberships
FOR INSERT TO authenticated
WITH CHECK (
  (user_id = auth.uid() AND EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id = organization_id
      AND o.owner_id = auth.uid()
  ))
  OR public.is_org_admin(organization_id)
);

DROP POLICY IF EXISTS memberships_admin_update ON public.organization_memberships;
CREATE POLICY memberships_admin_update ON public.organization_memberships
FOR UPDATE TO authenticated
USING (public.is_org_admin(organization_id))
WITH CHECK (public.is_org_admin(organization_id));

DROP POLICY IF EXISTS memberships_admin_or_self_delete ON public.organization_memberships;
CREATE POLICY memberships_admin_or_self_delete ON public.organization_memberships
FOR DELETE TO authenticated
USING (
  user_id = auth.uid()
  OR public.is_org_admin(organization_id)
);

DROP POLICY IF EXISTS login_audit_self_insert ON public.login_audit;
CREATE POLICY login_audit_self_insert ON public.login_audit
FOR INSERT TO authenticated
WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS login_audit_self_select ON public.login_audit;
CREATE POLICY login_audit_self_select ON public.login_audit
FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR (
    organization_id IS NOT NULL
    AND public.is_org_admin(organization_id)
  )
);

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.organizations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.organization_memberships TO authenticated;
GRANT SELECT, INSERT ON public.login_audit TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.friendships TO authenticated;

CREATE TABLE IF NOT EXISTS public.direct_messages (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  sender_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  receiver_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body text NOT NULL CHECK (btrim(body) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  delete_after text NOT NULL DEFAULT 'keep',
  expires_at timestamptz
);

ALTER TABLE public.direct_messages
  ADD COLUMN IF NOT EXISTS delete_after text NOT NULL DEFAULT 'keep';
ALTER TABLE public.direct_messages
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE TABLE IF NOT EXISTS public.direct_message_settings (
  user_a uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  user_b uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  delete_after text NOT NULL DEFAULT 'keep'
    CHECK (delete_after IN ('keep', 'minute', 'hour', 'day')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);

DO $retention_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.direct_messages'::regclass
      AND conname = 'direct_messages_delete_after_check'
  ) THEN
    ALTER TABLE public.direct_messages
      ADD CONSTRAINT direct_messages_delete_after_check
      CHECK (delete_after IN ('keep', 'minute', 'hour', 'day'));
  END IF;
END;
$retention_constraint$;

CREATE OR REPLACE FUNCTION public.set_direct_message_expiration()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
  conversation_retention text;
BEGIN
  SELECT s.delete_after INTO conversation_retention
  FROM public.direct_message_settings s
  WHERE s.user_a = LEAST(NEW.sender_id, NEW.receiver_id)
    AND s.user_b = GREATEST(NEW.sender_id, NEW.receiver_id);

  NEW.delete_after := coalesce(conversation_retention, 'keep');
  NEW.created_at := now();
  NEW.expires_at := CASE NEW.delete_after
    WHEN 'minute' THEN NEW.created_at + interval '1 minute'
    WHEN 'hour' THEN NEW.created_at + interval '1 hour'
    WHEN 'day' THEN NEW.created_at + interval '1 day'
    ELSE NULL
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS direct_messages_set_expiration ON public.direct_messages;
CREATE TRIGGER direct_messages_set_expiration
BEFORE INSERT ON public.direct_messages
FOR EACH ROW EXECUTE FUNCTION public.set_direct_message_expiration();

CREATE INDEX IF NOT EXISTS direct_messages_participants_created_idx
  ON public.direct_messages (sender_id, receiver_id, created_at);
CREATE INDEX IF NOT EXISTS direct_messages_receiver_created_idx
  ON public.direct_messages (receiver_id, created_at);
CREATE INDEX IF NOT EXISTS direct_messages_expires_at_idx
  ON public.direct_messages (expires_at)
  WHERE expires_at IS NOT NULL;

ALTER TABLE public.direct_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.direct_message_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS direct_messages_participant_select ON public.direct_messages;
CREATE POLICY direct_messages_participant_select ON public.direct_messages
FOR SELECT TO authenticated
USING (
  (sender_id = auth.uid() OR receiver_id = auth.uid())
  AND (expires_at IS NULL OR expires_at > now())
);

DROP POLICY IF EXISTS direct_messages_friend_insert ON public.direct_messages;
CREATE POLICY direct_messages_friend_insert ON public.direct_messages
FOR INSERT TO authenticated
WITH CHECK (
  sender_id = auth.uid()
  AND receiver_id <> auth.uid()
  AND EXISTS (
    SELECT 1 FROM public.friendships f
    WHERE f.status = 'accepted'
      AND ((f.requester_id = auth.uid() AND f.addressee_id = receiver_id)
        OR (f.addressee_id = auth.uid() AND f.requester_id = receiver_id))
  )
);

GRANT SELECT, INSERT ON public.direct_messages TO authenticated;
GRANT DELETE ON public.direct_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.direct_message_settings TO authenticated;

DROP POLICY IF EXISTS direct_message_settings_friend_select ON public.direct_message_settings;
CREATE POLICY direct_message_settings_friend_select ON public.direct_message_settings
FOR SELECT TO authenticated
USING (
  auth.uid() IN (user_a, user_b)
  AND EXISTS (
    SELECT 1 FROM public.friendships f
    WHERE f.status = 'accepted'
      AND ((f.requester_id = user_a AND f.addressee_id = user_b)
        OR (f.requester_id = user_b AND f.addressee_id = user_a))
  )
);

DROP POLICY IF EXISTS direct_message_settings_friend_insert ON public.direct_message_settings;
CREATE POLICY direct_message_settings_friend_insert ON public.direct_message_settings
FOR INSERT TO authenticated
WITH CHECK (
  auth.uid() IN (user_a, user_b)
  AND EXISTS (
    SELECT 1 FROM public.friendships f
    WHERE f.status = 'accepted'
      AND ((f.requester_id = user_a AND f.addressee_id = user_b)
        OR (f.requester_id = user_b AND f.addressee_id = user_a))
  )
);

DROP POLICY IF EXISTS direct_message_settings_friend_update ON public.direct_message_settings;
CREATE POLICY direct_message_settings_friend_update ON public.direct_message_settings
FOR UPDATE TO authenticated
USING (
  auth.uid() IN (user_a, user_b)
  AND EXISTS (
    SELECT 1 FROM public.friendships f
    WHERE f.status = 'accepted'
      AND ((f.requester_id = user_a AND f.addressee_id = user_b)
        OR (f.requester_id = user_b AND f.addressee_id = user_a))
  )
)
WITH CHECK (
  auth.uid() IN (user_a, user_b)
  AND EXISTS (
    SELECT 1 FROM public.friendships f
    WHERE f.status = 'accepted'
      AND ((f.requester_id = user_a AND f.addressee_id = user_b)
        OR (f.requester_id = user_b AND f.addressee_id = user_a))
  )
);

DROP POLICY IF EXISTS direct_messages_sender_delete ON public.direct_messages;
CREATE POLICY direct_messages_sender_delete ON public.direct_messages
FOR DELETE TO authenticated
USING (sender_id = auth.uid());

CREATE OR REPLACE FUNCTION public.cleanup_expired_direct_messages()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_catalog
AS $$
DECLARE
  removed_count integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;

  DELETE FROM public.direct_messages
  WHERE expires_at IS NOT NULL AND expires_at <= now();
  GET DIAGNOSTICS removed_count = ROW_COUNT;
  RETURN removed_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.cleanup_expired_direct_messages() TO authenticated;

ALTER TABLE public.direct_messages REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'direct_messages'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.direct_messages;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'direct_message_settings'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.direct_message_settings;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'calendar_event_shares'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.calendar_event_shares;
  END IF;
END;
$$;

CREATE EXTENSION IF NOT EXISTS pg_cron;

DO $message_cleanup_schedule$
DECLARE
  existing_job_id bigint;
BEGIN
  SELECT jobid INTO existing_job_id
  FROM cron.job
  WHERE jobname = 'delete-expired-direct-messages';

  IF existing_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(existing_job_id);
  END IF;

  PERFORM cron.schedule(
    'delete-expired-direct-messages',
    '* * * * *',
    'DELETE FROM public.direct_messages WHERE expires_at IS NOT NULL AND expires_at <= now()'
  );
END;
$message_cleanup_schedule$;

-- Restore a safe default for this SQL Editor session.
RESET search_path;
