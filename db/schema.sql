-- =============================================================================
-- Vocal - Full database schema (auto-generated)
-- Generated: 2026-12-13T10:35:14.587Z
-- Source: db/migrations/*.sql (34 files)
--
-- Run this ENTIRE file in one go (pgAdmin Query Tool → Execute/▶).
-- Do NOT run migration files one by one.
-- =============================================================================

-- Required on plain Postgres (RDS / pgAdmin). Managed platforms that provide an auth schema do this natively.
create schema if not exists auth;

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;


-- >>> 001_initial_schema.sql

-- =============================================================================
-- Vocal - Initial Schema Migration
-- Version: 001
-- Scope: Prototype → V1 foundation
-- =============================================================================

-- Enable required extensions
create extension if not exists "uuid-ossp";
create extension if not exists "pg_trgm"; -- for fast text search

-- =============================================================================
-- 1. ORGANIZATION AND CONFIGURATION
-- =============================================================================

create table organizations (
  id          uuid primary key default uuid_generate_v4(),
  name        text not null,
  slug        text not null unique,
  active      boolean not null default true,
  metadata    jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table organization_settings (
  id                       uuid primary key default uuid_generate_v4(),
  organization_id          uuid not null references organizations(id) on delete cascade,
  acceptance_sla_minutes   int not null default 15,
  first_contact_sla_hours  int not null default 1,
  resolution_plan_sla_hours int not null default 24,
  max_assignment_attempts  int not null default 3,
  telegram_bot_username    text,
  settings_json            jsonb,
  updated_at               timestamptz not null default now(),
  unique(organization_id)
);

-- =============================================================================
-- 2. TERRITORY MODEL (configurable hierarchy, not hardcoded)
-- =============================================================================

create table territory_level_definitions (
  id              uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  level_order     int not null,   -- 1 = top (e.g. Country), higher = deeper
  label           text not null,  -- e.g. "State", "District", "Ward"
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  unique(organization_id, level_order)
);

create table territories (
  id                   uuid primary key default uuid_generate_v4(),
  organization_id      uuid not null references organizations(id) on delete cascade,
  name                 text not null,
  code                 text,
  level_definition_id  uuid not null references territory_level_definitions(id),
  parent_territory_id  uuid references territories(id),
  centroid_lat         double precision,
  centroid_lng         double precision,
  active               boolean not null default true,
  metadata_json        jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create index territories_org_idx on territories(organization_id);
create index territories_parent_idx on territories(parent_territory_id);

-- =============================================================================
-- 3. USERS, ROLES, AND ACCESS
-- =============================================================================

-- Role definitions (seeded below)
create table roles (
  id          uuid primary key default uuid_generate_v4(),
  name        text not null unique,  -- 'super_admin', 'central_support', 'state_leader', 'district_leader', 'ground_worker'
  display_name text not null,
  description text,
  active      boolean not null default true
);

-- Internal user profiles (mapped from Clerk user IDs)
create table users (
  id              uuid primary key default uuid_generate_v4(),
  clerk_user_id   text unique,           -- Clerk's user ID
  organization_id uuid not null references organizations(id),
  full_name       text not null,
  phone           text,
  email           text,
  role_id         uuid not null references roles(id),
  active          boolean not null default false, -- requires activation by central support
  approved_by     uuid references users(id),
  approved_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  last_login_at   timestamptz,
  metadata_json   jsonb
);

create index users_org_idx on users(organization_id);
create index users_clerk_idx on users(clerk_user_id);
create index users_role_idx on users(role_id);

-- User territory assignments (many users can cover many territories)
create table user_territories (
  id           uuid primary key default uuid_generate_v4(),
  user_id      uuid not null references users(id) on delete cascade,
  territory_id uuid not null references territories(id) on delete cascade,
  is_primary   boolean not null default false,
  created_at   timestamptz not null default now(),
  unique(user_id, territory_id)
);

-- Worker activation requests (submitted by location leaders, approved by central support)
create table worker_activation_requests (
  id              uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id),
  requested_by    uuid not null references users(id),    -- location leader
  full_name       text not null,
  phone           text not null,
  email           text,
  territory_id    uuid references territories(id),
  status          text not null default 'pending'
                  check(status in ('pending','approved','rejected')),
  reviewed_by     uuid references users(id),
  review_note     text,
  reviewed_at     timestamptz,
  created_at      timestamptz not null default now()
);

-- =============================================================================
-- 4. CITIZENS AND CHANNEL IDENTITY
-- =============================================================================

create table citizens (
  id              uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id),
  display_name    text,              -- how they want to be called
  is_anonymous    boolean not null default false,
  notes           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- Maps chat channel identity to citizen profile
create table citizen_channel_identities (
  id              uuid primary key default uuid_generate_v4(),
  citizen_id      uuid not null references citizens(id) on delete cascade,
  channel         text not null check(channel in ('telegram','whatsapp','web')),
  channel_user_id text not null,      -- e.g. Telegram user ID
  username        text,               -- e.g. @handle
  phone           text,
  first_seen_at   timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  unique(channel, channel_user_id)
);

create index citizen_channel_idx on citizen_channel_identities(channel, channel_user_id);

-- =============================================================================
-- 5. CHANNEL INTAKE (raw ingestion layer)
-- =============================================================================

-- One conversation = one active issue thread per citizen
create table channel_conversations (
  id                  uuid primary key default uuid_generate_v4(),
  organization_id     uuid not null references organizations(id),
  channel             text not null check(channel in ('telegram','whatsapp','web')),
  channel_user_id     text not null,
  citizen_id          uuid references citizens(id),
  state               text not null default 'intake'
                      check(state in ('intake','follow_up','completed','abandoned')),
  current_step        text,           -- which follow-up question we're on
  ticket_id           uuid,           -- set once ticket is created
  started_at          timestamptz not null default now(),
  last_activity_at    timestamptz not null default now(),
  completed_at        timestamptz,
  metadata_json       jsonb
);

create index conv_channel_user_idx on channel_conversations(channel, channel_user_id);
create index conv_org_idx on channel_conversations(organization_id);

-- Raw messages from any channel
create table channel_messages (
  id                  uuid primary key default uuid_generate_v4(),
  conversation_id     uuid not null references channel_conversations(id),
  organization_id     uuid not null references organizations(id),
  channel             text not null,
  channel_message_id  text,           -- original message ID from channel
  direction           text not null check(direction in ('inbound','outbound')),
  message_type        text not null check(message_type in ('text','voice','image','video','document','location','system')),
  raw_text            text,
  raw_payload         jsonb,          -- full original payload stored
  attachment_url      text,           -- storage path if attachment
  attachment_mime     text,
  latitude            double precision,
  longitude           double precision,
  processed           boolean not null default false,
  created_at          timestamptz not null default now()
);

create index msg_conv_idx on channel_messages(conversation_id);
create index msg_org_idx on channel_messages(organization_id, created_at desc);

-- =============================================================================
-- 6. ISSUE CATEGORIES (hierarchical taxonomy)
-- =============================================================================

create table issue_categories (
  id              uuid primary key default uuid_generate_v4(),
  organization_id uuid references organizations(id), -- null = global default
  parent_id       uuid references issue_categories(id),
  name            text not null,
  level           int not null default 1,
  active          boolean not null default true,
  sort_order      int not null default 0
);

-- =============================================================================
-- 7. TICKETS (core entity)
-- =============================================================================

create table tickets (
  id                          uuid primary key default uuid_generate_v4(),
  organization_id             uuid not null references organizations(id),
  ticket_number               text not null,          -- human-readable, e.g. VCL-2024-00001
  source_channel              text not null check(source_channel in ('telegram','whatsapp','web','manual')),
  source_conversation_id      uuid references channel_conversations(id),
  citizen_id                  uuid references citizens(id),
  anonymous_flag              boolean not null default false,
  citizen_identity_revealed_at timestamptz,
  citizen_identity_revealed_by uuid references users(id),

  -- Content
  title                       text,
  original_issue_text         text,       -- raw citizen message(s)
  normalized_summary          text,       -- human-edited or AI-normalized
  location_text               text,       -- raw location from citizen
  latitude                    double precision,
  longitude                   double precision,
  map_link                    text,
  address_text                text,

  -- Classification (confirmed values, set by central support)
  category_id                 uuid references issue_categories(id),
  subcategory_id              uuid references issue_categories(id),
  severity                    text check(severity in ('critical','high','medium','low')),
  department                  text,
  territory_id                uuid references territories(id),

  -- Stage model
  stage                       text not null default 'to_do'
                              check(stage in ('to_do','in_progress','on_hold','closed')),
  sub_status                  text not null default 'new_awaiting_triage',
  outcome                     text check(outcome in (
                                'resolved_by_org','resolved_external','unable_to_support',
                                'duplicate_merged','fake_invalid','citizen_unresponsive',
                                'closed_by_central','closed_with_advice'
                              )),

  -- Assignment
  owner_user_id               uuid references users(id),
  assignment_attempt_count    int not null default 0,

  -- Flags
  critical_flag               boolean not null default false,
  incomplete_information_flag boolean not null default false,
  needs_location_validation_flag boolean not null default false,
  needs_triage                boolean not null default true,
  public_use_consent_status   text default 'unknown'
                              check(public_use_consent_status in ('unknown','granted','denied')),

  -- SLA timestamps
  next_action_due_at          timestamptz,
  accepted_at                 timestamptz,
  first_contacted_at          timestamptz,
  resolution_plan_at          timestamptz,
  closed_at                   timestamptz,

  -- AI confirmation
  ai_suggestions_confirmed    boolean not null default false,
  ai_confirmed_by             uuid references users(id),
  ai_confirmed_at             timestamptz,

  -- Audit
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  created_by_system           boolean not null default true,
  last_updated_by_user_id     uuid references users(id)
);

create index tickets_org_idx on tickets(organization_id);
create index tickets_org_stage_idx on tickets(organization_id, stage);
create index tickets_owner_idx on tickets(owner_user_id);
create index tickets_territory_idx on tickets(territory_id);
create index tickets_created_idx on tickets(created_at desc);
create index tickets_triage_idx on tickets(organization_id, needs_triage) where needs_triage = true;

-- Auto-increment ticket number per org
create sequence ticket_number_seq start 1;

create or replace function generate_ticket_number(org_slug text)
returns text language plpgsql as $$
declare
  seq_val bigint;
begin
  seq_val := nextval('ticket_number_seq');
  return upper(substring(org_slug, 1, 3)) || '-' || to_char(now(), 'YYYY') || '-' || lpad(seq_val::text, 5, '0');
end;
$$;

-- =============================================================================
-- 8. TICKET HISTORY AND NOTES
-- =============================================================================

-- Append-only stage/substatus change log
create table ticket_stage_history (
  id              uuid primary key default uuid_generate_v4(),
  ticket_id       uuid not null references tickets(id) on delete cascade,
  from_stage      text,
  to_stage        text not null,
  from_sub_status text,
  to_sub_status   text not null,
  changed_by      uuid references users(id),
  change_reason   text,
  system_action   boolean not null default false,
  created_at      timestamptz not null default now()
);

create index stage_history_ticket_idx on ticket_stage_history(ticket_id, created_at desc);

-- Append-only notes
create table ticket_notes (
  id              uuid primary key default uuid_generate_v4(),
  ticket_id       uuid not null references tickets(id) on delete cascade,
  author_user_id  uuid references users(id),
  note_type       text not null default 'general'
                  check(note_type in ('general','worker_update','escalation','system','closure')),
  content         text not null,
  is_internal     boolean not null default true,  -- false = citizen-visible milestone
  soft_deleted    boolean not null default false, -- only central support can soft-delete
  soft_deleted_by uuid references users(id),
  soft_deleted_at timestamptz,
  created_at      timestamptz not null default now()
);

create index notes_ticket_idx on ticket_notes(ticket_id, created_at desc);

-- =============================================================================
-- 9. TICKET ASSIGNMENTS
-- =============================================================================

create table ticket_assignments (
  id              uuid primary key default uuid_generate_v4(),
  ticket_id       uuid not null references tickets(id) on delete cascade,
  worker_user_id  uuid not null references users(id),
  assigned_by     uuid references users(id),
  status          text not null default 'offered'
                  check(status in ('offered','accepted','rejected','expired','force_assigned')),
  rejection_reason text check(rejection_reason in (
                    'too_far','irrelevant','conflict_of_interest',
                    'safety_concern','outside_jurisdiction','fake_spam'
                  )),
  offered_at      timestamptz not null default now(),
  responded_at    timestamptz,
  expires_at      timestamptz,
  is_current      boolean not null default true   -- only one current assignment
);

create index assignments_ticket_idx on ticket_assignments(ticket_id);
create index assignments_worker_idx on ticket_assignments(worker_user_id, is_current);

-- =============================================================================
-- 10. TICKET ATTACHMENTS
-- =============================================================================

create table ticket_attachments (
  id              uuid primary key default uuid_generate_v4(),
  ticket_id       uuid not null references tickets(id) on delete cascade,
  message_id      uuid references channel_messages(id),
  file_name       text not null,
  storage_path    text not null,   -- Supabase storage path
  mime_type       text,
  file_size_bytes bigint,
  attachment_type text check(attachment_type in ('image','video','audio','document','other')),
  uploaded_by     uuid references users(id),
  created_at      timestamptz not null default now()
);

create index attachments_ticket_idx on ticket_attachments(ticket_id);

-- =============================================================================
-- 11. AI SUGGESTIONS
-- =============================================================================

create table ai_ticket_suggestions (
  id                  uuid primary key default uuid_generate_v4(),
  ticket_id           uuid not null references tickets(id) on delete cascade,
  job_id              text,
  model_used          text,
  suggested_title     text,
  suggested_summary   text,
  suggested_category  text,
  suggested_subcategory text,
  suggested_severity  text,
  suggested_department text,
  suggested_location_text text,
  suggested_lat       double precision,
  suggested_lng       double precision,
  transcript          text,         -- voice-to-text output
  confidence_json     jsonb,        -- per-field confidence scores
  raw_ai_response     jsonb,
  status              text not null default 'pending'
                      check(status in ('pending','processing','completed','failed')),
  confirmed           boolean not null default false,
  confirmed_by        uuid references users(id),
  confirmed_at        timestamptz,
  created_at          timestamptz not null default now()
);

create index ai_suggestions_ticket_idx on ai_ticket_suggestions(ticket_id);

-- =============================================================================
-- 12. DIRECTORY
-- =============================================================================

create table directory_contacts (
  id                  uuid primary key default uuid_generate_v4(),
  organization_id     uuid not null references organizations(id),
  contact_name        text not null,
  organization_name   text,
  role_designation    text,
  phone               text,
  phone_alternate     text,
  email               text,
  availability_notes  text,
  internal_notes      text,
  verification_status text not null default 'unverified'
                      check(verification_status in ('unverified','verified','outdated')),
  active              boolean not null default true,
  created_by          uuid not null references users(id),
  updated_by          uuid references users(id),
  archived_by         uuid references users(id),
  archived_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table directory_contact_territories (
  id              uuid primary key default uuid_generate_v4(),
  contact_id      uuid not null references directory_contacts(id) on delete cascade,
  territory_id    uuid not null references territories(id) on delete cascade,
  unique(contact_id, territory_id)
);

create table directory_contact_tags (
  id         uuid primary key default uuid_generate_v4(),
  contact_id uuid not null references directory_contacts(id) on delete cascade,
  tag_type   text not null check(tag_type in ('category','department','issue_type')),
  tag_value  text not null,
  unique(contact_id, tag_type, tag_value)
);

-- =============================================================================
-- 13. AMPLIFY (draft content generation)
-- =============================================================================

create table amplify_sessions (
  id              uuid primary key default uuid_generate_v4(),
  ticket_id       uuid not null references tickets(id) on delete cascade,
  organization_id uuid not null references organizations(id),
  created_by      uuid not null references users(id),
  status          text not null default 'draft'
                  check(status in ('draft','completed','archived')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table amplify_source_selections (
  id             uuid primary key default uuid_generate_v4(),
  session_id     uuid not null references amplify_sessions(id) on delete cascade,
  source_type    text not null check(source_type in (
                   'complaint_text','normalized_summary','transcript',
                   'field_note','case_metadata','attachment'
                 )),
  source_ref_id  uuid,          -- e.g. attachment ID or note ID
  source_content text,
  pii_warning    boolean not null default false,
  included       boolean not null default true
);

create table amplify_generated_outputs (
  id             uuid primary key default uuid_generate_v4(),
  session_id     uuid not null references amplify_sessions(id) on delete cascade,
  output_format  text not null check(output_format in (
                   'tweet','instagram_caption','formal_complaint',
                   'news_article','public_summary'
                 )),
  content        text not null,  -- generated draft
  model_used     text,
  generated_by   uuid not null references users(id),
  generated_at   timestamptz not null default now(),
  last_edited_by uuid references users(id),
  last_edited_at timestamptz
);

-- =============================================================================
-- 14. AUDIT LOGS
-- =============================================================================

create table audit_logs (
  id              uuid primary key default uuid_generate_v4(),
  organization_id uuid references organizations(id),
  event_type      text not null,
  entity_type     text,
  entity_id       uuid,
  actor_type      text not null check(actor_type in ('user','system','webhook')),
  actor_user_id   uuid references users(id),
  source_ip       text,
  old_value_json  jsonb,
  new_value_json  jsonb,
  metadata_json   jsonb,
  created_at      timestamptz not null default now()
);

create index audit_org_idx on audit_logs(organization_id, created_at desc);
create index audit_entity_idx on audit_logs(entity_type, entity_id);
create index audit_actor_idx on audit_logs(actor_user_id);

-- =============================================================================
-- 15. SEED DATA
-- =============================================================================

-- Roles
insert into roles (id, name, display_name, description) values
  ('00000000-0000-0000-0000-000000000001', 'super_admin',      'Super Admin / Party Head',  'Full system access'),
  ('00000000-0000-0000-0000-000000000002', 'central_support',  'Central Support',           'Triage, assign, amplify, directory, approve workers'),
  ('00000000-0000-0000-0000-000000000003', 'state_leader',     'State Leader',              'State-scoped visibility and oversight'),
  ('00000000-0000-0000-0000-000000000004', 'district_leader',  'District / Location Leader','Territory oversight, worker requests'),
  ('00000000-0000-0000-0000-000000000005', 'ground_worker',    'Ground Worker',             'Accept, work, and close assigned tickets'),
  ('00000000-0000-0000-0000-000000000006', 'media_volunteer',  'Media / Support Volunteer', 'Placeholder - no UI in V1'),
  ('00000000-0000-0000-0000-000000000007', 'legal_support',    'Legal / Support Team',      'Placeholder - no UI in V1')
on conflict (name) do nothing;

-- Default issue categories (Level 1)
insert into issue_categories (id, parent_id, name, level, sort_order) values
  ('10000000-0000-0000-0000-000000000001', null, 'Governance and Administration',            1, 1),
  ('10000000-0000-0000-0000-000000000002', null, 'Land, Revenue, and Documentation',         1, 2),
  ('10000000-0000-0000-0000-000000000003', null, 'Police, Law, and Safety',                  1, 3),
  ('10000000-0000-0000-0000-000000000004', null, 'Women, Child, and Vulnerable Group Safety', 1, 4),
  ('10000000-0000-0000-0000-000000000005', null, 'Municipal and Civic Services',              1, 5),
  ('10000000-0000-0000-0000-000000000006', null, 'Public Infrastructure',                    1, 6),
  ('10000000-0000-0000-0000-000000000007', null, 'Health and Medical Access',                1, 7),
  ('10000000-0000-0000-0000-000000000008', null, 'Education and Youth',                      1, 8),
  ('10000000-0000-0000-0000-000000000009', null, 'Employment and Livelihood',                1, 9),
  ('10000000-0000-0000-0000-000000000010', null, 'Agriculture and Farmer Distress',          1, 10),
  ('10000000-0000-0000-0000-000000000011', null, 'Welfare, Benefits, and Entitlements',      1, 11),
  ('10000000-0000-0000-0000-000000000012', null, 'Corruption and Bribery',                   1, 12),
  ('10000000-0000-0000-0000-000000000013', null, 'Community Conflict and Social Harm',       1, 13),
  ('10000000-0000-0000-0000-000000000014', null, 'Environment and Public Nuisance',          1, 14),
  ('10000000-0000-0000-0000-000000000015', null, 'Other / Uncategorized',                    1, 99)
on conflict do nothing;


-- >>> 002_rls_policies.sql

-- =============================================================================
-- Vocal - Row Level Security Policies
-- Version: 002
-- =============================================================================
-- Pattern:
--   - All browser-facing tables have RLS enabled
--   - Service role bypasses RLS (used only by backend functions)
--   - Policies use auth.uid() mapped to users.clerk_user_id
-- =============================================================================

-- Supabase ships auth.uid(); plain Postgres (RDS / pgAdmin) needs this stub.
-- vocal-api connects as the DB owner and bypasses RLS; policies matter only for
-- direct Supabase client access.
create schema if not exists auth;

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

-- Helper function: get current user's internal record
create or replace function current_user_record()
returns users language sql security definer stable as $$
  select * from users
  where clerk_user_id = auth.uid()::text
  limit 1;
$$;

-- Helper function: get current user's role name
create or replace function current_user_role()
returns text language sql security definer stable as $$
  select r.name from users u
  join roles r on r.id = u.role_id
  where u.clerk_user_id = auth.uid()::text
  and u.active = true
  limit 1;
$$;

-- Helper function: get current user's organization
create or replace function current_user_org()
returns uuid language sql security definer stable as $$
  select organization_id from users
  where clerk_user_id = auth.uid()::text
  and active = true
  limit 1;
$$;

-- Helper function: check if current user has one of the given roles
create or replace function has_role(role_names text[])
returns boolean language sql security definer stable as $$
  select exists (
    select 1 from users u
    join roles r on r.id = u.role_id
    where u.clerk_user_id = auth.uid()::text
    and u.active = true
    and r.name = any(role_names)
  );
$$;

-- Helper function: can user access territory (user's territory or ancestor)
create or replace function can_access_territory(t_id uuid)
returns boolean language sql security definer stable as $$
  select exists (
    select 1 from user_territories ut
    join users u on u.id = ut.user_id
    where u.clerk_user_id = auth.uid()::text
    and u.active = true
    and (
      ut.territory_id = t_id
      -- TODO: add ancestor check for hierarchical access
    )
  );
$$;

-- =============================================================================
-- Enable RLS on all user-facing tables
-- =============================================================================

alter table organizations           enable row level security;
alter table organization_settings   enable row level security;
alter table territory_level_definitions enable row level security;
alter table territories             enable row level security;
alter table users                   enable row level security;
alter table user_territories        enable row level security;
alter table worker_activation_requests enable row level security;
alter table citizens                enable row level security;
alter table citizen_channel_identities enable row level security;
alter table channel_conversations   enable row level security;
alter table channel_messages        enable row level security;
alter table tickets                 enable row level security;
alter table ticket_stage_history    enable row level security;
alter table ticket_notes            enable row level security;
alter table ticket_assignments      enable row level security;
alter table ticket_attachments      enable row level security;
alter table ai_ticket_suggestions   enable row level security;
alter table directory_contacts      enable row level security;
alter table directory_contact_territories enable row level security;
alter table directory_contact_tags  enable row level security;
alter table amplify_sessions        enable row level security;
alter table amplify_source_selections enable row level security;
alter table amplify_generated_outputs enable row level security;
alter table audit_logs              enable row level security;

-- =============================================================================
-- ORGANIZATIONS: all active users can read their own org
-- =============================================================================

create policy "users_read_own_org"
  on organizations for select
  using (id = current_user_org());

-- =============================================================================
-- TERRITORIES: all active users in org can read territories
-- =============================================================================

create policy "users_read_org_territories"
  on territories for select
  using (organization_id = current_user_org());

create policy "users_read_territory_levels"
  on territory_level_definitions for select
  using (organization_id = current_user_org());

-- =============================================================================
-- USERS: users can read others in same org (for assignment lists etc.)
-- Names/roles visible; PII fields protected at application layer
-- =============================================================================

create policy "users_read_same_org"
  on users for select
  using (organization_id = current_user_org());

create policy "users_read_own_record"
  on users for update
  using (clerk_user_id = auth.uid()::text);

-- =============================================================================
-- TICKETS: access depends on role + territory
-- =============================================================================

-- Super admin and central support: see all org tickets
create policy "superadmin_central_read_all_tickets"
  on tickets for select
  using (
    organization_id = current_user_org()
    and has_role(array['super_admin','central_support'])
  );

-- Ground worker: see tickets assigned to them or in their territory queue
create policy "worker_read_own_tickets"
  on tickets for select
  using (
    organization_id = current_user_org()
    and has_role(array['ground_worker'])
    and (
      owner_user_id = (select id from users where clerk_user_id = auth.uid()::text limit 1)
      or exists (
        select 1 from ticket_assignments ta
        join users u on u.id = ta.worker_user_id
        where ta.ticket_id = tickets.id
        and u.clerk_user_id = auth.uid()::text
        and ta.status in ('offered','accepted')
      )
    )
  );

-- District/state leaders: see tickets in their territory scope
create policy "leader_read_territory_tickets"
  on tickets for select
  using (
    organization_id = current_user_org()
    and has_role(array['district_leader','state_leader'])
    and (
      territory_id is null
      or can_access_territory(territory_id)
    )
  );

-- All roles can update tickets through service (direct write blocked via app layer)
-- Workers can only write through API routes that enforce rules
create policy "worker_update_own_ticket"
  on tickets for update
  using (
    organization_id = current_user_org()
    and (
      has_role(array['super_admin','central_support'])
      or (
        has_role(array['ground_worker'])
        and owner_user_id = (select id from users where clerk_user_id = auth.uid()::text limit 1)
      )
    )
  );

-- =============================================================================
-- TICKET NOTES: append-only enforced at application layer; RLS scopes reads
-- =============================================================================

create policy "read_ticket_notes"
  on ticket_notes for select
  using (
    exists (
      select 1 from tickets t
      where t.id = ticket_notes.ticket_id
      and t.organization_id = current_user_org()
    )
  );

create policy "insert_ticket_notes"
  on ticket_notes for insert
  with check (
    exists (
      select 1 from tickets t
      where t.id = ticket_notes.ticket_id
      and t.organization_id = current_user_org()
    )
    and author_user_id = (select id from users where clerk_user_id = auth.uid()::text limit 1)
  );

-- =============================================================================
-- TICKET STAGE HISTORY: read scoped to org
-- =============================================================================

create policy "read_stage_history"
  on ticket_stage_history for select
  using (
    exists (
      select 1 from tickets t
      where t.id = ticket_stage_history.ticket_id
      and t.organization_id = current_user_org()
    )
  );

-- =============================================================================
-- CITIZENS: PII restricted to super_admin and central_support
-- =============================================================================

create policy "privileged_read_citizens"
  on citizens for select
  using (
    organization_id = current_user_org()
    and has_role(array['super_admin','central_support'])
  );

-- Workers see citizen after acceptance
create policy "worker_read_citizen_after_accept"
  on citizens for select
  using (
    organization_id = current_user_org()
    and has_role(array['ground_worker'])
    and exists (
      select 1 from tickets t
      join ticket_assignments ta on ta.ticket_id = t.id
      join users u on u.id = ta.worker_user_id
      where t.citizen_id = citizens.id
      and u.clerk_user_id = auth.uid()::text
      and ta.status = 'accepted'
      and t.anonymous_flag = false
    )
  );

-- =============================================================================
-- DIRECTORY: scoped reads; write restricted to central_support/super_admin
-- =============================================================================

create policy "read_directory_contacts"
  on directory_contacts for select
  using (
    organization_id = current_user_org()
    and active = true
  );

create policy "manage_directory_contacts"
  on directory_contacts for all
  using (
    organization_id = current_user_org()
    and has_role(array['super_admin','central_support'])
  );

-- =============================================================================
-- AMPLIFY: central support and super admin only
-- =============================================================================

create policy "amplify_access"
  on amplify_sessions for all
  using (
    organization_id = current_user_org()
    and has_role(array['super_admin','central_support'])
  );

create policy "amplify_outputs_access"
  on amplify_generated_outputs for all
  using (
    exists (
      select 1 from amplify_sessions s
      where s.id = amplify_generated_outputs.session_id
      and s.organization_id = current_user_org()
      and has_role(array['super_admin','central_support'])
    )
  );

-- =============================================================================
-- AUDIT LOGS: read-only for super_admin and central_support
-- =============================================================================

create policy "read_audit_logs"
  on audit_logs for select
  using (
    organization_id = current_user_org()
    and has_role(array['super_admin','central_support'])
  );

-- Audit log inserts only allowed via service role (no client insert policy)

-- =============================================================================
-- AI SUGGESTIONS: central support and super_admin
-- =============================================================================

create policy "read_ai_suggestions"
  on ai_ticket_suggestions for select
  using (
    exists (
      select 1 from tickets t
      where t.id = ai_ticket_suggestions.ticket_id
      and t.organization_id = current_user_org()
      and has_role(array['super_admin','central_support'])
    )
  );


-- >>> 003_org_scoped_ticket_numbers.sql

-- =============================================================================
-- Vocal - Org-scoped ticket numbering
-- Version: 003
-- =============================================================================
-- Problem: ticket_number_seq is a single global sequence. Org A creates ticket
--   VCL-2024-00001, Org B's first ticket then becomes ORG-2024-00002. This leaks
--   cross-tenant volume info and makes ticket numbers surprising to users.
--
-- Fix: per-org counter table, rotated yearly. Function signature changes to
--   take the org id (the caller already has it).
-- =============================================================================

create table if not exists organization_ticket_counters (
  organization_id uuid primary key references organizations(id) on delete cascade,
  year            int not null,
  counter         bigint not null default 0,
  updated_at      timestamptz not null default now()
);

alter table organization_ticket_counters enable row level security;
-- No client policies — this table is only written by the security-definer function.

-- Drop old global-sequence function signature if present
drop function if exists generate_ticket_number(text);

create or replace function generate_ticket_number(org_id uuid, org_slug text)
returns text
language plpgsql
security definer
as $$
declare
  current_year int := extract(year from now())::int;
  seq_val bigint;
begin
  insert into organization_ticket_counters as c (organization_id, year, counter)
    values (org_id, current_year, 1)
  on conflict (organization_id) do update
    set counter = case
          when c.year = current_year then c.counter + 1
          else 1
        end,
        year = current_year,
        updated_at = now()
  returning c.counter into seq_val;

  return upper(substring(org_slug, 1, 3))
         || '-' || current_year::text
         || '-' || lpad(seq_val::text, 5, '0');
end;
$$;

-- Seed the counter table from existing ticket counts so legacy numbers don't
-- collide with new ones. For each org, set counter = max seq across tickets
-- created this calendar year (best-effort; falls back to 0 if no matches).
insert into organization_ticket_counters (organization_id, year, counter)
select
  organization_id,
  extract(year from now())::int as year,
  coalesce(
    max(
      nullif(
        regexp_replace(ticket_number, '^.*-(\d+)$', '\1'),
        ''
      )::bigint
    ),
    0
  ) as counter
from tickets
where extract(year from created_at) = extract(year from now())
group by organization_id
on conflict (organization_id) do update
  set counter = greatest(organization_ticket_counters.counter, excluded.counter),
      year    = excluded.year;

-- The old global sequence is no longer used. Keep it around in case anything
-- external depends on it; drop in a later migration once confirmed unused.
-- drop sequence ticket_number_seq;


-- >>> 004_assignment_sla_and_amplify_formats.sql

-- =============================================================================
-- Vocal - Migration 004
-- Scope:
--   1. Relax amplify_generated_outputs output_format CHECK to include
--      whatsapp_broadcast, facebook_post, letter_to_authority, press_release.
--   2. Add amplify_generated_outputs.tone + platform-aware metadata_json.
--   3. Add SLA columns on tickets (sla_first_contact_due_at, sla_resolution_due_at).
--   4. Cut default acceptance_sla_minutes from 15 → 2 (demo/testing default).
--   5. Add an explicit `offered_to_user_ids[]` memo on tickets so the reoffer
--      service can skip workers who already saw and rejected/expired.
--   6. Flip default generate_ticket_number to a function signature compatible
--      with both the old (org_slug) and the pending 003 (org_id, org_slug)
--      callers — by making org_id optional (default null). This lets the
--      caller keep working either way.
-- =============================================================================

-- 1. Extend amplify output format check constraint --------------------------
alter table amplify_generated_outputs
  drop constraint if exists amplify_generated_outputs_output_format_check;

alter table amplify_generated_outputs
  add constraint amplify_generated_outputs_output_format_check
  check (output_format in (
    'tweet',
    'instagram_caption',
    'facebook_post',
    'whatsapp_broadcast',
    'formal_complaint',
    'letter_to_authority',
    'news_article',
    'press_release',
    'public_summary'
  ));

-- 2. Optional tone + metadata on generated outputs --------------------------
alter table amplify_generated_outputs
  add column if not exists tone text check (tone in ('informative','urgent','formal','empathetic','neutral')),
  add column if not exists metadata_json jsonb;

-- 3. Ticket SLA columns -----------------------------------------------------
alter table tickets
  add column if not exists sla_first_contact_due_at timestamptz,
  add column if not exists sla_resolution_due_at    timestamptz,
  add column if not exists sla_breached_flag        boolean not null default false;

create index if not exists tickets_sla_breach_idx
  on tickets(organization_id, sla_breached_flag) where sla_breached_flag = true;

-- 4. Flip org default acceptance window for testing -------------------------
-- (Existing rows aren't touched; only the column default changes. Seed new
-- orgs with 2 for fast testing. Production deployments should override.)
alter table organization_settings
  alter column acceptance_sla_minutes set default 2;

update organization_settings
  set acceptance_sla_minutes = 2
  where acceptance_sla_minutes = 15;

-- 5. Track which workers have already been offered this ticket --------------
alter table tickets
  add column if not exists offered_worker_ids uuid[] not null default '{}';

-- 6. Robust ticket-number generator -----------------------------------------
-- Old signature (single-arg, global seq) and the pending 003 (org_id + slug)
-- both work. We keep the two-arg variant and add a single-arg shim that
-- forwards to it for callers that haven't upgraded yet.
create or replace function generate_ticket_number(org_id uuid, org_slug text)
returns text language plpgsql as $$
declare
  seq_val bigint;
begin
  seq_val := nextval('ticket_number_seq');
  return upper(substring(coalesce(org_slug, 'VOC'), 1, 3))
         || '-' || to_char(now(), 'YYYY')
         || '-' || lpad(seq_val::text, 5, '0');
end;
$$;

-- Single-arg shim so services/ticketService.ts keeps working even before
-- the call site is upgraded.
create or replace function generate_ticket_number(org_slug text)
returns text language plpgsql as $$
begin
  return generate_ticket_number(null::uuid, org_slug);
end;
$$;


-- >>> 005_amplify_campaign_tones.sql

-- Migration 005: Campaign tones for Amplify
--
-- Widens the CHECK constraint on amplify_generated_outputs.tone to include
-- the three campaign/escalation tones added in the Amplify prompt rewrite:
--   activist, opposition, public_shame
--
-- Safe to re-run — drops the old constraint if present before re-adding.

alter table amplify_generated_outputs
  drop constraint if exists amplify_generated_outputs_tone_check;

alter table amplify_generated_outputs
  add constraint amplify_generated_outputs_tone_check
  check (
    tone is null
    or tone in (
      'informative',
      'urgent',
      'formal',
      'empathetic',
      'neutral',
      -- campaign / escalation tones
      'activist',
      'opposition',
      'public_shame'
    )
  );


-- >>> 006_intake_conversation_version.sql

-- =============================================================================
-- Migration 006: Intake conversation version flag
-- =============================================================================
--
-- Adds a per-org switch to choose which intake engine runs in the citizen
-- Telegram webhook:
--   • 'v1' — the original rigid state machine (telegramFlow.ts).
--           Asks: issue → media → location → confirm → file.
--           Predictable, no LLM dependency.
--   • 'v2' — the new LLM-driven conversation manager
--           (services/intakeConversationManager.ts).
--           Telugu / Tinglish / English fluent, multimodal-aware, civic-scope
--           filter, conversational follow-ups.
--
-- Default 'v1' so existing demo behavior is unchanged. SuperAdmin flips to
-- 'v2' through the /admin/intake-settings UI when ready.
-- =============================================================================

alter table organization_settings
  add column if not exists intake_conversation_version text not null default 'v1';

alter table organization_settings
  drop constraint if exists organization_settings_intake_version_check;

alter table organization_settings
  add constraint organization_settings_intake_version_check
  check (intake_conversation_version in ('v1', 'v2'));

-- Backfill: existing rows get the default ('v1') automatically thanks to the
-- DEFAULT clause above. No explicit UPDATE needed.

comment on column organization_settings.intake_conversation_version is
  'Which citizen-intake engine to run in the Telegram webhook: v1 = rigid state machine, v2 = LLM conversation manager.';


-- >>> 007_user_password_auth.sql

-- Backend-owned auth: email + password on users table (replaces Clerk for vocal-api / vocal-web)

alter table users
  add column if not exists password_hash text;

comment on column users.password_hash is
  'bcrypt hash for staff login via vocal-api; null until set by admin/seed';

alter table users alter column clerk_user_id drop not null;


-- >>> 008_role_hierarchy_staff_requests.sql

-- Role hierarchy for staff creation (lower number = higher privilege).
-- Users may only create/assign roles strictly below their own level.
-- Staff created by district leaders (etc.) goes through worker_activation_requests
-- until super_admin or central_support approves.

alter table roles
  add column if not exists hierarchy_level int;

update roles set hierarchy_level = case name
  when 'super_admin'     then 1
  when 'central_support' then 2
  when 'state_leader'    then 3
  when 'district_leader' then 4
  when 'ground_worker'   then 5
  when 'media_volunteer' then 6
  when 'legal_support'   then 7
  else 99
end
where hierarchy_level is null;

alter table roles
  alter column hierarchy_level set not null;

create unique index if not exists roles_hierarchy_level_idx on roles (hierarchy_level);

comment on column roles.hierarchy_level is
  'Lower value = higher privilege. Staff may only be assigned roles with a higher hierarchy_level than their own.';

-- Full staff onboarding payload for approval queue
alter table worker_activation_requests
  add column if not exists role_id uuid references roles(id),
  add column if not exists password_hash text,
  add column if not exists metadata_json jsonb,
  add column if not exists active_requested boolean not null default true;

-- Email-only requests (phone was required historically)
alter table worker_activation_requests
  alter column phone drop not null;

comment on column worker_activation_requests.role_id is
  'Target role for the new staff member (must be below requester hierarchy).';
comment on column worker_activation_requests.password_hash is
  'Bcrypt hash for sign-in; applied when request is approved.';
comment on column worker_activation_requests.active_requested is
  'Whether the account should be active immediately after approval.';


-- >>> 009_staff_notes_image_kyc.sql

-- Staff profile fields: notes, profile image, KYC documents (S3/storage paths).

alter table users
  add column if not exists notes text,
  add column if not exists image_url text,
  add column if not exists kyc_documents jsonb not null default '[]'::jsonb;

alter table worker_activation_requests
  add column if not exists notes text,
  add column if not exists image_url text,
  add column if not exists kyc_documents jsonb not null default '[]'::jsonb;

comment on column users.notes is 'Free-text notes about this staff member.';
comment on column users.image_url is 'Storage path (S3 or bucket) for profile photo.';
comment on column users.kyc_documents is
  'Array of { storage_path, file_name, mime_type, size_bytes, uploaded_at }.';

comment on column worker_activation_requests.kyc_documents is
  'KYC uploads pending approval; copied to users on approve.';


-- >>> 010_staff_auth_otps.sql

-- OTP-based staff sign-in and password setup (no password required at worker creation).
-- gen_random_uuid() is built into PostgreSQL 13+ (no uuid-ossp extension needed).
-- If you only ran later migrations on a fresh DB, enable uuid-ossp once:
--   create extension if not exists "uuid-ossp";

create table if not exists staff_auth_otps (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id) on delete cascade,
  purpose         text not null check (purpose in ('login', 'forgot_password')),
  channel         text not null check (channel in ('sms', 'email')),
  destination     text not null,
  code_hash       text not null,
  expires_at      timestamptz not null,
  consumed_at     timestamptz,
  attempt_count   int not null default 0,
  created_at      timestamptz not null default now()
);

create index if not exists staff_auth_otps_user_idx on staff_auth_otps(user_id, purpose);
create index if not exists staff_auth_otps_expires_idx on staff_auth_otps(expires_at);

comment on table staff_auth_otps is
  'One-time codes for staff login and password reset. Password optional until first OTP login.';


-- >>> 011_default_staff_profile_image.sql

-- Backfill users and pending activations without a profile photo with the shared placeholder path.
-- Run `npm run seed:staff-profile-placeholder` after migrate to upload the PNG into storage.

update users
set image_url = 'system/defaults/staff-profile-placeholder.png',
    updated_at = now()
where image_url is null or trim(image_url) = '';

update worker_activation_requests
set image_url = 'system/defaults/staff-profile-placeholder.png'
where image_url is null or trim(image_url) = '';


-- >>> 012_ticket_closure_review.sql

-- Worker soft-close queue flag (CS reviews before stage = closed)
alter table tickets
  add column if not exists needs_closure_review boolean not null default false;

create index if not exists tickets_closure_review_idx
  on tickets (organization_id, needs_closure_review)
  where needs_closure_review = true;


-- >>> 013_citizens_verified.sql

-- Citizen phone/channel verification flag (WhatsApp intake = verified).

ALTER TABLE citizens
  ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN citizens.verified IS
  'True when identity is verified (e.g. WhatsApp phone from Twilio).';

-- Backfill existing rows.
UPDATE citizens SET verified = true WHERE verified = false;


-- >>> 014_citizen_channel_manual.sql

-- Ground-worker filed tickets use citizen_channel_identities.channel = 'manual'
ALTER TABLE citizen_channel_identities
  DROP CONSTRAINT IF EXISTS citizen_channel_identities_channel_check;

ALTER TABLE citizen_channel_identities
  ADD CONSTRAINT citizen_channel_identities_channel_check
  CHECK (channel IN ('telegram', 'whatsapp', 'web', 'manual'));


-- >>> 015_territory_assignment_cursors.sql

-- Round-robin cursor per territory for fair worker distribution.
create table if not exists territory_assignment_cursors (
  organization_id  uuid not null references organizations(id) on delete cascade,
  territory_id     uuid not null references territories(id) on delete cascade,
  last_worker_id   uuid references users(id) on delete set null,
  updated_at       timestamptz not null default now(),
  primary key (organization_id, territory_id)
);

create index if not exists territory_assignment_cursors_org_idx
  on territory_assignment_cursors(organization_id);


-- >>> 016_backfill_worker_filed_ticket_audits.sql

-- Backfill missing worker_filed_ticket audit rows for historical manual intake.
-- Safe to re-run: skips tickets that already have worker_filed_ticket.

INSERT INTO audit_logs (
  organization_id,
  event_type,
  entity_type,
  entity_id,
  actor_type,
  actor_user_id,
  new_value_json,
  metadata_json,
  created_at
)
SELECT
  src.organization_id,
  'worker_filed_ticket',
  'ticket',
  src.ticket_id,
  'user',
  src.actor_user_id,
  jsonb_build_object(
    'ticket_number', src.ticket_number,
    'citizen_id', src.citizen_id::text,
    'needs_triage', COALESCE(t.needs_triage, true),
    'backfilled', true
  ),
  jsonb_build_object('backfill_source', src.source, 'backfilled_at', now()),
  src.created_at
FROM (
  WITH missing AS (
    SELECT t.id AS ticket_id
    FROM tickets t
    WHERE t.source_channel = 'manual'
      AND NOT EXISTS (
        SELECT 1 FROM audit_logs wft
        WHERE wft.entity_type = 'ticket'
          AND wft.entity_id = t.id
          AND wft.event_type = 'worker_filed_ticket'
      )
  ),
  from_created AS (
    SELECT DISTINCT ON (al.entity_id)
      al.entity_id AS ticket_id,
      al.organization_id,
      al.actor_user_id,
      al.created_at,
      t.ticket_number,
      t.citizen_id,
      'ticket_created'::text AS source
    FROM audit_logs al
    INNER JOIN tickets t ON t.id = al.entity_id
    INNER JOIN missing m ON m.ticket_id = al.entity_id
    WHERE al.event_type = 'ticket_created'
      AND al.entity_type = 'ticket'
      AND al.actor_user_id IS NOT NULL
      AND COALESCE((al.new_value_json->>'filed_by_worker')::boolean, false) = true
    ORDER BY al.entity_id, al.created_at ASC
  ),
  from_history AS (
    SELECT DISTINCT ON (tsh.ticket_id)
      tsh.ticket_id,
      t.organization_id,
      tsh.changed_by AS actor_user_id,
      tsh.created_at,
      t.ticket_number,
      t.citizen_id,
      'stage_history'::text AS source
    FROM ticket_stage_history tsh
    INNER JOIN tickets t ON t.id = tsh.ticket_id
    INNER JOIN missing m ON m.ticket_id = tsh.ticket_id
    WHERE tsh.changed_by IS NOT NULL
      AND (
        tsh.change_reason ILIKE '%filed by worker%'
        OR tsh.change_reason ILIKE '%field intake%'
      )
      AND NOT EXISTS (SELECT 1 FROM from_created fc WHERE fc.ticket_id = tsh.ticket_id)
    ORDER BY tsh.ticket_id, tsh.created_at ASC
  )
  SELECT * FROM from_created
  UNION ALL
  SELECT * FROM from_history
) src
INNER JOIN tickets t ON t.id = src.ticket_id
WHERE NOT EXISTS (
  SELECT 1 FROM audit_logs wft
  WHERE wft.entity_type = 'ticket'
    AND wft.entity_id = src.ticket_id
    AND wft.event_type = 'worker_filed_ticket'
);


-- >>> 017_users_email_phone_unique.sql

-- Enforce unique staff email (global, case-insensitive) and phone (per organization).
-- Matches vocal-api auth lookups and workersManagementService contact checks.
--
-- If this migration fails, resolve duplicate rows first, then re-run:
--   select lower(trim(email)), count(*) from users where email is not null group by 1 having count(*) > 1;
--   select organization_id, phone, count(*) from users where phone is not null group by 1,2 having count(*) > 1;

update users
set email = lower(trim(email))
where email is not null
  and email <> lower(trim(email));

create unique index if not exists users_email_lower_unique_idx
  on users (lower(trim(email)))
  where email is not null and trim(email) <> '';

create unique index if not exists users_org_phone_unique_idx
  on users (organization_id, phone)
  where phone is not null and trim(phone) <> '';

comment on index users_email_lower_unique_idx is
  'Staff email globally unique (case-insensitive) for OTP and password login.';

comment on index users_org_phone_unique_idx is
  'Staff phone unique within each organization.';


-- >>> 018_bharosa_public_mvp.sql

-- =============================================================================
-- Bharosa Phase 1 (Public action MVP) data model
-- Version: 018
--
-- Extends the existing tickets (= canonical "case") model rather than creating
-- a second one. Adds: citizen OTP + consents, submissions, verification checks,
-- immutable case events, tasks (sub-tasks, many-to-many with cases), resolution
-- plans, communications + delivery events, escalations, AI run traces, a durable
-- job queue, directory jurisdiction/refresh metadata and the political feed.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Channels: email + call intake
-- -----------------------------------------------------------------------------
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_source_channel_check;
ALTER TABLE tickets ADD CONSTRAINT tickets_source_channel_check
  CHECK (source_channel IN ('telegram','whatsapp','web','manual','email','call'));

ALTER TABLE citizen_channel_identities DROP CONSTRAINT IF EXISTS citizen_channel_identities_channel_check;
ALTER TABLE citizen_channel_identities ADD CONSTRAINT citizen_channel_identities_channel_check
  CHECK (channel IN ('telegram','whatsapp','web','manual','email','call'));

-- -----------------------------------------------------------------------------
-- 2. Citizen profile, OTP and consent
-- -----------------------------------------------------------------------------
ALTER TABLE citizens
  ADD COLUMN IF NOT EXISTS phone_e164 text,
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS preferred_language text NOT NULL DEFAULT 'te',
  ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocked_at timestamptz,
  ADD COLUMN IF NOT EXISTS blocked_reason text;

CREATE UNIQUE INDEX IF NOT EXISTS citizens_org_phone_uidx
  ON citizens(organization_id, phone_e164) WHERE phone_e164 IS NOT NULL;

CREATE TABLE IF NOT EXISTS citizen_otps (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  phone_e164      text NOT NULL,
  code_hash       text NOT NULL,
  provider        text,
  provider_ref    text,
  attempt_count   int NOT NULL DEFAULT 0,
  expires_at      timestamptz NOT NULL,
  consumed_at     timestamptz,
  request_ip      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS citizen_otps_phone_idx ON citizen_otps(organization_id, phone_e164, created_at DESC);
CREATE INDEX IF NOT EXISTS citizen_otps_ip_idx ON citizen_otps(request_ip, created_at DESC);

CREATE TABLE IF NOT EXISTS citizen_consents (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  citizen_id      uuid NOT NULL REFERENCES citizens(id) ON DELETE CASCADE,
  ticket_id       uuid REFERENCES tickets(id) ON DELETE CASCADE,
  consent_type    text NOT NULL CHECK (consent_type IN (
                    'terms','privacy','share_with_authority','contact_by_phone',
                    'whatsapp_updates','public_status','location_exact','media_use')),
  granted         boolean NOT NULL,
  text_version    text NOT NULL DEFAULT 'v1',
  language        text,
  channel         text,
  source_ip       text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS citizen_consents_citizen_idx ON citizen_consents(citizen_id, consent_type, created_at DESC);

-- -----------------------------------------------------------------------------
-- 3. Case (ticket) extensions: two locations, verification, tracker, language
-- -----------------------------------------------------------------------------
ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS language                  text,
  ADD COLUMN IF NOT EXISTS issue_location_source     text,
  ADD COLUMN IF NOT EXISTS issue_location_precision_m double precision,
  ADD COLUMN IF NOT EXISTS reporter_location_text    text,
  ADD COLUMN IF NOT EXISTS reporter_latitude         double precision,
  ADD COLUMN IF NOT EXISTS reporter_longitude        double precision,
  ADD COLUMN IF NOT EXISTS reporter_location_source  text,
  ADD COLUMN IF NOT EXISTS reporter_location_precision_m double precision,
  ADD COLUMN IF NOT EXISTS verification_status       text NOT NULL DEFAULT 'unverified'
                            CHECK (verification_status IN ('unverified','in_verification','verified','failed')),
  ADD COLUMN IF NOT EXISTS verified_at               timestamptz,
  ADD COLUMN IF NOT EXISTS tracking_token_hash       text,
  ADD COLUMN IF NOT EXISTS public_status_enabled     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS structured_facts_json     jsonb,
  ADD COLUMN IF NOT EXISTS citizen_confirmed_at      timestamptz,
  ADD COLUMN IF NOT EXISTS routing_status            text NOT NULL DEFAULT 'unrouted'
                            CHECK (routing_status IN ('unrouted','suggested','confirmed','uncertain','delivered','bounced')),
  ADD COLUMN IF NOT EXISTS reopened_count            int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS citizen_feedback_json     jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS tickets_tracking_token_uidx
  ON tickets(tracking_token_hash) WHERE tracking_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS tickets_org_number_idx ON tickets(organization_id, ticket_number);

-- -----------------------------------------------------------------------------
-- 4. Submissions (raw citizen input before it becomes a case)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS submissions (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  citizen_id             uuid REFERENCES citizens(id),
  channel                text NOT NULL DEFAULT 'web'
                         CHECK (channel IN ('web','whatsapp','telegram','email','call','manual')),
  status                 text NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft','structured','confirmed','converted','rejected','abandoned')),
  language               text NOT NULL DEFAULT 'te',
  raw_text               text,
  category_hint          text,
  issue_location_text    text,
  issue_latitude         double precision,
  issue_longitude        double precision,
  issue_location_source  text,
  issue_location_precision_m double precision,
  reporter_location_text text,
  reporter_latitude      double precision,
  reporter_longitude     double precision,
  reporter_location_source text,
  reporter_location_precision_m double precision,
  structured_json        jsonb,
  citizen_answers_json   jsonb,
  ai_run_id              uuid,
  ticket_id              uuid REFERENCES tickets(id),
  rejection_reason       text,
  idempotency_key        text,
  confirmed_at           timestamptz,
  created_by_user_id     uuid REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS submissions_idem_uidx
  ON submissions(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS submissions_citizen_idx ON submissions(citizen_id, created_at DESC);

CREATE TABLE IF NOT EXISTS submission_evidence (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  submission_id   uuid NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  file_name       text NOT NULL,
  storage_path    text NOT NULL,
  mime_type       text,
  file_size_bytes bigint,
  sha256          text,
  captured_at     timestamptz,
  latitude        double precision,
  longitude       double precision,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS submission_evidence_sub_idx ON submission_evidence(submission_id);

ALTER TABLE ticket_attachments
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'internal'
    CHECK (visibility IN ('internal','citizen','authority','public')),
  ADD COLUMN IF NOT EXISTS sha256 text,
  ADD COLUMN IF NOT EXISTS provenance text;

-- -----------------------------------------------------------------------------
-- 5. Verification checks (OTP, call, media, field, document)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS verification_checks (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id        uuid REFERENCES tickets(id) ON DELETE CASCADE,
  citizen_id       uuid REFERENCES citizens(id),
  method           text NOT NULL CHECK (method IN ('otp','call','media','field','document')),
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','in_progress','passed','failed','inconclusive','cancelled')),
  mode             text NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual','automated')),
  provider         text,
  provider_ref     text,
  attempt_count    int NOT NULL DEFAULT 0,
  script_json      jsonb,
  checklist_json   jsonb,
  result_json      jsonb,
  transcript       text,
  notes            text,
  assigned_user_id uuid REFERENCES users(id),
  performed_by     uuid REFERENCES users(id),
  ai_run_id        uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS verification_checks_ticket_idx ON verification_checks(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS verification_checks_queue_idx
  ON verification_checks(organization_id, status) WHERE status IN ('pending','in_progress');

-- -----------------------------------------------------------------------------
-- 6. Case events — immutable timeline with visibility
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS case_events (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id       uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  task_id         uuid,
  communication_id uuid,
  event_type      text NOT NULL,
  actor_type      text NOT NULL CHECK (actor_type IN ('user','citizen','system','ai_agent','authority','webhook')),
  actor_user_id   uuid REFERENCES users(id),
  actor_citizen_id uuid REFERENCES citizens(id),
  actor_label     text,
  visibility      text NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal','citizen','public')),
  summary         text,
  language        text NOT NULL DEFAULT 'en',
  reason          text,
  data_json       jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS case_events_ticket_idx ON case_events(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS case_events_org_idx ON case_events(organization_id, created_at DESC);

CREATE OR REPLACE FUNCTION case_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'case_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS case_events_no_update ON case_events;
CREATE TRIGGER case_events_no_update BEFORE UPDATE OR DELETE ON case_events
  FOR EACH ROW EXECUTE FUNCTION case_events_immutable();

-- -----------------------------------------------------------------------------
-- 7. Durable job queue
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  job_type        text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued','running','succeeded','failed','dead','cancelled')),
  run_at          timestamptz NOT NULL DEFAULT now(),
  attempts        int NOT NULL DEFAULT 0,
  max_attempts    int NOT NULL DEFAULT 5,
  last_error      text,
  result_json     jsonb,
  locked_at       timestamptz,
  locked_by       text,
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_idem_uidx ON jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_ready_idx ON jobs(run_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_type_idx ON jobs(job_type, created_at DESC);

-- Stage changes (from any code path) become citizen-visible case events.
CREATE OR REPLACE FUNCTION ticket_stage_history_to_case_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid;
BEGIN
  SELECT organization_id INTO v_org FROM tickets WHERE id = NEW.ticket_id;
  IF v_org IS NULL THEN RETURN NEW; END IF;
  INSERT INTO case_events (organization_id, ticket_id, event_type, actor_type, actor_user_id,
                           visibility, summary, reason, data_json, created_at)
  VALUES (v_org, NEW.ticket_id, 'status_changed',
          CASE WHEN NEW.system_action OR NEW.changed_by IS NULL THEN 'system' ELSE 'user' END,
          NEW.changed_by, 'citizen', NULL, NEW.change_reason,
          jsonb_build_object('from_stage', NEW.from_stage, 'to_stage', NEW.to_stage,
                             'from_sub_status', NEW.from_sub_status, 'to_sub_status', NEW.to_sub_status),
          NEW.created_at);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ticket_stage_history_case_event ON ticket_stage_history;
CREATE TRIGGER ticket_stage_history_case_event AFTER INSERT ON ticket_stage_history
  FOR EACH ROW EXECUTE FUNCTION ticket_stage_history_to_case_event();

-- Citizen-visible events enqueue a notification job (web/email/call cases;
-- telegram/whatsapp tickets keep using the existing citizenNotifier).
CREATE OR REPLACE FUNCTION case_event_enqueue_citizen_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_channel text;
BEGIN
  IF NEW.visibility = 'internal' THEN RETURN NEW; END IF;
  SELECT source_channel INTO v_channel FROM tickets WHERE id = NEW.ticket_id;
  IF v_channel NOT IN ('web','email','call') THEN RETURN NEW; END IF;
  -- Short delay lets related events from the same action land first so the
  -- notifier can collapse them into one message.
  INSERT INTO jobs (organization_id, job_type, payload, idempotency_key, run_at)
  VALUES (NEW.organization_id, 'notify_citizen',
          jsonb_build_object('case_event_id', NEW.id, 'ticket_id', NEW.ticket_id),
          'notify_citizen:' || NEW.id::text, now() + interval '10 seconds')
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS case_event_notify ON case_events;
CREATE TRIGGER case_event_notify AFTER INSERT ON case_events
  FOR EACH ROW EXECUTE FUNCTION case_event_enqueue_citizen_notify();

-- -----------------------------------------------------------------------------
-- 8. AI run traces (AI control plane)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_runs (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id       uuid REFERENCES tickets(id) ON DELETE SET NULL,
  submission_id   uuid REFERENCES submissions(id) ON DELETE SET NULL,
  agent           text NOT NULL CHECK (agent IN (
                    'structuring','verification_call','resolution','content','follow_up',
                    'escalation','translation','response_summary','routing')),
  model           text,
  prompt_version  text NOT NULL,
  language        text,
  input_refs_json jsonb,
  output_json     jsonb,
  status          text NOT NULL CHECK (status IN ('succeeded','failed','fallback','invalid_output')),
  confidence      double precision,
  latency_ms      int,
  error           text,
  review_decision text CHECK (review_decision IN ('accepted','edited','rejected')),
  reviewed_by     uuid REFERENCES users(id),
  reviewed_at     timestamptz,
  review_notes    text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_runs_ticket_idx ON ai_runs(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_runs_agent_idx ON ai_runs(organization_id, agent, created_at DESC);

-- -----------------------------------------------------------------------------
-- 9. Resolution plans + tasks (sub-tasks; one task can serve many cases)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resolution_plans (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id             uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  status                text NOT NULL DEFAULT 'pending_approval'
                        CHECK (status IN ('pending_approval','approved','rejected','superseded')),
  issue_type            text,
  category              text,
  summary               text,
  plan_json             jsonb NOT NULL,
  authority_candidates_json jsonb,
  questions_for_gro_json jsonb,
  ai_run_id             uuid REFERENCES ai_runs(id),
  decided_by            uuid REFERENCES users(id),
  decided_at            timestamptz,
  decision_reason       text,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS resolution_plans_ticket_idx ON resolution_plans(ticket_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id                      uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title                   text NOT NULL,
  description             text,
  task_type               text NOT NULL DEFAULT 'general'
                          CHECK (task_type IN ('general','verification','field_visit','contact_authority',
                                               'follow_up','document','citizen_contact','escalation')),
  status                  text NOT NULL DEFAULT 'unassigned'
                          CHECK (status IN ('unassigned','assigned','picked_up','in_progress','on_hold',
                                            'waiting_for_reply','cancelled','closed')),
  owner_user_id           uuid REFERENCES users(id),
  suggested_role          text,
  due_at                  timestamptz,
  sla_paused_at           timestamptz,
  sla_paused_seconds      bigint NOT NULL DEFAULT 0,
  hold_reason             text,
  depends_on_task_id      uuid REFERENCES tasks(id),
  plan_id                 uuid REFERENCES resolution_plans(id),
  authority_contact_id    uuid REFERENCES directory_contacts(id),
  evidence_required_json  jsonb,
  sort_order              int NOT NULL DEFAULT 0,
  created_by              uuid REFERENCES users(id),
  created_by_agent        text,
  cancel_reason           text,
  closed_at               timestamptz,
  closure_note            text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_org_status_idx ON tasks(organization_id, status);
CREATE INDEX IF NOT EXISTS tasks_owner_idx ON tasks(owner_user_id, status);

CREATE TABLE IF NOT EXISTS task_tickets (
  task_id    uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  ticket_id  uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  linked_by  uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, ticket_id)
);
CREATE INDEX IF NOT EXISTS task_tickets_ticket_idx ON task_tickets(ticket_id);

CREATE TABLE IF NOT EXISTS task_status_history (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id     uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  changed_by  uuid REFERENCES users(id),
  actor_type  text NOT NULL DEFAULT 'user',
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_status_history_task_idx ON task_status_history(task_id, created_at);

-- -----------------------------------------------------------------------------
-- 10. Authority directory: jurisdiction, escalation chain, freshness
-- -----------------------------------------------------------------------------
ALTER TABLE directory_contacts
  ADD COLUMN IF NOT EXISTS department         text,
  ADD COLUMN IF NOT EXISTS jurisdiction_level text,
  ADD COLUMN IF NOT EXISTS escalation_level   int NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS parent_contact_id  uuid REFERENCES directory_contacts(id),
  ADD COLUMN IF NOT EXISTS whatsapp           text,
  ADD COLUMN IF NOT EXISTS is_public_authority boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS source_id          uuid,
  ADD COLUMN IF NOT EXISTS source_url         text,
  ADD COLUMN IF NOT EXISTS external_ref       text,
  ADD COLUMN IF NOT EXISTS last_verified_at   timestamptz,
  ADD COLUMN IF NOT EXISTS valid_until        timestamptz,
  ADD COLUMN IF NOT EXISTS bounce_count       int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bounced_at    timestamptz;

ALTER TABLE directory_contacts ALTER COLUMN created_by DROP NOT NULL;

CREATE TABLE IF NOT EXISTS directory_sources (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name                   text NOT NULL,
  url                    text NOT NULL,
  format                 text NOT NULL DEFAULT 'json' CHECK (format IN ('json','csv')),
  field_map_json         jsonb,
  refresh_interval_hours int NOT NULL DEFAULT 168,
  active                 boolean NOT NULL DEFAULT true,
  last_fetched_at        timestamptz,
  last_status            text,
  last_error             text,
  last_stats_json        jsonb,
  created_by             uuid REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS directory_contacts_source_ref_uidx
  ON directory_contacts(source_id, external_ref) WHERE source_id IS NOT NULL AND external_ref IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 11. Communications (drafts, approvals, send, delivery, replies)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS communications (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id              uuid REFERENCES tickets(id) ON DELETE CASCADE,
  task_id                uuid REFERENCES tasks(id) ON DELETE SET NULL,
  channel                text NOT NULL CHECK (channel IN ('email','whatsapp','sms','letter','social_post')),
  direction              text NOT NULL DEFAULT 'outbound' CHECK (direction IN ('outbound','inbound')),
  purpose                text NOT NULL DEFAULT 'authority_complaint'
                         CHECK (purpose IN ('authority_complaint','follow_up','escalation','citizen_update',
                                            'information_request','public_post','authority_reply','other')),
  status                 text NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft','pending_approval','approved','rejected','queued','sent',
                                           'delivered','bounced','failed','received','superseded')),
  approval_by            text NOT NULL DEFAULT 'staff' CHECK (approval_by IN ('citizen','staff','none')),
  language               text NOT NULL DEFAULT 'en',
  subject                text,
  body                   text,
  translations_json      jsonb,
  recipients_json        jsonb NOT NULL DEFAULT '[]'::jsonb,
  from_address           text,
  reply_to_address       text,
  thread_key             text,
  version                int NOT NULL DEFAULT 1,
  previous_version_id    uuid REFERENCES communications(id),
  in_reply_to_id         uuid REFERENCES communications(id),
  follow_up_of_id        uuid REFERENCES communications(id),
  follow_up_count        int NOT NULL DEFAULT 0,
  next_follow_up_at      timestamptz,
  follow_up_stopped_at   timestamptz,
  escalation_level       int NOT NULL DEFAULT 1,
  ai_run_id              uuid REFERENCES ai_runs(id),
  approved_by_user_id    uuid REFERENCES users(id),
  approved_by_citizen_id uuid REFERENCES citizens(id),
  approved_at            timestamptz,
  rejected_reason        text,
  sent_at                timestamptz,
  delivered_at           timestamptz,
  provider               text,
  provider_message_id    text,
  raw_inbound_json       jsonb,
  summary_json           jsonb,
  created_by_user_id     uuid REFERENCES users(id),
  created_by_citizen_id  uuid REFERENCES citizens(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS communications_ticket_idx ON communications(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS communications_thread_idx ON communications(thread_key);
CREATE INDEX IF NOT EXISTS communications_provider_idx ON communications(provider_message_id);
CREATE INDEX IF NOT EXISTS communications_followup_idx
  ON communications(next_follow_up_at) WHERE next_follow_up_at IS NOT NULL AND follow_up_stopped_at IS NULL;
CREATE INDEX IF NOT EXISTS communications_approval_idx
  ON communications(organization_id, status) WHERE status = 'pending_approval';

CREATE TABLE IF NOT EXISTS communication_events (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  communication_id  uuid NOT NULL REFERENCES communications(id) ON DELETE CASCADE,
  event_type        text NOT NULL CHECK (event_type IN ('created','edited','submitted','approved','rejected',
                       'queued','sent','delivered','bounced','complaint','failed','reply_received')),
  provider          text,
  provider_event_id text,
  actor_user_id     uuid REFERENCES users(id),
  actor_citizen_id  uuid REFERENCES citizens(id),
  data_json         jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS communication_events_comm_idx ON communication_events(communication_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS communication_events_provider_uidx
  ON communication_events(provider, provider_event_id) WHERE provider_event_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 12. Escalations (to GRO internally, or to higher authority externally)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS escalations (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id          uuid REFERENCES tickets(id) ON DELETE CASCADE,
  task_id            uuid REFERENCES tasks(id) ON DELETE SET NULL,
  communication_id   uuid REFERENCES communications(id) ON DELETE SET NULL,
  target             text NOT NULL CHECK (target IN ('gro','authority')),
  level              int NOT NULL DEFAULT 1,
  trigger_type       text NOT NULL CHECK (trigger_type IN ('sla_breach','no_reply','bounce','ai_uncertain',
                                                            'citizen_reopen','manual','task_overdue')),
  reason             text NOT NULL,
  target_contact_id  uuid REFERENCES directory_contacts(id),
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved','dismissed')),
  created_by_agent   text,
  created_by         uuid REFERENCES users(id),
  handled_by         uuid REFERENCES users(id),
  handled_at         timestamptz,
  resolution_note    text,
  dedupe_key         text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS escalations_dedupe_uidx
  ON escalations(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('open','acknowledged');
CREATE INDEX IF NOT EXISTS escalations_open_idx ON escalations(organization_id, status, created_at DESC);

-- -----------------------------------------------------------------------------
-- 13. Translation cache (instant vernacular switching on dynamic content)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS translation_cache (
  source_hash     text NOT NULL,
  target_language text NOT NULL,
  translated_text text NOT NULL,
  model           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_hash, target_language)
);

-- -----------------------------------------------------------------------------
-- 14. Political feed
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS feed_sources (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  url              text NOT NULL,
  kind             text NOT NULL DEFAULT 'rss' CHECK (kind IN ('rss','atom','json','link')),
  language         text,
  active           boolean NOT NULL DEFAULT true,
  refresh_minutes  int NOT NULL DEFAULT 30,
  last_fetched_at  timestamptz,
  last_status      text,
  last_error       text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, url)
);

CREATE TABLE IF NOT EXISTS feed_items (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id       uuid REFERENCES feed_sources(id) ON DELETE CASCADE,
  guid            text NOT NULL,
  title           text NOT NULL,
  link            text,
  summary         text,
  image_url       text,
  language        text,
  published_at    timestamptz,
  pinned          boolean NOT NULL DEFAULT false,
  hidden          boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, guid)
);
CREATE INDEX IF NOT EXISTS feed_items_org_idx ON feed_items(organization_id, published_at DESC);


-- >>> 019_bharosa_email_call_intake.sql

-- =============================================================================
-- Bharosa: email + assisted-call intake
-- Version: 019
--
-- Email intake: a complaint emailed to the intake address becomes a draft
-- submission. The citizen gets a one-time link, verifies their mobile by OTP,
-- reviews the AI summary and confirms — only then does it become a case.
-- Assisted call intake reuses created_by_user_id (staff who logged the call).
-- =============================================================================

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS contact_email     text,
  ADD COLUMN IF NOT EXISTS contact_name      text,
  ADD COLUMN IF NOT EXISTS contact_phone     text,
  ADD COLUMN IF NOT EXISTS subject           text,
  ADD COLUMN IF NOT EXISTS inbound_message_id text,
  ADD COLUMN IF NOT EXISTS claim_token_hash  text,
  ADD COLUMN IF NOT EXISTS claim_expires_at  timestamptz,
  ADD COLUMN IF NOT EXISTS claimed_at        timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS submissions_claim_token_uidx
  ON submissions(claim_token_hash) WHERE claim_token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS submissions_inbound_msg_uidx
  ON submissions(organization_id, inbound_message_id) WHERE inbound_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS submissions_contact_email_idx
  ON submissions(organization_id, lower(contact_email), created_at DESC) WHERE contact_email IS NOT NULL;
CREATE INDEX IF NOT EXISTS submissions_staff_idx
  ON submissions(organization_id, created_by_user_id, created_at DESC) WHERE created_by_user_id IS NOT NULL;


-- >>> 020_citizen_email_otp.sql

-- Citizen login can prove either a mobile number (SMS) or an email (SES).

ALTER TABLE citizen_otps ALTER COLUMN phone_e164 DROP NOT NULL;
ALTER TABLE citizen_otps ADD COLUMN IF NOT EXISTS email text;

ALTER TABLE citizen_otps DROP CONSTRAINT IF EXISTS citizen_otps_destination_chk;
ALTER TABLE citizen_otps ADD CONSTRAINT citizen_otps_destination_chk
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL);

CREATE INDEX IF NOT EXISTS citizen_otps_email_idx
  ON citizen_otps (organization_id, lower(email), created_at DESC)
  WHERE email IS NOT NULL;

ALTER TABLE citizens ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS citizens_org_email_uidx
  ON citizens (organization_id, lower(email))
  WHERE email IS NOT NULL;


-- >>> 021_guide_sessions.sql

-- Website help-agent conversations. No citizen login: the browser keeps the session id,
-- and name / phone / email are collected inside the chat when a case has to be raised.

CREATE TABLE IF NOT EXISTS guide_sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  language        text NOT NULL DEFAULT 'te',
  status          text NOT NULL DEFAULT 'open',
  problem_id      text,
  contact_json    jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft_json      jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT guide_sessions_language_chk CHECK (language IN ('te', 'en', 'hi')),
  CONSTRAINT guide_sessions_status_chk CHECK (status IN ('open', 'satisfied', 'raised'))
);

CREATE INDEX IF NOT EXISTS guide_sessions_phone_idx
  ON guide_sessions (organization_id, (contact_json->>'phone'), updated_at DESC);

CREATE TABLE IF NOT EXISTS guide_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  uuid NOT NULL REFERENCES guide_sessions(id) ON DELETE CASCADE,
  role        text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT guide_messages_role_chk CHECK (role IN ('user', 'assistant'))
);

CREATE INDEX IF NOT EXISTS guide_messages_session_idx
  ON guide_messages (session_id, created_at);


-- >>> 022_guide_agent.sql

-- The help voice agent records its runs as agent 'guide'.
ALTER TABLE ai_runs DROP CONSTRAINT IF EXISTS ai_runs_agent_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_agent_check CHECK (agent IN (
  'structuring','verification_call','resolution','content','follow_up',
  'escalation','translation','response_summary','routing','guide'
));


-- >>> 023_citizen_guide_memory.sql

-- Persistent Guide memory for logged-in citizens + optional OpenClaw sync.
-- Source of truth stays in vocal-api; OpenClaw may mirror notes for staff enrichment.

ALTER TABLE guide_sessions
  ADD COLUMN IF NOT EXISTS citizen_id uuid REFERENCES citizens(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS guide_sessions_citizen_idx
  ON guide_sessions (organization_id, citizen_id, updated_at DESC)
  WHERE citizen_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS citizen_guide_memory (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  citizen_id      uuid NOT NULL REFERENCES citizens(id) ON DELETE CASCADE,
  profile_json    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT citizen_guide_memory_org_citizen_uq UNIQUE (organization_id, citizen_id)
);

CREATE INDEX IF NOT EXISTS citizen_guide_memory_updated_idx
  ON citizen_guide_memory (organization_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS citizen_guide_memory_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  memory_id   uuid NOT NULL REFERENCES citizen_guide_memory(id) ON DELETE CASCADE,
  event_type  text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT citizen_guide_memory_events_type_chk CHECK (
    event_type IN (
      'problem_mentioned',
      'topic_switch',
      'raised',
      'satisfied',
      'wants_desk',
      'area_given',
      'session_touch'
    )
  )
);

CREATE INDEX IF NOT EXISTS citizen_guide_memory_events_mem_idx
  ON citizen_guide_memory_events (memory_id, created_at DESC);


-- >>> 024_whatsapp_guide.sql

-- WhatsApp (Telinfy) <-> Bharosa guide chatbot.
--  * whatsapp_guide_sessions: which guide session a WhatsApp number is currently chatting in
--  * whatsapp_inbound_dedupe: Telinfy/Meta retry webhooks; each provider message id is handled once

CREATE TABLE IF NOT EXISTS whatsapp_guide_sessions (
  organization_id uuid        NOT NULL,
  wa_id           text        NOT NULL,           -- digits only, e.g. 919876543210
  session_id      uuid        NOT NULL REFERENCES guide_sessions(id) ON DELETE CASCADE,
  last_inbound_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, wa_id)
);

CREATE TABLE IF NOT EXISTS whatsapp_inbound_dedupe (
  provider    text        NOT NULL,
  message_id  text        NOT NULL,
  wa_id       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, message_id)
);

CREATE INDEX IF NOT EXISTS whatsapp_inbound_dedupe_created_idx
  ON whatsapp_inbound_dedupe (created_at);


-- >>> 025_ai_only_flow.sql

-- AI-only complaint flow (see the app repo's docs/ai-only-flow-design.md).
-- Each ticket remembers the flow it was filed under; old tickets stay 'human'.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS flow text NOT NULL DEFAULT 'human';
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_flow_check;
ALTER TABLE tickets ADD CONSTRAINT tickets_flow_check CHECK (flow IN ('human', 'ai'));
CREATE INDEX IF NOT EXISTS tickets_flow_idx ON tickets(organization_id, flow);

-- Bot <-> citizen thread, tied to a ticket.
CREATE TABLE IF NOT EXISTS case_ai_messages (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id       uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('bot', 'citizen', 'system', 'support')),
  bot             text CHECK (bot IN ('safety', 'reviewer', 'planner', 'advisor', 'tracker', 'outreach')),
  body            text NOT NULL,
  language        text,
  attachments_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_run_id       uuid REFERENCES ai_runs(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS case_ai_messages_ticket_idx ON case_ai_messages(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS case_ai_messages_org_day_idx ON case_ai_messages(organization_id, created_at);

-- Versioned bot rules (acceptance criteria, tone, banned claims). Injected into prompts.
CREATE TABLE IF NOT EXISTS ai_policies (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot             text NOT NULL CHECK (bot IN ('safety', 'reviewer', 'planner', 'advisor', 'tracker', 'outreach')),
  version         int  NOT NULL,
  rules_json      jsonb NOT NULL DEFAULT '{}'::jsonb,
  active          boolean NOT NULL DEFAULT false,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, bot, version)
);
-- At most one active version per bot per organisation.
CREATE UNIQUE INDEX IF NOT EXISTS ai_policies_one_active_idx
  ON ai_policies(organization_id, bot) WHERE active;

-- AI run log: new bots + token/cost columns (cost was not logged before).
ALTER TABLE ai_runs DROP CONSTRAINT IF EXISTS ai_runs_agent_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_agent_check CHECK (agent IN (
  'structuring','verification_call','resolution','content','follow_up',
  'escalation','translation','response_summary','routing','guide',
  'safety','reviewer','planner','advisor','tracker'
));
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS policy_version int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS prompt_tokens int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS completion_tokens int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS cost_usd numeric(12, 6);
CREATE INDEX IF NOT EXISTS ai_runs_org_day_idx ON ai_runs(organization_id, created_at);

-- Escalations raised by the AI flow go to the GRO / customer support.
ALTER TABLE escalations DROP CONSTRAINT IF EXISTS escalations_trigger_type_check;
ALTER TABLE escalations ADD CONSTRAINT escalations_trigger_type_check CHECK (trigger_type IN (
  'sla_breach','no_reply','bounce','ai_uncertain','citizen_reopen','manual','task_overdue',
  'ai_needs_human','ai_failure','ai_budget_cap','ai_likely_fake','ai_rounds_exhausted'
));


-- >>> 026_ai_runs_outreach.sql

-- Allow the Outreach bot in ai_runs (it already exists in case_ai_messages / ai_policies from 025).
ALTER TABLE ai_runs DROP CONSTRAINT IF EXISTS ai_runs_agent_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_agent_check CHECK (agent IN (
  'structuring','verification_call','resolution','content','follow_up',
  'escalation','translation','response_summary','routing','guide',
  'safety','reviewer','planner','advisor','tracker','outreach'
));


-- >>> 027_ai_flow_consent_and_alerts.sql

-- AI-only flow: citizen consent to the AI assistant, and alert tracking for support escalations.
ALTER TABLE citizen_consents DROP CONSTRAINT IF EXISTS citizen_consents_consent_type_check;
ALTER TABLE citizen_consents ADD CONSTRAINT citizen_consents_consent_type_check CHECK (consent_type IN (
  'terms','privacy','share_with_authority','contact_by_phone','whatsapp_updates','public_status','location_exact','media_use',
  'ai_assistant'
));

ALTER TABLE escalations ADD COLUMN IF NOT EXISTS alerted_at timestamptz;
ALTER TABLE escalations ADD COLUMN IF NOT EXISTS realerted_at timestamptz;
CREATE INDEX IF NOT EXISTS escalations_ai_open_idx ON escalations(organization_id, created_at)
  WHERE status = 'open' AND dedupe_key LIKE 'aiflow:%';


-- >>> 028_ai_subtasks.sql

-- AI-only flow: the Advisor's steps for a subtask live next to the task the Planner created.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS solution_json jsonb;


-- >>> 029_communication_moderation_event.sql

-- Outgoing AI drafts are checked by content rules; a blocked draft is logged as its own event.
ALTER TABLE communication_events DROP CONSTRAINT IF EXISTS communication_events_event_type_check;
ALTER TABLE communication_events ADD CONSTRAINT communication_events_event_type_check CHECK (event_type IN (
  'created','edited','submitted','approved','rejected','queued','sent','delivered','bounced','complaint','failed','reply_received',
  'moderation_blocked'
));


-- >>> 030_communication_delivery_mode.sql

-- Who sends an approved message: the platform (SES, as before) or the citizen themselves (copy / mailto / share link).
ALTER TABLE communications ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'platform'
  CHECK (delivery_mode IN ('platform','self'));


-- >>> 031_flow_alert_log.sql

-- One row per (organisation, threshold, day): the AI-flow threshold alert email is sent at most once a day per threshold.
CREATE TABLE IF NOT EXISTS flow_alert_log (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  alert_key       text NOT NULL,
  day             date NOT NULL,
  value           numeric,
  sent_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, alert_key, day)
);


-- >>> 032_ai_knowledge_base.sql

-- Knowledge base for the AI flow (RAG). Plain Postgres: embeddings are stored as double precision[] and compared in Node.
-- Tech debt: move to pgvector (extension + vector column + ivfflat/hnsw index) once the base outgrows ~5,000 chunks.
CREATE TABLE IF NOT EXISTS kb_documents (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug            text NOT NULL,
  title           text NOT NULL,
  topic           text NOT NULL DEFAULT 'general',
  language        text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'te')),
  -- draft = written by the build team, not yet reviewed by a person who owns the facts
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed')),
  content_hash    text NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  document_id     uuid NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  idx             int  NOT NULL,
  content         text NOT NULL,
  embedding       double precision[],
  embedding_model text,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  UNIQUE (document_id, idx)
);
CREATE INDEX IF NOT EXISTS kb_chunks_org_idx ON kb_chunks(organization_id);
CREATE INDEX IF NOT EXISTS kb_chunks_tsv_idx ON kb_chunks USING gin(tsv);


-- >>> 033_ai_message_body_i18n.sql

-- The plan message the AI posts to the citizen, in both languages: {"en": "...", "te": "..."}.
-- NULL for every other message and for older plans; readers fall back to body.
ALTER TABLE case_ai_messages ADD COLUMN IF NOT EXISTS body_i18n jsonb;


-- >>> 034_device_tokens.sql

-- Push notification device tokens (Firebase Cloud Messaging). One row per token; a token that moves to another
-- owner (shared device, new login) is reassigned. Dead tokens are deleted when a send reports them invalid.
CREATE TABLE IF NOT EXISTS device_tokens (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_type      text NOT NULL CHECK (owner_type IN ('citizen', 'user')),
  owner_id        uuid NOT NULL,
  token           text NOT NULL UNIQUE,
  platform        text NOT NULL CHECK (platform IN ('ios', 'android', 'web')),
  language        text CHECK (language IN ('en', 'te')),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_tokens_owner_idx ON device_tokens(owner_type, owner_id);
