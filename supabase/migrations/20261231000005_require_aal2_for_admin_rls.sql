-- Require MFA assurance level aal2 ((auth.jwt() ->> 'aal') = 'aal2') on all admin RLS policies
-- in both public and storage schemas. Preserves public.has_role() itself so client UI can still
-- detect admin accounts before MFA challenge and prompt for verification.

DO $$
DECLARE
  pol record;
  new_qual text;
  new_check text;
  roles_sql text;
  cmd_sql text;
  ddl text;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
    FROM pg_policies
    WHERE schemaname IN ('public', 'storage')
      AND (
        (qual IS NOT NULL AND qual ILIKE '%has_role%' AND qual ILIKE '%admin%' AND qual NOT ILIKE '%aal2%')
        OR (with_check IS NOT NULL AND with_check ILIKE '%has_role%' AND with_check ILIKE '%admin%' AND with_check NOT ILIKE '%aal2%')
      )
  LOOP
    new_qual := pol.qual;
    new_check := pol.with_check;

    IF new_qual IS NOT NULL AND new_qual ILIKE '%has_role%' AND new_qual ILIKE '%admin%' AND new_qual NOT ILIKE '%aal2%' THEN
      new_qual := regexp_replace(
        new_qual,
        '((?:public\.)?has_role\s*\(\s*auth\.uid\s*\(\s*\)\s*,\s*''admin''(?:::(?:public\.)?app_role)?\s*\))',
        '(\1 AND (auth.jwt() ->> ''aal'') = ''aal2'')',
        'gi'
      );
    END IF;

    IF new_check IS NOT NULL AND new_check ILIKE '%has_role%' AND new_check ILIKE '%admin%' AND new_check NOT ILIKE '%aal2%' THEN
      new_check := regexp_replace(
        new_check,
        '((?:public\.)?has_role\s*\(\s*auth\.uid\s*\(\s*\)\s*,\s*''admin''(?:::(?:public\.)?app_role)?\s*\))',
        '(\1 AND (auth.jwt() ->> ''aal'') = ''aal2'')',
        'gi'
      );
    END IF;

    SELECT string_agg(
      CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END,
      ', '
    ) INTO roles_sql
    FROM unnest(pol.roles) AS r;

    cmd_sql := CASE pol.cmd
      WHEN 'r' THEN 'SELECT'
      WHEN 'a' THEN 'INSERT'
      WHEN 'w' THEN 'UPDATE'
      WHEN 'd' THEN 'DELETE'
      WHEN '*' THEN 'ALL'
      ELSE pol.cmd
    END;

    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);

    ddl := format(
      'CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s',
      pol.policyname,
      pol.schemaname,
      pol.tablename,
      CASE WHEN upper(pol.permissive) = 'PERMISSIVE' THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
      cmd_sql,
      COALESCE(roles_sql, 'PUBLIC')
    );

    IF new_qual IS NOT NULL THEN
      ddl := ddl || ' USING (' || new_qual || ')';
    END IF;
    IF new_check IS NOT NULL THEN
      ddl := ddl || ' WITH CHECK (' || new_check || ')';
    END IF;

    EXECUTE ddl;
  END LOOP;
END $$;
