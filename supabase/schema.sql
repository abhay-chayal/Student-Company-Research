-- Run this whole file in Supabase: SQL Editor -> New query -> paste -> Run.
-- Safe to run again at any time (it only adds what is missing and updates the function).

create table if not exists students (
  id          bigserial primary key,
  roll_key    text not null unique,          -- normalized roll number (UNIQUE = one submission per student)
  roll_no     text not null,
  name        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists companies (
  id          bigserial primary key,
  student_id  bigint not null references students(id) on delete cascade,
  position    smallint not null check (position between 1 and 5),
  name        text not null,                 -- as typed by the student
  name_key    text not null unique,          -- "Microsoft Corporation" -> "microsoft"
  website     text not null,                 -- as typed by the student
  domain_key  text not null unique,          -- amazon.in / amazon.com -> "amazon"
  created_at  timestamptz not null default now(),
  unique (student_id, position)
);

-- Added later: the role the student targets, and where to apply.
alter table companies add column if not exists domain        text not null default '';
alter table companies add column if not exists domain_link   text not null default '';
alter table companies add column if not exists general_link  text not null default '';

-- The three details the HOD asked for on every company (all compulsory in the app).
alter table companies add column if not exists employee_strength text not null default '';   -- a range, e.g. 201-1,000
alter table companies add column if not exists package_lpa       numeric(6,2);               -- fresher package, lakh per annum
alter table companies add column if not exists revenue_amount    numeric(14,2);
alter table companies add column if not exists revenue_unit      text not null default '';   -- Crore | Million | Billion
alter table companies add column if not exists revenue_currency  text not null default '';   -- INR | USD | EUR | GBP | JPY

alter table students add column if not exists email text not null default '';

-- Keeping the five companies current (links expire, openings close):
--   retired_at       a company the student replaced. It is kept, so every student's apply answers for it stay as they were,
--                    and it stays taken (it cannot be chosen again). It is no longer one of the student's five.
--   links_updated_at when the student last changed its links
--   checked_at       when the student last confirmed it: still open, links updated, or newly added
--   replaced_from    the company this one replaced
alter table companies add column if not exists retired_at       timestamptz;
alter table companies add column if not exists links_updated_at timestamptz;
alter table companies add column if not exists checked_at       timestamptz;
alter table companies add column if not exists replaced_from    bigint;
-- five active companies per student: a retired company no longer holds its place
alter table companies drop constraint if exists companies_student_id_position_key;
create unique index if not exists companies_active_position on companies (student_id, position) where retired_at is null;

-- Companies that are already taken before any student starts (the college's existing list).
create table if not exists reserved_companies (
  id        bigserial primary key,
  name      text not null,
  name_key  text not null unique
);

-- Only the server (service role key) may touch the tables. No public access.
alter table students  enable row level security;
alter table companies enable row level security;
alter table reserved_companies enable row level security;

-- One atomic, all-or-nothing submission. Runs one student at a time, so two
-- students submitting the same company at the same instant cannot both win.
drop function if exists submit_entry(text, text, text, jsonb);

create or replace function submit_entry(
  p_roll_no   text,
  p_roll_key  text,
  p_name      text,
  p_email     text,
  p_companies jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student_id bigint;
  v_item       jsonb;
  v_pos        int := 0;
  v_taken      text;
  v_conflicts  jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(7001);

  if exists (select 1 from students where roll_key = p_roll_key) then
    return jsonb_build_object('ok', false, 'roll', true);
  end if;

  -- Check every company first, so the student sees ALL problems at once.
  for v_item in select * from jsonb_array_elements(p_companies) loop
    v_pos := v_pos + 1;

    select name into v_taken from companies
     where name_key = v_item->>'name_key' or domain_key = v_item->>'name_key' limit 1;
    if not found then
      select name into v_taken from reserved_companies
       where name_key = v_item->>'name_key' limit 1;
    end if;
    if found then
      v_conflicts := v_conflicts || jsonb_build_array(
        jsonb_build_object('position', v_pos, 'field', 'name', 'taken', v_taken));
    end if;

    select name into v_taken from companies
     where domain_key = v_item->>'domain_key' or name_key = v_item->>'domain_key' limit 1;
    if not found then
      select name into v_taken from reserved_companies
       where name_key = v_item->>'domain_key' limit 1;
    end if;
    if found then
      v_conflicts := v_conflicts || jsonb_build_array(
        jsonb_build_object('position', v_pos, 'field', 'website', 'taken', v_taken));
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object('ok', false, 'conflicts', v_conflicts);
  end if;

  begin
    insert into students (roll_key, roll_no, name, email)
    values (p_roll_key, p_roll_no, p_name, p_email)
    returning id into v_student_id;

    v_pos := 0;
    for v_item in select * from jsonb_array_elements(p_companies) loop
      v_pos := v_pos + 1;
      insert into companies (student_id, position, name, name_key, website, domain_key,
                             domain, domain_link, general_link,
                             employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency)
      values (v_student_id, v_pos, v_item->>'name', v_item->>'name_key',
              v_item->>'website', v_item->>'domain_key',
              coalesce(v_item->>'domain', ''), coalesce(v_item->>'domain_link', ''),
              coalesce(v_item->>'general_link', ''),
              coalesce(v_item->>'employee_strength', ''), (v_item->>'package_lpa')::numeric, (v_item->>'revenue_amount')::numeric,
              coalesce(v_item->>'revenue_unit', ''), coalesce(v_item->>'revenue_currency', ''));
    end loop;
  exception when unique_violation then
    -- Safety net: the unique constraints refused something. Everything above is rolled back.
    return jsonb_build_object('ok', false, 'race', true);
  end;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function submit_entry(text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function submit_entry(text, text, text, text, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Review of the entries and the "fix my companies" step
-- ---------------------------------------------------------------------------
-- review_status: new | accepted | to_fix | pending | resubmitted
--   accepted    the link was checked and is a specific, open job: locked, students cannot change it
--   to_fix      the link needs to be replaced
--   pending     waiting for a college decision (for example an HR email only)
--   resubmitted the student corrected it; it will be checked again
alter table companies add column if not exists review_status text not null default 'new';
alter table companies add column if not exists review_note   text not null default '';
alter table companies add column if not exists fixed_at      timestamptz;

-- Mentor panel: a person checks every company and approves it or not.
-- mentor_decision: null = no mentor has looked yet | approved | not_approved
alter table companies add column if not exists mentor_decision text;
alter table companies add column if not exists mentor_note     text not null default '';
alter table companies add column if not exists mentor_name     text not null default '';
alter table companies add column if not exists mentor_at       timestamptz;

-- Who decided what, and when. Nothing here is ever deleted, so a wrong click can be traced and undone.
create table if not exists mentor_log (
  id              bigserial primary key,
  at              timestamptz not null default now(),
  mentor_name     text not null,
  roll_key        text not null,
  position        smallint not null,
  company_name    text not null,
  decision        text not null,
  note            text not null default '',
  previous_status text not null default ''
);
alter table mentor_log enable row level security;

-- History of every change a student makes on the fix page: the values the company had BEFORE the
-- change. The admin can look at it and restore an old version (see restore_company).
create table if not exists company_history (
  id            bigserial primary key,
  changed_at    timestamptz not null default now(),
  roll_key      text not null,
  student_name  text not null default '',
  position      smallint not null,
  source        text not null default 'fix',        -- fix = student change, restore = admin restored an older version
  name          text not null,
  name_key      text not null,
  website       text not null default '',
  domain_key    text not null,
  domain        text not null default '',
  domain_link   text not null default '',
  general_link  text not null default '',
  review_status text not null default 'new',
  review_note   text not null default '',
  restored_at   timestamptz
);
create index if not exists company_history_roll on company_history (roll_key, changed_at);

-- Every time a student checks one of their companies: still_open | links | details | replaced
create table if not exists company_checks (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  roll_key   text not null,
  position   smallint not null,
  company_id bigint not null,
  action     text not null
);
create index if not exists company_checks_roll on company_checks (roll_key, at);
alter table company_checks enable row level security;
alter table company_history add column if not exists employee_strength text not null default '';
alter table company_history add column if not exists package_lpa       numeric(6,2);
alter table company_history add column if not exists revenue_amount    numeric(14,2);
alter table company_history add column if not exists revenue_unit      text not null default '';
alter table company_history add column if not exists revenue_currency  text not null default '';
alter table company_history enable row level security;

-- Sets the review result of many companies at once (used by the admin page's Import button).
create or replace function apply_review(p_items jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  with items as (
    select x->>'roll' as roll, x->>'name_key' as name_key, x->>'status' as status, coalesce(x->>'reason', '') as reason
    from jsonb_array_elements(p_items) x
  )
  update companies c
     set review_status = i.status, review_note = i.reason
    from items i
    join students s on s.roll_key = i.roll
   where c.student_id = s.id and c.name_key = i.name_key and c.retired_at is null
     and i.status in ('new', 'accepted', 'to_fix', 'pending', 'resubmitted');
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- A student corrects one company. The roll number and the email must match. The links of every company can be
-- updated (an accepted company stays accepted; a "to fix" one goes back to the mentor); a changed name or website goes through the same uniqueness
-- checks as a new submission (ignoring this company's own old values). Saving with nothing changed = "still open".
drop function if exists fix_company(text, text, integer, text, text, text, text, text, text, text);
create or replace function fix_company(
  p_roll_key text, p_email text, p_position integer,
  p_domain text, p_domain_link text, p_general_link text,
  p_name text default null, p_name_key text default null,
  p_website text default null, p_domain_key text default null,
  p_extras jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student   students%rowtype;
  v_company   companies%rowtype;
  v_taken     text;
  v_conflicts jsonb := '[]'::jsonb;
  v_links     boolean;
  v_changed   boolean;
  v_recheck   boolean;
begin
  perform pg_advisory_xact_lock(7001);

  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;

  select * into v_company from companies where student_id = v_student.id and position = p_position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  -- the links of every company can be updated (they expire); changing the company itself in place is not allowed
  -- once it is accepted (a company is replaced with replace_company instead)
  if v_company.review_status = 'accepted' and ((p_name_key is not null and p_name_key <> v_company.name_key) or (p_domain_key is not null and p_domain_key <> v_company.domain_key)) then
    return jsonb_build_object('ok', false, 'code', 'locked');
  end if;
  v_links := coalesce(p_domain_link, v_company.domain_link) is distinct from v_company.domain_link
          or coalesce(p_general_link, v_company.general_link) is distinct from v_company.general_link;
  v_changed := v_links
          or coalesce(p_domain, v_company.domain) is distinct from v_company.domain
          or (p_name_key is not null and p_name_key <> v_company.name_key)
          or (p_domain_key is not null and p_domain_key <> v_company.domain_key)
          or (p_name is not null and p_name <> v_company.name)
          or (p_website is not null and p_website <> v_company.website)
          or p_extras is not null;
  -- the mentor checks it again only when the company itself changes, or when the mentor had asked for a fix (to_fix)
  -- or had not decided yet on an email-only company (pending). A new link for an accepted company keeps it accepted.
  v_recheck := (p_name_key is not null and p_name_key <> v_company.name_key) or (p_domain_key is not null and p_domain_key <> v_company.domain_key)
            or (p_name is not null and p_name <> v_company.name) or (p_website is not null and p_website <> v_company.website)
            or v_company.review_status in ('to_fix', 'pending');
  if not v_changed then
    -- nothing changed: the student only confirmed that the company is still open
    update companies set checked_at = now() where id = v_company.id;
    insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_company.position, v_company.id, 'still_open');
    return jsonb_build_object('ok', true, 'unchanged', true);
  end if;

  if p_name_key is not null and p_name_key <> v_company.name_key then
    v_taken := null;
    select name into v_taken from companies where id <> v_company.id and (name_key = p_name_key or domain_key = p_name_key) limit 1;
    if v_taken is null then select name into v_taken from reserved_companies where name_key = p_name_key limit 1; end if;
    if v_taken is not null then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'name', 'taken', v_taken));
    end if;
  end if;
  if p_domain_key is not null and p_domain_key <> v_company.domain_key then
    v_taken := null;
    select name into v_taken from companies where id <> v_company.id and (domain_key = p_domain_key or name_key = p_domain_key) limit 1;
    if v_taken is null then select name into v_taken from reserved_companies where name_key = p_domain_key limit 1; end if;
    if v_taken is not null then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'website', 'taken', v_taken));
    end if;
  end if;
  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object('ok', false, 'code', 'conflict', 'conflicts', v_conflicts);
  end if;

  begin
    insert into company_history (roll_key, student_name, position, source, name, name_key, website, domain_key, domain, domain_link, general_link, review_status, review_note,
                                 employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency)
    values (v_student.roll_key, v_student.name, v_company.position, 'fix', v_company.name, v_company.name_key, v_company.website, v_company.domain_key,
            v_company.domain, v_company.domain_link, v_company.general_link, v_company.review_status, v_company.review_note,
            v_company.employee_strength, v_company.package_lpa, v_company.revenue_amount, v_company.revenue_unit, v_company.revenue_currency);
    update companies set
      mentor_decision   = case when v_recheck or p_extras is not null then null else mentor_decision end,
      employee_strength = coalesce(p_extras->>'employee_strength', employee_strength),
      package_lpa       = coalesce((p_extras->>'package_lpa')::numeric, package_lpa),
      revenue_amount    = coalesce((p_extras->>'revenue_amount')::numeric, revenue_amount),
      revenue_unit      = coalesce(p_extras->>'revenue_unit', revenue_unit),
      revenue_currency  = coalesce(p_extras->>'revenue_currency', revenue_currency),
      domain       = coalesce(p_domain, domain),
      domain_link  = coalesce(p_domain_link, domain_link),
      general_link = coalesce(p_general_link, general_link),
      name         = coalesce(p_name, name),
      name_key     = coalesce(p_name_key, name_key),
      website      = coalesce(p_website, website),
      domain_key   = coalesce(p_domain_key, domain_key),
      review_status = case when v_recheck then 'resubmitted' else review_status end,
      fixed_at     = now(),
      links_updated_at = case when v_links then now() else links_updated_at end,
      checked_at   = now()
    where id = v_company.id;
    insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_company.position, v_company.id, case when v_links then 'links' else 'details' end);
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'race');
  end;

  return jsonb_build_object('ok', true);
end;
$$;

-- A student saves the three details of one company. Allowed for every company, accepted ones included
-- (the links and the company itself stay locked). The roll number and the email must match.
create or replace function save_details(
  p_roll_key text, p_email text, p_position integer, p_extras jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student students%rowtype;
  v_company companies%rowtype;
begin
  perform pg_advisory_xact_lock(7001);
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  select * into v_company from companies where student_id = v_student.id and position = p_position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;

  insert into company_history (roll_key, student_name, position, source, name, name_key, website, domain_key, domain, domain_link, general_link, review_status, review_note,
                               employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency)
  values (v_student.roll_key, v_student.name, v_company.position, 'details', v_company.name, v_company.name_key, v_company.website, v_company.domain_key,
          v_company.domain, v_company.domain_link, v_company.general_link, v_company.review_status, v_company.review_note,
          v_company.employee_strength, v_company.package_lpa, v_company.revenue_amount, v_company.revenue_unit, v_company.revenue_currency);
  update companies set
    mentor_decision   = null,
    employee_strength = p_extras->>'employee_strength',
    package_lpa       = (p_extras->>'package_lpa')::numeric,
    revenue_amount    = (p_extras->>'revenue_amount')::numeric,
    revenue_unit      = p_extras->>'revenue_unit',
    revenue_currency  = p_extras->>'revenue_currency'
  where id = v_company.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- A mentor approves or does not approve one company. Approving makes it Accepted (locked for the student);
-- not approving makes it "To fix" with the mentor's reason, which the student reads on the fix page.
create or replace function mentor_decide(
  p_roll_key text, p_position integer, p_decision text, p_note text, p_mentor text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student students%rowtype;
  v_company companies%rowtype;
  v_note    text := left(btrim(coalesce(p_note, '')), 300);
  v_mentor  text := left(btrim(coalesce(p_mentor, '')), 40);
begin
  if p_decision not in ('approved', 'not_approved') then return jsonb_build_object('ok', false, 'code', 'decision'); end if;
  if length(v_mentor) < 2 then return jsonb_build_object('ok', false, 'code', 'mentor'); end if;
  if p_decision = 'not_approved' and length(v_note) < 3 then return jsonb_build_object('ok', false, 'code', 'note'); end if;

  perform pg_advisory_xact_lock(7001);
  select * into v_student from students where roll_key = p_roll_key;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  select * into v_company from companies where student_id = v_student.id and position = p_position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  if p_decision = 'approved' and not (v_company.employee_strength <> '' and v_company.package_lpa is not null
       and v_company.revenue_amount is not null and v_company.revenue_unit <> '' and v_company.revenue_currency <> '') then
    return jsonb_build_object('ok', false, 'code', 'details');
  end if;

  insert into mentor_log (mentor_name, roll_key, position, company_name, decision, note, previous_status)
  values (v_mentor, v_student.roll_key, v_company.position, v_company.name, p_decision, case when p_decision = 'approved' then '' else v_note end, v_company.review_status);

  update companies set
    mentor_decision = p_decision,
    mentor_note     = case when p_decision = 'approved' then '' else v_note end,
    mentor_name     = v_mentor,
    mentor_at       = now(),
    review_status   = case when p_decision = 'approved' then 'accepted' else 'to_fix' end,
    review_note     = case when p_decision = 'approved' then '' else v_note end
  where id = v_company.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Admin: put a company back to the values saved in one history row. The current values are saved to
-- the history first, so a restore can itself be undone. The old name and website must still be free.
create or replace function restore_company(p_history_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  h           company_history%rowtype;
  v_student   students%rowtype;
  v_company   companies%rowtype;
  v_taken     text;
  v_conflicts jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(7001);

  select * into h from company_history where id = p_history_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  -- a replaced company is kept as it was (with every apply answer); putting it back in place would overwrite the new company
  if h.source = 'replace' then return jsonb_build_object('ok', false, 'code', 'replaced'); end if;
  select * into v_student from students where roll_key = h.roll_key;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  select * into v_company from companies where student_id = v_student.id and position = h.position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;

  if h.name_key <> v_company.name_key then
    v_taken := null;
    select name into v_taken from companies where id <> v_company.id and (name_key = h.name_key or domain_key = h.name_key) limit 1;
    if v_taken is null then select name into v_taken from reserved_companies where name_key = h.name_key limit 1; end if;
    if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'name', 'taken', v_taken)); end if;
  end if;
  if h.domain_key <> v_company.domain_key then
    v_taken := null;
    select name into v_taken from companies where id <> v_company.id and (domain_key = h.domain_key or name_key = h.domain_key) limit 1;
    if v_taken is null then select name into v_taken from reserved_companies where name_key = h.domain_key limit 1; end if;
    if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'website', 'taken', v_taken)); end if;
  end if;
  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object('ok', false, 'code', 'conflict', 'conflicts', v_conflicts);
  end if;

  begin
    insert into company_history (roll_key, student_name, position, source, name, name_key, website, domain_key, domain, domain_link, general_link, review_status, review_note,
                                 employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency)
    values (v_student.roll_key, v_student.name, v_company.position, 'restore', v_company.name, v_company.name_key, v_company.website, v_company.domain_key,
            v_company.domain, v_company.domain_link, v_company.general_link, v_company.review_status, v_company.review_note,
            v_company.employee_strength, v_company.package_lpa, v_company.revenue_amount, v_company.revenue_unit, v_company.revenue_currency);
    update companies set
      name = h.name, name_key = h.name_key, website = h.website, domain_key = h.domain_key,
      domain = h.domain, domain_link = h.domain_link, general_link = h.general_link,
      employee_strength = h.employee_strength, package_lpa = h.package_lpa, revenue_amount = h.revenue_amount,
      revenue_unit = h.revenue_unit, revenue_currency = h.revenue_currency,
      review_status = h.review_status, review_note = h.review_note
    where id = v_company.id;
    update company_history set restored_at = now() where id = h.id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'race');
  end;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function apply_review(jsonb) from public, anon, authenticated;
grant execute on function apply_review(jsonb) to service_role;
revoke all on function mentor_decide(text, integer, text, text, text) from public, anon, authenticated;
grant execute on function mentor_decide(text, integer, text, text, text) to service_role;
revoke all on function save_details(text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function save_details(text, text, integer, jsonb) to service_role;
revoke all on function restore_company(bigint) from public, anon, authenticated;
grant execute on function restore_company(bigint) to service_role;
revoke all on function fix_company(text, text, integer, text, text, text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function fix_company(text, text, integer, text, text, text, text, text, text, text, jsonb) to service_role;


-- ---------------------------------------------------------------------------
-- Daily companies for students to apply to ("apply" page)
-- ---------------------------------------------------------------------------
-- Every day five students' companies are published (CS first, then IT, then AI & DS, in roll-number order).
-- A student opens a link, then tells us what happened. Everything is kept per student and per company so the
-- companies and the students can be analysed later.
create table if not exists apply_batches (
  id           bigserial primary key,
  batch_date   date not null unique,                 -- one batch per day (Indian date)
  branch       text not null,
  source       text not null default 'manual',       -- auto (the daily job) | manual (published from the admin page)
  published_at timestamptz not null default now()
);

create table if not exists apply_items (
  id               bigserial primary key,
  batch_id         bigint not null references apply_batches(id) on delete cascade,
  company_id       bigint not null references companies(id) on delete cascade,
  student_roll_key text not null,                    -- the student who submitted the company
  position         smallint not null,
  unique (batch_id, company_id)
);
create index if not exists apply_items_company on apply_items (company_id);

-- a student opened a link of a company (link_kind: domain | fresher)
create table if not exists apply_clicks (
  roll_key   text not null,                          -- the student who clicked
  company_id bigint not null references companies(id) on delete cascade,
  link_kind  text not null,
  first_at   timestamptz not null default now(),
  last_at    timestamptz not null default now(),
  clicks     integer not null default 1,
  primary key (roll_key, company_id, link_kind)
);

-- what the student says happened: applied | could_not | not_interested
create table if not exists apply_responses (
  roll_key       text not null,
  company_id     bigint not null references companies(id) on delete cascade,
  batch_id       bigint references apply_batches(id) on delete set null,
  response       text not null,
  reason         text not null default '',           -- for could_not: link_not_working | job_closed | no_relevant_opening | other
  note           text not null default '',
  first_click_at timestamptz,
  answered_at    timestamptz not null default now(),
  changes        integer not null default 0,
  primary key (roll_key, company_id)
);

-- every answer ever given, including changed ones
create table if not exists apply_response_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  roll_key   text not null,
  company_id bigint not null,
  response   text not null,
  reason     text not null default '',
  note       text not null default ''
);

alter table apply_batches      enable row level security;
alter table apply_items        enable row level security;
alter table apply_clicks       enable row level security;
alter table apply_responses    enable row level security;
alter table apply_response_log enable row level security;

-- Publish one batch: the companies of the given students (already chosen and ordered by the app).
-- Safe to call twice for the same date: the second call changes nothing.
create or replace function apply_publish(p_date date, p_branch text, p_rolls text[], p_source text default 'manual')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_batch bigint;
  v_count integer;
begin
  perform pg_advisory_xact_lock(7001);
  select id into v_batch from apply_batches where batch_date = p_date;
  if found then return jsonb_build_object('ok', true, 'existing', true, 'batch_id', v_batch); end if;
  if p_rolls is null or array_length(p_rolls, 1) is null then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  if exists (select 1 from apply_items where student_roll_key = any (p_rolls)) then
    return jsonb_build_object('ok', false, 'code', 'already');   -- a student of this window was published before
  end if;

  insert into apply_batches (batch_date, branch, source) values (p_date, p_branch, coalesce(p_source, 'manual')) returning id into v_batch;
  insert into apply_items (batch_id, company_id, student_roll_key, position)
  select v_batch, c.id, s.roll_key, c.position
    from unnest(p_rolls) with ordinality as r(roll_key, ord)
    join students s on s.roll_key = r.roll_key
    join companies c on c.student_id = s.id and c.retired_at is null
   order by r.ord, c.position;
  get diagnostics v_count = row_count;
  if v_count = 0 then
    delete from apply_batches where id = v_batch;
    return jsonb_build_object('ok', false, 'code', 'empty');
  end if;
  return jsonb_build_object('ok', true, 'batch_id', v_batch, 'companies', v_count);
end;
$$;

-- Publishes every company of every student that is not published yet, in one batch. (What a student can see is decided by the
-- apply page's API: all links of CS, IT and AI & DS students, and only the tech-related roles of the other branches.) Safe to run twice: the
-- second time there is nothing left, so nothing changes.
create or replace function apply_publish_all(p_source text default 'manual')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_batch bigint;
  v_date  date;
  v_count integer;
begin
  perform pg_advisory_xact_lock(7001);
  if not exists (
    select 1 from companies c join students s on s.id = c.student_id
     where c.retired_at is null and not exists (select 1 from apply_items i where i.company_id = c.id)
  ) then
    return jsonb_build_object('ok', true, 'companies', 0);
  end if;
  select coalesce(max(batch_date), (now() at time zone 'Asia/Kolkata')::date) + 1 into v_date from apply_batches;
  insert into apply_batches (batch_date, branch, source) values (v_date, 'ALL', coalesce(p_source, 'manual')) returning id into v_batch;
  insert into apply_items (batch_id, company_id, student_roll_key, position)
  select v_batch, c.id, s.roll_key, c.position
    from companies c join students s on s.id = c.student_id
   where c.retired_at is null and not exists (select 1 from apply_items i where i.company_id = c.id)
   order by s.roll_key, c.position;
  get diagnostics v_count = row_count;
  return jsonb_build_object('ok', true, 'batch_id', v_batch, 'companies', v_count);
end;
$$;

-- A student opened a link. The roll number and the email must match (the same check as the fix page).
create or replace function apply_record_click(p_roll_key text, p_email text, p_company_id bigint, p_link_kind text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_student students%rowtype;
begin
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  if p_link_kind not in ('domain', 'fresher') then return jsonb_build_object('ok', false, 'code', 'link'); end if;
  if not exists (select 1 from apply_items where company_id = p_company_id) then
    return jsonb_build_object('ok', false, 'code', 'missing');   -- only published companies
  end if;
  if exists (select 1 from companies where id = p_company_id and retired_at is not null) then
    return jsonb_build_object('ok', false, 'code', 'missing');   -- a replaced company takes no new clicks
  end if;
  insert into apply_clicks (roll_key, company_id, link_kind) values (p_roll_key, p_company_id, p_link_kind)
  on conflict (roll_key, company_id, link_kind) do update set last_at = now(), clicks = apply_clicks.clicks + 1;
  return jsonb_build_object('ok', true);
end;
$$;

-- A student says what happened. It needs a click on that company first, and a reason when they could not apply.
create or replace function apply_save_response(p_roll_key text, p_email text, p_company_id bigint, p_response text, p_reason text, p_note text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student students%rowtype;
  v_first   timestamptz;
  v_batch   bigint;
  v_old     apply_responses%rowtype;
  v_reason  text := coalesce(p_reason, '');
  v_note    text := left(btrim(coalesce(p_note, '')), 300);
begin
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  if p_response not in ('applied', 'could_not', 'not_interested') then return jsonb_build_object('ok', false, 'code', 'response'); end if;
  if p_response = 'could_not' and v_reason not in ('link_not_working', 'job_closed', 'no_relevant_opening', 'other') then
    return jsonb_build_object('ok', false, 'code', 'reason');
  end if;
  if p_response <> 'could_not' then v_reason := ''; end if;
  select batch_id into v_batch from apply_items where company_id = p_company_id order by id limit 1;
  if v_batch is null then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  if exists (select 1 from companies where id = p_company_id and retired_at is not null) then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  select min(first_at) into v_first from apply_clicks where roll_key = p_roll_key and company_id = p_company_id;
  if v_first is null then return jsonb_build_object('ok', false, 'code', 'click_first'); end if;

  select * into v_old from apply_responses where roll_key = p_roll_key and company_id = p_company_id;
  if found then
    update apply_responses
       set response = p_response, reason = v_reason, note = v_note, answered_at = now(),
           changes = changes + case when v_old.response <> p_response or v_old.reason <> v_reason then 1 else 0 end
     where roll_key = p_roll_key and company_id = p_company_id;
  else
    insert into apply_responses (roll_key, company_id, batch_id, response, reason, note, first_click_at)
    values (p_roll_key, p_company_id, v_batch, p_response, v_reason, v_note, v_first);
  end if;
  insert into apply_response_log (roll_key, company_id, response, reason, note) values (p_roll_key, p_company_id, p_response, v_reason, v_note);
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function apply_publish_all(text) from public, anon, authenticated;
grant execute on function apply_publish_all(text) to service_role;
revoke all on function apply_publish(date, text, text[], text) from public, anon, authenticated;
grant execute on function apply_publish(date, text, text[], text) to service_role;
revoke all on function apply_record_click(text, text, bigint, text) from public, anon, authenticated;
grant execute on function apply_record_click(text, text, bigint, text) to service_role;
revoke all on function apply_save_response(text, text, bigint, text, text, text) from public, anon, authenticated;
grant execute on function apply_save_response(text, text, bigint, text, text, text) to service_role;

-- ---- Mentor check of each student's apply report ----
-- One row per student: the latest decision. Every decision is also kept in the log.
-- snapshot = the report's numbers at the moment of the decision (total, applied, could_not, not_interested, opened_only).
create table if not exists apply_report_reviews (
  roll_key    text primary key,
  decision    text not null check (decision in ('approved', 'returned')),
  note        text not null default '',
  mentor_name text not null,
  decided_at  timestamptz not null default now(),
  snapshot    jsonb not null default '{}'::jsonb
);
create table if not exists apply_report_review_log (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  roll_key    text not null,
  decision    text not null,
  note        text not null default '',
  mentor_name text not null,
  snapshot    jsonb not null default '{}'::jsonb
);
alter table apply_report_reviews    enable row level security;
alter table apply_report_review_log enable row level security;

create or replace function apply_report_decide(p_roll_key text, p_decision text, p_note text, p_mentor text, p_snapshot jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_mentor text := left(btrim(coalesce(p_mentor, '')), 40);
  v_note   text := left(btrim(coalesce(p_note, '')), 300);
begin
  if p_decision not in ('approved', 'returned') then return jsonb_build_object('ok', false, 'code', 'decision'); end if;
  if length(v_mentor) < 2 then return jsonb_build_object('ok', false, 'code', 'mentor'); end if;
  if p_decision = 'returned' and length(v_note) < 3 then return jsonb_build_object('ok', false, 'code', 'note'); end if;
  if not exists (select 1 from students where roll_key = p_roll_key) then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  insert into apply_report_reviews (roll_key, decision, note, mentor_name, decided_at, snapshot)
  values (p_roll_key, p_decision, v_note, v_mentor, now(), coalesce(p_snapshot, '{}'::jsonb))
  on conflict (roll_key) do update
     set decision = excluded.decision, note = excluded.note, mentor_name = excluded.mentor_name, decided_at = excluded.decided_at, snapshot = excluded.snapshot;
  insert into apply_report_review_log (roll_key, decision, note, mentor_name, snapshot)
  values (p_roll_key, p_decision, v_note, v_mentor, coalesce(p_snapshot, '{}'::jsonb));
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function apply_report_decide(text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function apply_report_decide(text, text, text, text, jsonb) to service_role;

-- ---- Keeping the five companies current ----
-- The student confirms that a company's links still work and it still takes applications.
create or replace function confirm_company(p_roll_key text, p_email text, p_position integer)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student students%rowtype;
  v_company companies%rowtype;
begin
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  select * into v_company from companies where student_id = v_student.id and position = p_position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  update companies set checked_at = now() where id = v_company.id;
  insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_company.position, v_company.id, 'still_open');
  return jsonb_build_object('ok', true);
end;
$$;

-- The student replaces one company (no opening left) with a new one. The old company is retired, not changed, so every
-- student's apply answers for it stay exactly as they were. The new company needs every field (the app checks them all first),
-- goes through the same uniqueness checks as a new submission, and waits for the mentor's check.
create or replace function replace_company(p_roll_key text, p_email text, p_position integer, p_company jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student   students%rowtype;
  v_old       companies%rowtype;
  v_new       bigint;
  v_taken     text;
  v_conflicts jsonb := '[]'::jsonb;
  v_name_key  text := p_company->>'name_key';
  v_dom_key   text := p_company->>'domain_key';
begin
  perform pg_advisory_xact_lock(7001);
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  select * into v_old from companies where student_id = v_student.id and position = p_position and retired_at is null;
  if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  if coalesce(p_company->>'name', '') = '' or coalesce(v_name_key, '') = '' or coalesce(p_company->>'website', '') = '' or coalesce(v_dom_key, '') = ''
     or coalesce(p_company->>'domain', '') = '' or (coalesce(p_company->>'domain_link', '') = '' and coalesce(p_company->>'general_link', '') = '')
     or coalesce(p_company->>'employee_strength', '') = '' or p_company->>'package_lpa' is null or p_company->>'revenue_amount' is null
     or coalesce(p_company->>'revenue_unit', '') = '' or coalesce(p_company->>'revenue_currency', '') = '' then
    return jsonb_build_object('ok', false, 'code', 'incomplete');
  end if;

  -- taken by any company (a retired one too) or on the college list?
  select name into v_taken from companies where name_key = v_name_key or domain_key = v_name_key limit 1;
  if v_taken is null then select name into v_taken from reserved_companies where name_key = v_name_key limit 1; end if;
  if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'name', 'taken', v_taken)); end if;
  v_taken := null;
  select name into v_taken from companies where domain_key = v_dom_key or name_key = v_dom_key limit 1;
  if v_taken is null then select name into v_taken from reserved_companies where name_key = v_dom_key limit 1; end if;
  if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'website', 'taken', v_taken)); end if;
  if jsonb_array_length(v_conflicts) > 0 then return jsonb_build_object('ok', false, 'code', 'conflict', 'conflicts', v_conflicts); end if;

  begin
    insert into company_history (roll_key, student_name, position, source, name, name_key, website, domain_key, domain, domain_link, general_link, review_status, review_note,
                                 employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency)
    values (v_student.roll_key, v_student.name, v_old.position, 'replace', v_old.name, v_old.name_key, v_old.website, v_old.domain_key,
            v_old.domain, v_old.domain_link, v_old.general_link, v_old.review_status, v_old.review_note,
            v_old.employee_strength, v_old.package_lpa, v_old.revenue_amount, v_old.revenue_unit, v_old.revenue_currency);
    update companies set retired_at = now() where id = v_old.id;
    insert into companies (student_id, position, name, name_key, website, domain_key, domain, domain_link, general_link,
                           employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency,
                           review_status, review_note, checked_at, links_updated_at, replaced_from)
    values (v_student.id, v_old.position, p_company->>'name', v_name_key, p_company->>'website', v_dom_key, p_company->>'domain',
            coalesce(p_company->>'domain_link', ''), coalesce(p_company->>'general_link', ''),
            p_company->>'employee_strength', (p_company->>'package_lpa')::numeric, (p_company->>'revenue_amount')::numeric,
            p_company->>'revenue_unit', p_company->>'revenue_currency',
            'new', '', now(), now(), v_old.id)
    returning id into v_new;
    insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_old.position, v_new, 'replaced');
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'race');
  end;
  return jsonb_build_object('ok', true, 'company_id', v_new, 'retired_id', v_old.id);
end;
$$;
revoke all on function confirm_company(text, text, integer) from public, anon, authenticated;
grant execute on function confirm_company(text, text, integer) to service_role;
revoke all on function replace_company(text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function replace_company(text, text, integer, jsonb) to service_role;

-- ---- A fast list for the mentor's "Apply reports" ----
-- One row per student with the counts already worked out, so the mentor page does not have to download every click and answer.
-- total = companies the student opened or answered (only companies that are on the apply page); the three answers are counted from apply_responses.
create or replace function apply_report_summary()
returns table (roll_key text, roll_no text, total integer, applied integer, could_not integer, not_interested integer, last_activity timestamptz)
language sql stable security definer set search_path = public as $$
  with pub as (select distinct company_id from apply_items),
  c as (select k.roll_key, k.company_id, k.first_at as t from apply_clicks k where k.company_id in (select company_id from pub)),
  r as (select a.roll_key, a.company_id, a.response, a.answered_at as t from apply_responses a where a.company_id in (select company_id from pub)),
  ids as (select c.roll_key, c.company_id from c union select r.roll_key, r.company_id from r),
  act as (select x.roll_key, max(x.t) as t from (select c.roll_key, c.t from c union all select r.roll_key, r.t from r) x group by x.roll_key),
  n as (
    select i.roll_key,
           count(*)::integer as total,
           (count(*) filter (where r.response = 'applied'))::integer as applied,
           (count(*) filter (where r.response = 'could_not'))::integer as could_not,
           (count(*) filter (where r.response = 'not_interested'))::integer as not_interested
    from ids i left join r on r.roll_key = i.roll_key and r.company_id = i.company_id
    group by i.roll_key
  )
  select s.roll_key, s.roll_no, coalesce(n.total, 0), coalesce(n.applied, 0), coalesce(n.could_not, 0), coalesce(n.not_interested, 0), act.t
  from students s left join n on n.roll_key = s.roll_key left join act on act.roll_key = s.roll_key;
$$;
revoke all on function apply_report_summary() from public, anon, authenticated;
grant execute on function apply_report_summary() to service_role;

notify pgrst, 'reload schema';

-- ---- Adding companies (up to 10 per student), the student's declaration, no mentor approval ----
-- A student can add more companies (6th, 7th ... up to 10 in all, expired ones included). A company added this way is live at once:
-- review_status 'accepted', no mentor step. When a company has no opening left, the student can mark it expired (it is retired: hidden
-- from the apply page, every apply answer kept) in the same step as adding the next one.
alter table companies drop constraint if exists companies_position_check;
alter table companies add constraint companies_position_check check (position between 1 and 10);
-- when the student ticked "the links I gave are working and public, and I am responsible for them"
alter table companies add column if not exists declared_at timestamptz;

create or replace function add_company(p_roll_key text, p_email text, p_company jsonb, p_expire_position integer default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student   students%rowtype;
  v_old       companies%rowtype;
  v_new       bigint;
  v_pos       integer;
  v_taken     text;
  v_conflicts jsonb := '[]'::jsonb;
  v_name_key  text := p_company->>'name_key';
  v_dom_key   text := p_company->>'domain_key';
begin
  perform pg_advisory_xact_lock(7001);
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  select coalesce(max(position), 0) + 1 into v_pos from companies where student_id = v_student.id;
  if (select count(*) from companies where student_id = v_student.id) >= 10 then
    return jsonb_build_object('ok', false, 'code', 'limit');
  end if;
  if p_expire_position is not null then
    select * into v_old from companies where student_id = v_student.id and position = p_expire_position and retired_at is null;
    if not found then return jsonb_build_object('ok', false, 'code', 'missing'); end if;
  end if;
  if coalesce(p_company->>'name', '') = '' or coalesce(v_name_key, '') = '' or coalesce(p_company->>'website', '') = '' or coalesce(v_dom_key, '') = ''
     or coalesce(p_company->>'domain', '') = '' or (coalesce(p_company->>'domain_link', '') = '' and coalesce(p_company->>'general_link', '') = '')
     or coalesce(p_company->>'employee_strength', '') = '' or p_company->>'package_lpa' is null or p_company->>'revenue_amount' is null
     or coalesce(p_company->>'revenue_unit', '') = '' or coalesce(p_company->>'revenue_currency', '') = '' then
    return jsonb_build_object('ok', false, 'code', 'incomplete');
  end if;

  select name into v_taken from companies where name_key = v_name_key or domain_key = v_name_key limit 1;
  if v_taken is null then select name into v_taken from reserved_companies where name_key = v_name_key limit 1; end if;
  if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'name', 'taken', v_taken)); end if;
  v_taken := null;
  select name into v_taken from companies where domain_key = v_dom_key or name_key = v_dom_key limit 1;
  if v_taken is null then select name into v_taken from reserved_companies where name_key = v_dom_key limit 1; end if;
  if v_taken is not null then v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field', 'website', 'taken', v_taken)); end if;
  if jsonb_array_length(v_conflicts) > 0 then return jsonb_build_object('ok', false, 'code', 'conflict', 'conflicts', v_conflicts); end if;

  begin
    insert into companies (student_id, position, name, name_key, website, domain_key, domain, domain_link, general_link,
                           employee_strength, package_lpa, revenue_amount, revenue_unit, revenue_currency,
                           review_status, review_note, checked_at, links_updated_at, declared_at, replaced_from)
    values (v_student.id, v_pos, p_company->>'name', v_name_key, p_company->>'website', v_dom_key, p_company->>'domain',
            coalesce(p_company->>'domain_link', ''), coalesce(p_company->>'general_link', ''),
            p_company->>'employee_strength', (p_company->>'package_lpa')::numeric, (p_company->>'revenue_amount')::numeric,
            p_company->>'revenue_unit', p_company->>'revenue_currency',
            'accepted', '', now(), now(), now(), v_old.id)
    returning id into v_new;
    insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_pos, v_new, 'added');
    if p_expire_position is not null then
      update companies set retired_at = now(), checked_at = now() where id = v_old.id;
      insert into company_checks (roll_key, position, company_id, action) values (v_student.roll_key, v_old.position, v_old.id, 'expired');
    end if;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'race');
  end;
  return jsonb_build_object('ok', true, 'company_id', v_new, 'position', v_pos);
end;
$$;

-- The student's tick on the declaration, for the companies they just saved
create or replace function record_declaration(p_roll_key text, p_email text, p_positions integer[])
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_student students%rowtype;
begin
  select * into v_student from students where roll_key = p_roll_key;
  if not found or v_student.email = '' or lower(v_student.email) <> lower(p_email) then
    return jsonb_build_object('ok', false, 'code', 'identity');
  end if;
  update companies set declared_at = now() where student_id = v_student.id and retired_at is null and position = any(p_positions);
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function add_company(text, text, jsonb, integer) from public, anon, authenticated;
grant execute on function add_company(text, text, jsonb, integer) to service_role;
revoke all on function record_declaration(text, text, integer[]) from public, anon, authenticated;
grant execute on function record_declaration(text, text, integer[]) to service_role;

notify pgrst, 'reload schema';
