-- Схема ASSEMBLY OS для PostgreSQL.
--
-- Порт со SQLite. Отличия, которые пришлось решить, и почему именно так:
--
--   INTEGER PRIMARY KEY AUTOINCREMENT → GENERATED ALWAYS AS IDENTITY.
--   Это стандартный SQL и, в отличие от SERIAL, не оставляет за собой
--   отдельную последовательность, права на которую надо выдавать вручную.
--
--   Времена остаются TEXT в формате 'YYYY-MM-DD HH:MM:SS' UTC.
--   Соблазн перейти на timestamptz велик, но весь код — сравнения, сортировки,
--   формат в интерфейсе, перевод в ташкентское время — построен вокруг этой
--   строки. Менять тип и логику одновременно значит не понять, что сломалось.
--   Перевод типов — отдельная работа после переезда.
--
--   datetime('now') → to_char(now() AT TIME ZONE 'UTC', ...) с тем же видом.
--
--   COLLATE NOCASE в запросах заменён на ILIKE, а уникальность логина —
--   на уникальный индекс по lower(login): в Postgres регистронезависимость
--   задаётся индексом, а не свойством колонки.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  login         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL,
  department    TEXT,
  position      TEXT,
  uyushma_id    INTEGER,
  loyiha_id     INTEGER,
  manager_id    INTEGER,
  phone         TEXT,
  email         TEXT,
  lang          TEXT NOT NULL DEFAULT 'uz',
  is_active     INTEGER NOT NULL DEFAULT 1,
  last_seen     TEXT,
  -- BIGINT, не INTEGER: в SQLite INTEGER 64-битный, а Telegram выдаёт
  -- идентификаторы больше 2^31 с 2021 года — в int4 они не помещаются и
  -- переносятся ошибкой «out of range», останавливая весь перенос.
  telegram_id   BIGINT,
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE IF NOT EXISTS uyushmalar (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          TEXT NOT NULL,
  short_name    TEXT NOT NULL,
  sector        TEXT NOT NULL,
  region        TEXT NOT NULL,
  members_count INTEGER NOT NULL DEFAULT 0,
  head_user_id  INTEGER,
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE IF NOT EXISTS loyihalar (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code       TEXT NOT NULL,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'FAOL',
  progress   INTEGER NOT NULL DEFAULT 0,
  -- DOUBLE PRECISION, а не REAL: REAL в Postgres — четыре байта, точных
  -- цифр в нём около семи. Бюджет в сумах это число больше, и REAL округлил
  -- бы его молча, при переносе и в каждом SUM(budget) после.
  budget     DOUBLE PRECISION NOT NULL DEFAULT 0,
  owner_id   INTEGER,
  uyushma_id INTEGER,
  deadline   TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- Added after the first release: the public site's blurb and the number
  -- it lists each project under, so the panel and assembly.uz can be read
  -- side by side.
  description TEXT,
  site_no     INTEGER
);

CREATE TABLE IF NOT EXISTS tasks (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code           TEXT NOT NULL,
  title          TEXT NOT NULL,
  description    TEXT,
  from_user_id   INTEGER NOT NULL REFERENCES users(id),
  to_user_id     INTEGER NOT NULL REFERENCES users(id),
  to_department  TEXT,
  priority       TEXT NOT NULL DEFAULT 'ORTA',
  status         TEXT NOT NULL DEFAULT 'YANGI',
  deadline       TEXT,
  loyiha_id      INTEGER,
  uyushma_id     INTEGER,
  result_comment TEXT,
  created_at     TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  accepted_at    TEXT,
  submitted_at   TEXT,
  closed_at      TEXT
);

CREATE TABLE IF NOT EXISTS task_events (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  action     TEXT NOT NULL,
  comment    TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- A named conversation with more than two people in it.
CREATE TABLE IF NOT EXISTS chat_groups (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title      TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id),
  joined_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  PRIMARY KEY (group_id, user_id)
);

-- "Read" in a group is per member, so it cannot live on the message row the
-- way `messages.read_at` does for a one-to-one thread. Each member keeps a
-- high-water mark instead.
CREATE TABLE IF NOT EXISTS group_reads (
  group_id     INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);

-- `body` doubles as the caption of an attachment, so it may be empty (never
-- NULL) on a photo/voice/file row. `kind` says which shape the row is; the
-- file_* columns are all NULL when kind = 'text'.
--
-- Exactly one of `to_user_id` / `group_id` is set: the first addresses one
-- colleague, the second a group. Keeping both kinds in one table means
-- attachments, ids and the /api/files route work the same either way.
CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_user_id INTEGER NOT NULL REFERENCES users(id),
  to_user_id   INTEGER REFERENCES users(id),
  group_id     INTEGER REFERENCES chat_groups(id) ON DELETE CASCADE,
  body         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'text',
  file_name    TEXT,
  file_size    INTEGER,
  file_mime    TEXT,
  -- Path relative to data/uploads. Never sent to the client: attachments are
  -- fetched by message id through /api/files, which re-checks the reader.
  file_key     TEXT,
  -- Voice length in seconds, as measured by the recorder. NULL otherwise.
  duration     INTEGER,
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  read_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_to    ON tasks(to_user_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_from  ON tasks(from_user_id, status);
CREATE INDEX IF NOT EXISTS idx_msg_pair    ON messages(from_user_id, to_user_id, id);
CREATE INDEX IF NOT EXISTS idx_gm_user     ON group_members(user_id, group_id);
-- В SQLite этот индекс жил в db.ts: там схема выполнялась против таблицы,
-- в которой group_id ещё не было, и индекс ждал миграцию. Здесь group_id
-- объявлен в CREATE TABLE выше, ждать нечего — а db.ts после переезда не
-- останется, и без этой строки индекса не будет вовсе.
CREATE INDEX IF NOT EXISTS idx_msg_group   ON messages(group_id, id);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, id);

-- ------------------------------------------------------------------
-- AI agents (TZ §10). One row per orchestrated run, one per proposal.
-- ------------------------------------------------------------------

-- Every agent run, whatever its outcome — this is the audit log the spec
-- requires at the end of the pattern, written even when the policy check
-- refuses to let the agent start.
CREATE TABLE IF NOT EXISTS agent_runs (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent       TEXT NOT NULL,
  -- 'manual' | 'schedule' | 'event'
  trigger     TEXT NOT NULL,
  -- Who set it off: an admin session has no user row, so this may be NULL.
  actor       TEXT NOT NULL,
  -- 'ok' | 'blocked' | 'error'
  status      TEXT NOT NULL,
  -- Why a run was blocked, or what went wrong.
  detail      TEXT,
  -- Rows the agent was allowed to read, and how long the whole run took.
  context_rows INTEGER NOT NULL DEFAULT 0,
  proposals   INTEGER NOT NULL DEFAULT 0,
  tokens_in   INTEGER NOT NULL DEFAULT 0,
  tokens_out  INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  used_model  TEXT,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- Who submitted the material, and what it was, once runs stopped being
  -- anonymous.
  owner_user_id INTEGER,
  source_kind   TEXT,
  source_ref    TEXT
);

-- What the agent proposes to do. Nothing here has happened yet: an action
-- that needs approval waits in 'pending' until a human decides.
CREATE TABLE IF NOT EXISTS agent_proposals (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id      INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  -- The action verb, always one the agent's action scope allows.
  action      TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  -- 'P1'..'P4' — drives the notification policy in TZ §11.1.
  severity    TEXT NOT NULL DEFAULT 'P3',
  -- The entity this concerns, so a reader can follow the citation.
  subject_kind TEXT,
  subject_id   INTEGER,
  -- JSON payload the executor needs. Never executed before approval.
  payload     TEXT,
  -- 'pending' | 'approved' | 'rejected' | 'executed' | 'failed' | 'auto'
  status      TEXT NOT NULL DEFAULT 'pending',
  decided_by  TEXT,
  decided_at  TEXT,
  result      TEXT,
  -- Who must look at this before it takes effect: the head of the proposed
  -- assignee's department. The submitter is the fallback when the department
  -- has no head — a proposal nobody owns is a proposal nobody acts on.
  reviewer_user_id INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- The reviewer, once proposals started being approved by a person.
  owner_user_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_at   ON agent_runs(id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_prop_stat ON agent_proposals(status, id DESC);

-- Who submitted the source and what it was. A run started from the admin
-- panel has no owner; one started by a department head does, and that person
-- is the one allowed to approve its proposals.
CREATE TABLE IF NOT EXISTS meetings (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title        TEXT NOT NULL,
  owner_id     INTEGER NOT NULL REFERENCES users(id),
  -- Storage key of the recording, when one was kept. Transcript is the
  -- analysed artefact; the audio is evidence.
  audio_key    TEXT,
  duration     INTEGER,
  transcript   TEXT NOT NULL,
  -- Recognition language: 'uz-UZ' | 'ru-RU' | 'en-US'.
  lang         TEXT NOT NULL DEFAULT 'uz-UZ',
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- Meetings became CRM records as well as recordings: who was there, where
  -- it happened, and what was agreed to do next.
  company_id     INTEGER,
  held_at        TEXT,
  place          TEXT,
  participants   TEXT,
  responsible_id INTEGER,
  description    TEXT,
  next_steps     TEXT,
  updated_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_meetings_owner ON meetings(owner_id, id DESC);

-- A meeting while it is still happening. The recorder uploads the audio it has
-- so far every minute; the server transcribes only the part it has not heard
-- yet (`offset_ms`) and keeps a running picture of the meeting in `state`.
-- Separate from `meetings` on purpose: this row exists before anyone knows
-- whether the recording will be worth keeping, and is deleted when it is not.
CREATE TABLE IF NOT EXISTS meeting_live (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id     INTEGER NOT NULL REFERENCES users(id),
  title        TEXT NOT NULL,
  lang         TEXT NOT NULL DEFAULT 'uz-UZ',
  audio_key    TEXT,
  -- Milliseconds of audio already transcribed. Whisper resumes from here.
  offset_ms    INTEGER NOT NULL DEFAULT 0,
  transcript   TEXT NOT NULL DEFAULT '',
  -- Characters of `transcript` already shown to the model. Speech arriving in
  -- dribs is held here until there is enough of it to be worth a round.
  analyzed_len INTEGER NOT NULL DEFAULT 0,
  -- JSON: keyPoints, decisions, plan, questions — the live picture.
  state        TEXT,
  rounds       INTEGER NOT NULL DEFAULT 0,
  tokens_in    INTEGER NOT NULL DEFAULT 0,
  tokens_out   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_live_owner ON meeting_live(owner_id, id DESC);

-- What the platform remembers between meetings.
--
-- Not a transcript archive: one row is one durable fact worth carrying into
-- the next meeting — a commitment somebody made, a decision that still binds,
-- a risk that was raised. Fed back into later analyses so the agent knows what
-- was already agreed instead of re-deriving it from scratch every time.
CREATE TABLE IF NOT EXISTS meeting_memory (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  meeting_id   INTEGER REFERENCES meetings(id),
  -- Who or what the fact is about, as written in the meeting.
  subject      TEXT NOT NULL,
  fact         TEXT NOT NULL,
  -- 'qaror' | 'majburiyat' | 'xavf' | 'kontekst'
  kind         TEXT NOT NULL DEFAULT 'kontekst',
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_memory_recent ON meeting_memory(id DESC);

-- What a meeting concluded, written once per language.
--
-- Kept apart from `meetings` (which holds the raw transcript) because this is
-- the part people actually read, and they do not all read it in the same
-- language: the chairman's summary is the same summary in Uzbek, Russian and
-- English, produced together by one analysis rather than translated afterwards.
CREATE TABLE IF NOT EXISTS meeting_conclusions (
  meeting_id  INTEGER NOT NULL REFERENCES meetings(id),
  -- 'uz' | 'ru' | 'en'. Cyrillic Uzbek reads the latin row.
  lang        TEXT NOT NULL,
  summary     TEXT NOT NULL,
  -- JSON arrays of strings, in the same order across languages.
  key_points  TEXT NOT NULL DEFAULT '[]',
  decisions   TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  PRIMARY KEY (meeting_id, lang)
);

CREATE INDEX IF NOT EXISTS idx_conclusions_at ON meeting_conclusions(meeting_id DESC);

-- Counterparties the Assembly talks to, and what those talks left behind.
--
-- Meetings are events; a relationship is not. A chairman who sits in four
-- meetings a week cannot hold "what did we already discuss with this company,
-- what did we offer, what did they need" in his head, and the transcript of a
-- meeting six weeks ago is not where he will look for it. These three tables
-- are where he looks: one row per company, its history underneath, and the
-- things worth proposing to it next.
CREATE TABLE IF NOT EXISTS partners (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Matched case-insensitively so "Uzum" and "UZUM" are one company.
  name        TEXT NOT NULL UNIQUE,
  sector      TEXT,
  first_seen  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  last_seen   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- The CRM grew onto this table after it was first written as a bare
  -- directory of names. Everything below arrived by migration, and the
  -- queries in lib/crm.ts read every one of them.
  description     TEXT,
  industry        TEXT,
  direction       TEXT,
  services        TEXT,
  country         TEXT,
  city            TEXT,
  address         TEXT,
  website         TEXT,
  email           TEXT,
  phone           TEXT,
  head_name       TEXT,
  head_position   TEXT,
  status          TEXT NOT NULL DEFAULT 'POTENTIAL',
  started_at      TEXT,
  last_contact_at TEXT,
  next_contact_at TEXT,
  notes           TEXT,
  owner_user_id   INTEGER,
  created_at      TEXT,
  updated_at      TEXT
);

-- What was said about a company in one meeting, in all three languages.
CREATE TABLE IF NOT EXISTS partner_notes (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id  INTEGER NOT NULL REFERENCES partners(id),
  meeting_id  INTEGER REFERENCES meetings(id),
  -- 'muhokama' discussed | 'taklif' we offered | 'ehtiyoj' they need
  -- | 'kelishuv' agreed | 'xavf' risk
  kind        TEXT NOT NULL DEFAULT 'muhokama',
  uz          TEXT NOT NULL,
  ru          TEXT NOT NULL,
  en          TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- What to propose next, and why. The answer to "what can I offer them?" —
-- including a match across two companies that never met each other.
CREATE TABLE IF NOT EXISTS partner_ideas (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id   INTEGER REFERENCES partners(id),
  meeting_id   INTEGER REFERENCES meetings(id),
  -- The other company, when the idea is to introduce two of them.
  match_id     INTEGER REFERENCES partners(id),
  proposal_uz  TEXT NOT NULL,
  proposal_ru  TEXT NOT NULL,
  proposal_en  TEXT NOT NULL,
  why_uz       TEXT NOT NULL DEFAULT '',
  why_ru       TEXT NOT NULL DEFAULT '',
  why_en       TEXT NOT NULL DEFAULT '',
  -- 'yangi' new | 'bajarildi' acted on | 'kerak emas' dismissed
  status       TEXT NOT NULL DEFAULT 'yangi',
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_partner_notes ON partner_notes(partner_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_partner_ideas ON partner_ideas(status, id DESC);

/* ==================================================================
   CRM: компании, контакты, совещания, договорённости, напоминания
   ================================================================== */

-- Companies. The table is still called `partners` because the AI intake has
-- been writing to it since before the CRM existed; renaming it would break
-- that path for no gain. Everything below is the full company card.
CREATE TABLE IF NOT EXISTS company_fields_marker (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY);

CREATE TABLE IF NOT EXISTS contacts (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  first_name    TEXT NOT NULL,
  last_name     TEXT NOT NULL DEFAULT '',
  position      TEXT,
  phone         TEXT,
  email         TEXT,
  telegram      TEXT,
  -- Exactly one contact per company should carry this; enforced in code,
  -- because SQLite cannot express "at most one true per group".
  is_head       INTEGER NOT NULL DEFAULT 0,
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id, is_head DESC);

-- One thing somebody committed to in a meeting.
--
-- Deliberately separate from `tasks`. A task is internal work assigned to a
-- colleague through the platform's own workflow; an agreement is what the
-- Assembly and a company undertook together, and it survives whether or not
-- anyone turned it into a task. The two are linked, not merged.
CREATE TABLE IF NOT EXISTS agreements (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    INTEGER REFERENCES partners(id) ON DELETE CASCADE,
  meeting_id    INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  -- The task raised to carry it out, when one was.
  task_id       INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  description   TEXT NOT NULL,
  -- Who owes it. A staff member where we know them; free text where the
  -- commitment sits with the other side ("Ularning moliya bo'limi").
  owner_user_id INTEGER REFERENCES users(id),
  owner_name    TEXT,
  -- 'YYYY-MM-DD'. Null means the meeting set no date.
  deadline      TEXT,
  -- NEW | IN_PROGRESS | DONE | CANCELLED. "Overdue" is never stored: it is
  -- derived from the deadline at read time, so it can never go stale and
  -- needs no nightly job.
  status        TEXT NOT NULL DEFAULT 'NEW',
  priority      TEXT NOT NULL DEFAULT 'ORTA',
  note          TEXT,
  -- Written by the AI analysis rather than typed by a person.
  source        TEXT NOT NULL DEFAULT 'manual',
  created_by    INTEGER REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  done_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_agree_company  ON agreements(company_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_agree_deadline ON agreements(status, deadline);
CREATE INDEX IF NOT EXISTS idx_agree_owner    ON agreements(owner_user_id, status);

CREATE TABLE IF NOT EXISTS reminders (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id  INTEGER REFERENCES agreements(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  -- 'YYYY-MM-DD HH:MM:SS' UTC, like every other instant in this database.
  remind_at     TEXT NOT NULL,
  -- 'deadline' | 'followup' | 'manual'
  kind          TEXT NOT NULL DEFAULT 'deadline',
  -- PENDING | SENT | DISMISSED
  status        TEXT NOT NULL DEFAULT 'PENDING',
  message       TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  sent_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_remind_due ON reminders(status, remind_at);
CREATE INDEX IF NOT EXISTS idx_remind_user ON reminders(user_id, status, remind_at);

-- In-app notifications.
--
-- Written at the moment something happens to a person — a task lands on them,
-- an agreement they own comes due, a proposal needs their review. Stored rather
-- than derived because the one thing a notification must remember is whether it
-- has been read, and that cannot be computed from the underlying record.
CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'task' | 'reminder' | 'agreement' | 'review' | 'meeting'
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  href        TEXT NOT NULL DEFAULT '/dashboard',
  -- What it is about, so the same event is never announced twice.
  entity      TEXT,
  entity_id   INTEGER,
  read_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at, id DESC);
-- The uniqueness that makes delivery idempotent: one notification per person
-- per thing. A sweep that runs twice writes once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_once
  ON notifications(user_id, kind, entity, entity_id)
  WHERE entity IS NOT NULL;

-- The AI chat, kept so that a refresh does not throw the conversation away.
--
-- Server-side rather than in the browser on purpose: the answers quote what
-- was said in negotiations, and localStorage on a shared office machine would
-- leave one person's questions sitting there for the next person to log in.
-- Here it is scoped to the account, follows them to their phone, and goes
-- when the account goes.
CREATE TABLE IF NOT EXISTS assistant_messages (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'user' | 'assistant'
  role        TEXT NOT NULL,
  content     TEXT NOT NULL,
  -- The source links shown under an answer, as JSON. Stored rather than
  -- recomputed: they are what the model actually cited at the time.
  refs        TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_assistant_msgs ON assistant_messages(user_id, id);


-- Логин уникален без учёта регистра: в SQLite это делал COLLATE NOCASE
-- на колонке, здесь — индекс. Без него «Rais» и «rais» стали бы двумя людьми.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_ci ON users (lower(login));

-- То же для названия компании: в SQLite это делал COLLATE NOCASE на колонке.
-- Без индекса «Uzum» и «UZUM» становятся двумя компаниями — тем более что
-- lib/agents/partners.ts ищет по lower(name) и вставляет, если не нашёл,
-- а с несколькими писателями это уже гонка.
CREATE UNIQUE INDEX IF NOT EXISTS idx_partners_name_ci ON partners (lower(name));

-- Колонки, добавленные миграциями поверх исходной схемы.
-- Собраны сравнением с рабочей базой, а не по истории правок:
-- база — источник истины о том, что в ней на самом деле есть.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS site_no INTEGER;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS owner_user_id INTEGER;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS source_kind TEXT;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS source_ref TEXT;
ALTER TABLE agent_proposals ADD COLUMN IF NOT EXISTS owner_user_id INTEGER;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS company_id INTEGER;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS held_at TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS place TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS participants TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS responsible_id INTEGER;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS next_steps TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS updated_at TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS industry TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS direction TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS services TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS website TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS head_name TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS head_position TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'POTENTIAL';
ALTER TABLE partners ADD COLUMN IF NOT EXISTS started_at TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS last_contact_at TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS next_contact_at TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS owner_user_id INTEGER;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS created_at TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS updated_at TEXT;

-- =====================================================================
-- Ko'p bosqichli topshiriq — цепочка этапов.
--
-- Одна работа, которую по очереди держат несколько человек. Строка tasks
-- ВСЕГДА отражает ТЕКУЩИЙ этап, поэтому ни один существующий запрос по
-- tasks не меняет смысла: кто держит поручение сейчас — тот и лежит в
-- tasks.to_user_id, как лежал вчера.
--
-- Цена этого решения названа прямо: to_user_id/status/времена живут
-- одновременно в двух таблицах, и БД инвариант проверить не может. Он
-- держится тем, что пишет в них одна транзакция (pg.ts::tx).
-- =====================================================================
CREATE TABLE IF NOT EXISTS task_stages (
  id               INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id          INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,                 -- 1..N, порядок в очереди
  to_user_id       INTEGER NOT NULL REFERENCES users(id),
  -- Кто утверждает ИМЕННО этот этап. NULL = автор поручения (сегодняшнее
  -- поведение). Заполнено = исполнитель следующего этапа проверяет за
  -- предыдущим, и тогда approve не требует захода автора, а return
  -- возвращает работу назад её исполнителю.
  reviewer_user_id INTEGER REFERENCES users(id),
  instruction      TEXT,                             -- что делает этот человек; NULL = общее описание
  -- 'KUTMOQDA' (очередь не дошла) либо любое значение TaskStatus.
  -- KUTMOQDA живёт только здесь и никогда не попадает в tasks.status,
  -- поэтому TASK_STATUSES, statusTone, фильтры и словари не трогаются.
  status           TEXT NOT NULL DEFAULT 'KUTMOQDA',
  result_comment   TEXT,                             -- что сдал ЭТОТ исполнитель
  accepted_at      TEXT,
  submitted_at     TEXT,
  closed_at        TEXT,
  created_at       TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE (task_id, position)
);

CREATE INDEX IF NOT EXISTS idx_stages_user ON task_stages(to_user_id, status);
CREATE INDEX IF NOT EXISTS idx_stages_task ON task_stages(task_id, position);

-- Зеркало текущего этапа на самой задаче. DEFAULT 1 — обычное поручение
-- это цепочка длиной один, а не «цепочки нет».
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS current_stage    INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS stage_count      INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reviewer_user_id INTEGER REFERENCES users(id);

-- Weekly work and long work are different things to look at, and the platform
-- had one list for both: a project running to December sat among errands due
-- on Friday, and neither could be read without the other in the way.
-- 'HAFTALIK' is the default because most assignments are the short kind, and
-- because every row that already exists is one of those.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'HAFTALIK';

-- The result a person hands in can now carry a file. The key is the same
-- storage key an attachment uses; the name is kept so a download has one.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result_file_key  TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result_file_name TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result_file_size INTEGER;
ALTER TABLE task_stages ADD COLUMN IF NOT EXISTS result_file_key  TEXT;
ALTER TABLE task_stages ADD COLUMN IF NOT EXISTS result_file_name TEXT;
ALTER TABLE task_stages ADD COLUMN IF NOT EXISTS result_file_size INTEGER;

-- К какому этапу относится запись журнала. NULL у всех старых строк —
-- отчёты обязаны читать её через COALESCE, см. reports.ts.
ALTER TABLE task_events ADD COLUMN IF NOT EXISTS stage_position INTEGER;

-- Бэкфилл: каждое существующее поручение становится цепочкой длиной 1,
-- копируя собственное состояние. UPDATE по tasks не выполняется вообще —
-- DEFAULT 1 у новых колонок уже даёт current_stage = stage_count = 1.
-- ON CONFLICT, а не WHERE NOT EXISTS: файл выполняется при старте каждого
-- процесса (веб и бот стартуют независимо), и проверка-перед-вставкой на
-- двух одновременных стартах дала бы дубли.
INSERT INTO task_stages (task_id, position, to_user_id, reviewer_user_id, status,
                         result_comment, accepted_at, submitted_at, closed_at, created_at)
SELECT id, 1, to_user_id, NULL, status,
       result_comment, accepted_at, submitted_at, closed_at, created_at
  FROM tasks
ON CONFLICT (task_id, position) DO NOTHING;

-- =====================================================================
-- Projects as workspaces, and the threads that carry their history.
--
-- `loyihalar` was a register: a code, a budget, a percentage, a row on the
-- public site. What it could never answer is the question people walk up to
-- a colleague to ask — "what is happening with Smart City?" — because the
-- answer lived in four heads, a chat, and somebody's notebook.
--
-- A project is now a workspace holding one thread per counterpart: UNIDO, LG,
-- Huawei, the ministry, the internal team. A thread is a work journal, not a
-- conversation: entries are dated records of what happened, appended in the
-- order it happened, and read months later to rebuild the whole relationship.
--
-- The distinction from `messages` is deliberate and load-bearing. Chat is
-- people talking; a thread entry is the record that survives them. Chat is
-- read once and scrolled past, so it stores a sent time and nothing else.
-- An entry stores the day the thing HAPPENED, which is often not the day
-- somebody got round to writing it down, and that is the whole difference
-- between a log and a memory.
--
-- Nothing here replaces meetings, agreements or tasks. Those tables keep
-- their meaning and their queries; an entry points at the one it produced,
-- so "we agreed X" is both a line in the story and a row with a deadline.
-- =====================================================================

-- ORTA matches the task default: one priority vocabulary in the platform,
-- not two that need translating at every boundary.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'ORTA';
-- When work actually began, as opposed to when somebody created the row.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS started_at TEXT;
-- Free text on purpose. "Waiting on their legal review" is a real stage and
-- no enum written in advance will contain it.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS stage TEXT;

-- One counterpart inside a project: an organisation, a workstream, or the
-- team itself. Unlimited per project, by design — a programme that touches
-- eleven ministries needs eleven threads and no ceremony to open the twelfth.
CREATE TABLE IF NOT EXISTS project_threads (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  -- The CRM company this thread is about, where it is one. Kept nullable and
  -- ON DELETE SET NULL: "Internal team" and "Tender preparation" are threads
  -- with no company, and losing a company must not take its history with it.
  company_id  INTEGER REFERENCES partners(id) ON DELETE SET NULL,
  -- ORG | DIRECTION | INTERNAL. Decides the icon and nothing else; a thread
  -- is a thread.
  kind        TEXT NOT NULL DEFAULT 'ORG',
  -- One line answering "where does this stand right now", written by a person
  -- and shown in the sidebar. Not generated, not derived: the last entry is
  -- frequently a document upload and says nothing about the state of play.
  summary     TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- Denormalised so the project page can order and date a sidebar of forty
  -- threads without forty subqueries. Written in the same transaction as the
  -- entry that moves it.
  last_entry_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_threads_project
  ON project_threads(project_id, is_archived, last_entry_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_company ON project_threads(company_id);

-- One dated record in a thread's history.
CREATE TABLE IF NOT EXISTS thread_entries (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_id  INTEGER NOT NULL REFERENCES project_threads(id) ON DELETE CASCADE,
  author_id  INTEGER NOT NULL REFERENCES users(id),
  -- NOTE | MEETING | AGREEMENT | FILE | LINK. What kind of record this is,
  -- which is what lets the journal be read as a history rather than a wall.
  kind       TEXT NOT NULL DEFAULT 'NOTE',
  body       TEXT NOT NULL DEFAULT '',
  -- The calendar day the thing happened, in Assembly time. NULL means "the
  -- day it was written", which is the common case; a filled value is somebody
  -- recording Tuesday's meeting on Thursday, and the journal must show
  -- Tuesday or it is not a history.
  occurred_on TEXT,
  -- Marked as worth finding again.
  is_pinned  INTEGER NOT NULL DEFAULT 0,
  -- An attachment, using the same storage key an ordinary attachment uses.
  file_key   TEXT,
  file_name  TEXT,
  file_size  INTEGER,
  link_url   TEXT,
  -- What this entry produced, where it produced something. The entry is the
  -- story; these are the rows that carry a deadline and chase themselves.
  meeting_id   INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  agreement_id INTEGER REFERENCES agreements(id) ON DELETE SET NULL,
  task_id      INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  edited_at  TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_entries_thread ON thread_entries(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_entries_pinned
  ON thread_entries(thread_id, id DESC) WHERE is_pinned = 1;

-- Who is working this thread. The project's owner answers for the whole of
-- it; these are the people to notify about this counterpart in particular.
CREATE TABLE IF NOT EXISTS thread_members (
  thread_id  INTEGER NOT NULL REFERENCES project_threads(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  PRIMARY KEY (thread_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_thread_members_user ON thread_members(user_id);

-- The project a meeting, an agreement or a task belongs to. All nullable and
-- staying nullable: plenty of each is a one-off that belongs to a company and
-- to no project, and forcing them into one would be a lie. `tasks.loyiha_id`
-- has existed since the first release.
ALTER TABLE meetings   ADD COLUMN IF NOT EXISTS loyiha_id INTEGER;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS loyiha_id INTEGER;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS thread_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_meetings_project ON meetings(loyiha_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_agree_project    ON agreements(loyiha_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project    ON tasks(loyiha_id, id DESC);

-- When the assignee first opened the assignment.
--
-- The one genuinely new state in the task lifecycle: accepted and refused
-- were always recorded, but "he has not even looked at it yet" was not — and
-- that is what a manager most needs when nothing has happened, because it
-- separates somebody ignoring the work from somebody who never saw it.
-- NULL on every existing row, and NULL is meaningful: not seen.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS seen_at TEXT;

-- The words inside an attached document.
--
-- Without this a file was a dead end in the memory: the journal showed
-- "ifc-meeting-transcript.pdf, 74 KB" and the assistant, asked what the
-- transcript said, correctly answered that the records contained no such
-- thing. The file was in the archive; its contents were nowhere.
--
-- Filled once, when the file is uploaded, and read by both the search and the
-- assistant from then on. NULL means it has not been read — an old row, an
-- unreadable format, or an extraction that failed — and the assistant is told
-- that rather than being left to assume the document was empty.
ALTER TABLE thread_entries ADD COLUMN IF NOT EXISTS file_text TEXT;

-- The meeting record, as block 1.1 of the rebuild TZ defines it.
--
-- A meeting used to be a transcript with a company attached, and the question
-- the TZ is built around — "when did we meet Parsons, and what did we agree"
-- — had no field to be answered from. `agreed` is that field: the TZ calls it
-- the most important one, because it is what gets asked years later.
-- `legal_status` is how far the talks have come — NEGOTIATION, MOU, LOI,
-- TERM_SHEET, CONTRACT or STOPPED — and it exists so that a memorandum is
-- never reported as a signed contract. `next_task_id` is the assignment the
-- meeting's next step became, so an edit does not raise it a second time.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS agreed       TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS open_issues  TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS legal_status TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS uyushma_id   INTEGER;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS next_task_id INTEGER;
-- What the AI proposed for the fields left empty, as JSON, until a person
-- reviews it. Never applied by itself; saving the meeting clears it.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS ai_fields    TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS ai_fields_at TEXT;

-- A meeting can concern several projects, so the link is a table.
-- `meetings.loyiha_id` held one project and was never written or read by any
-- code; its rows, if any, are carried over here and it is left in place only
-- because dropping a column is not something a startup migration should do.
CREATE TABLE IF NOT EXISTS meeting_projects (
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  PRIMARY KEY (meeting_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_meeting_projects_project
  ON meeting_projects(project_id, meeting_id);
INSERT INTO meeting_projects (meeting_id, project_id)
  SELECT id, loyiha_id FROM meetings WHERE loyiha_id IS NOT NULL
  ON CONFLICT DO NOTHING;

-- Who from the Assembly was in the room, picked from the staff list rather
-- than typed: a typed name cannot be searched, counted or notified, and the
-- people outside the Assembly stay in `meetings.participants` as free text.
CREATE TABLE IF NOT EXISTS meeting_staff (
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (meeting_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_meeting_staff_user ON meeting_staff(user_id);

-- The agreement as a document, block 1.2 of the rebuild TZ.
--
-- `agreements` above is one commitment — somebody owes something by a date,
-- with a reminder and often a task behind it. The TZ's agreement is the thing
-- those commitments come from: a memorandum, a letter of intent, a contract,
-- or a word given across a table, between named parties, with a sum, a
-- signing date and a term. Nothing in the schema could hold that, so the
-- question "what have we signed with Parsons, and what does it bind each side
-- to" had no answer.
--
-- The two are linked, not merged. A commitment keeps working exactly as it
-- did — its deadline board, its reminders, its task — and gains
-- `kelishuv_id`, the agreement it is an obligation under; the TZ's "each
-- side's obligations as separate items" are those rows. The table takes an
-- Uzbek name, like `loyihalar` and `uyushmalar`, because it is one of the
-- Assembly's own records and because `agreements` was already taken by the
-- commitments.
--
-- `status` is DRAFT, OPEN, DONE or CANCELLED. "Expired" is never stored: it
-- is an open agreement past `valid_until`, derived at read time the way an
-- overdue commitment is, so it cannot go stale.
CREATE TABLE IF NOT EXISTS kelishuvlar (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title          TEXT NOT NULL,
  -- MOU | LOI | TERM_SHEET | CONTRACT | ORAL
  kind           TEXT,
  content        TEXT,
  loyiha_id      INTEGER REFERENCES loyihalar(id) ON DELETE SET NULL,
  meeting_id     INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  amount         DOUBLE PRECISION,
  -- UZS | USD | EUR. A sum without its currency is not a sum.
  currency       TEXT,
  -- Calendar dates, 'YYYY-MM-DD', never shifted by time zone.
  signed_on      TEXT,
  valid_until    TEXT,
  responsible_id INTEGER REFERENCES users(id),
  status         TEXT NOT NULL DEFAULT 'DRAFT',
  -- The signed copy, under the same storage key scheme as any attachment.
  file_key       TEXT,
  file_name      TEXT,
  file_size      INTEGER,
  created_by     INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_kelishuv_status  ON kelishuvlar(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_kelishuv_project ON kelishuvlar(loyiha_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_kelishuv_meeting ON kelishuvlar(meeting_id);

-- The parties, from the company directory: an agreement can bind several.
CREATE TABLE IF NOT EXISTS kelishuv_parties (
  kelishuv_id INTEGER NOT NULL REFERENCES kelishuvlar(id) ON DELETE CASCADE,
  company_id  INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  PRIMARY KEY (kelishuv_id, company_id)
);
CREATE INDEX IF NOT EXISTS idx_kelishuv_parties_company ON kelishuv_parties(company_id);

-- The commitment's agreement, when it is an obligation under one.
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS kelishuv_id INTEGER
  REFERENCES kelishuvlar(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_agree_kelishuv ON agreements(kelishuv_id);

-- The project passport, block 1.3 of the rebuild TZ.
--
-- The TZ's finding: all twenty projects read "Active", none had a leader, a
-- deputy, a budget or a term filled in, and the card had nowhere to fill them.
-- A project is the Assembly's largest unit of work and it had the thinnest
-- record.
--
-- Clusters are data, not code: the TZ proposes nine and says in so many words
-- that the customer approves the final list, so the list has to change without
-- a release. The nine are seeded once, by code, and left alone afterwards —
-- ON CONFLICT DO NOTHING, so a renamed cluster is not renamed back on the next
-- boot. No project is put into one automatically; which project belongs where
-- is a decision for people, and the passport shows the gap until it is made.
CREATE TABLE IF NOT EXISTS klasterlar (
  id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code     TEXT NOT NULL UNIQUE,
  name_uz  TEXT NOT NULL,
  name_uzc TEXT NOT NULL,
  name_ru  TEXT NOT NULL,
  name_en  TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
INSERT INTO klasterlar (code, name_uz, name_uzc, name_ru, name_en, position) VALUES
  ('INFRA', 'Infratuzilma va shaharsozlik', 'Инфратузилма ва шаҳарсозлик', 'Инфраструктура и градостроительство', 'Infrastructure and urban development', 1),
  ('LOGISTICS', 'Logistika', 'Логистика', 'Логистика', 'Logistics', 2),
  ('TRADE', 'Savdo va eksport', 'Савдо ва экспорт', 'Торговля и экспорт', 'Trade and export', 3),
  ('FINANCE', 'Moliya va investitsiya', 'Молия ва инвестиция', 'Финансы и инвестиции', 'Finance and investment', 4),
  ('INDUSTRY', 'Sanoat va konglomerat', 'Саноат ва конгломерат', 'Промышленность и конгломераты', 'Industry and conglomerates', 5),
  ('HUMAN', 'Inson kapitali', 'Инсон капитали', 'Человеческий капитал', 'Human capital', 6),
  ('SCIENCE', 'Ilm-fan va innovatsiya', 'Илм-фан ва инновация', 'Наука и инновации', 'Science and innovation', 7),
  ('MEDIA', 'Media va kommunikatsiya', 'Медиа ва коммуникация', 'Медиа и коммуникации', 'Media and communications', 8),
  ('INSTITUTIONAL', 'Institutsional va diplomatiya', 'Институционал ва дипломатия', 'Институты и дипломатия', 'Institutions and diplomacy', 9)
ON CONFLICT (code) DO NOTHING;

-- `phase` is the TZ's life cycle — CONCEPT, FEASIBILITY (TIA), PREPARATION,
-- EXECUTION, MONITORING, CLOSED, FROZEN — and the one source of it. The older
-- `status` (REJA, FAOL, …) is kept and written from the phase on every save,
-- so whatever still reads it keeps meaning the same thing; nothing reads it
-- for the passport. `stage` stays what it was, a free-text line saying where
-- the project stands right now, which no list of phases can hold.
--
-- The leader and the deputy may be outside the Assembly (the TZ says so of the
-- leader), so each is a staff member or, failing that, a name.
--
-- The public-private partnership shares are three whole percentages that must
-- total a hundred, each with the party answerable for that side.
--
-- `first_result` is the TZ's entry condition: a project is admitted with its
-- first concrete, checkable result named, or it stays a draft.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS klaster_id INTEGER REFERENCES klasterlar(id) ON DELETE SET NULL;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS tier TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS phase TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS leader_name TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS deputy_id INTEGER REFERENCES users(id);
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS deputy_name TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_state INTEGER;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_public INTEGER;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_private INTEGER;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_state_party TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_public_party TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS ppp_private_party TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS next_decision_on TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS first_result TEXT;
-- `name` and `description` are the Uzbek text; the TZ asks for all three.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS name_ru TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS name_en TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS description_ru TEXT;
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS description_en TEXT;
CREATE INDEX IF NOT EXISTS idx_loyihalar_klaster ON loyihalar(klaster_id);

-- A project's work schedule, block 1.4 of the rebuild TZ: "finding the
-- building, a week; the technical works, twenty days" — each item with its
-- planned dates, its actual dates beside them, how far along it is, and, when
-- it has fallen behind, why and what help it needs from the Assembly.
--
-- The TZ's reason is succession: when a project's leader changes, the new one
-- opens this and sees where the work stopped. So the table records the plan
-- as it was set and the facts as they happened, never one overwritten by the
-- other.
--
-- Not `task_stages`, which is the chain of people one assignment passes
-- through. Different things; the names are kept apart on purpose.
--
-- `help_round` counts the times help has been asked for on one item.
-- Notifications are unique per person, kind and entity, so each round is its
-- own entity — otherwise a second request on the same item would never reach
-- anyone.
CREATE TABLE IF NOT EXISTS project_stages (
  id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  position          INTEGER NOT NULL,
  name              TEXT NOT NULL,
  -- Calendar dates, 'YYYY-MM-DD'.
  plan_start        TEXT NOT NULL,
  plan_end          TEXT NOT NULL,
  fact_start        TEXT,
  fact_end          TEXT,
  progress          INTEGER NOT NULL DEFAULT 0,
  delay_reason      TEXT,
  help_needed       TEXT,
  -- REQUESTED | IN_REVIEW | GIVEN | REFUSED
  help_status       TEXT,
  help_round        INTEGER NOT NULL DEFAULT 0,
  help_requested_by INTEGER REFERENCES users(id),
  help_requested_at TEXT,
  created_by        INTEGER REFERENCES users(id),
  created_at        TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_by        INTEGER REFERENCES users(id),
  updated_at        TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_stages ON project_stages(project_id, position);

-- Nothing in the memory is ever lost to a delete.
--
-- The rebuild TZ, section 3: deletion is archival, never physical — "xotira
-- qismida ma'lumot yo'qolmasligi kerak". The schema said otherwise. Deleting a
-- company cascaded to its contacts and every agreement made with it; deleting
-- a project thread cascaded to its whole journal; a project, were one ever
-- deleted, would take every thread with it. The memory the TZ is built around
-- could be erased by one click on a confirm dialog.
--
-- A trigger rather than an `archived_at` column. The column needs a filter in
-- every read query across two repositories, and the first one missed puts
-- "deleted" rows back on screen without anybody noticing. The trigger needs
-- no read query to change: the row leaves the live table exactly as before and
-- lands here whole. And it cannot be bypassed — it fires for rows removed by a
-- cascade, by the admin panel, by the dev panel, by psql at 2 a.m. — which a
-- rule kept in application code cannot promise.
--
-- `archived_by` is who asked, when the application said so: a delete that
-- runs `SELECT set_config('app.user_id', …, true)` in its transaction is
-- attributed, anything else is recorded with NULL rather than guessed.
-- Reading this table is for the chairman and the AI Lab head, like the audit
-- log it will sit beside.
CREATE TABLE IF NOT EXISTS archive (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name  TEXT NOT NULL,
  -- NULL for tables keyed by more than one column; the key is in row_data.
  row_id      BIGINT,
  row_data    JSONB NOT NULL,
  archived_by INTEGER,
  archived_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_archive_row ON archive(table_name, row_id);

CREATE OR REPLACE FUNCTION archive_deleted_row() RETURNS trigger AS $$
BEGIN
  INSERT INTO archive (table_name, row_id, row_data, archived_by)
  VALUES (
    TG_TABLE_NAME,
    (to_jsonb(OLD) ->> 'id')::bigint,
    to_jsonb(OLD),
    NULLIF(current_setting('app.user_id', true), '')::integer
  );
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

-- A project's documents, the last field of the passport in block 1.3: the
-- master plan, the feasibility study (TIA), the ESG assessment, the legal
-- papers. Optional in the TZ, and kept as their own rows because a project
-- has several of each kind over its life. Removing one is a DELETE, which the
-- archive trigger below copies whole, and the file itself stays on disk.
CREATE TABLE IF NOT EXISTS project_documents (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  loyiha_id   INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  -- MASTER_PLAN | TIA | ESG | LEGAL | OTHER
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  file_key    TEXT NOT NULL,
  file_name   TEXT NOT NULL,
  file_size   INTEGER NOT NULL,
  uploaded_by INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_project_documents ON project_documents(loyiha_id, id DESC);

-- Two kinds of assignment, block 3.1 of the rebuild TZ.
--
-- MUDDATLI: the work is the person's own to do, so it carries a deadline and
-- is judged against it. MUDDATSIZ: it waits on somebody outside the Assembly,
-- so an invented deadline would only produce a false "overdue"; instead the
-- person reports at a set rhythm, weekly or monthly, and silence past that
-- rhythm is what gets flagged ("Jim", 3.2). Kept beside `scope`, which says
-- how long the work is, not who it depends on.
--
-- `silence_from` is where the rhythm starts counting for rows that existed
-- before it did: the day this ran, so nothing already open is declared silent
-- on its first morning. The backfill touches only rows without a kind, so it
-- does its work once and is a no-op on every later start.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS kind          TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS report_rhythm TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS target_value  DOUBLE PRECISION;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS target_unit   TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS silence_from  TEXT;

UPDATE tasks
   SET kind = CASE WHEN deadline IS NULL THEN 'MUDDATSIZ' ELSE 'MUDDATLI' END,
       report_rhythm = CASE WHEN deadline IS NULL THEN 'WEEKLY' END,
       silence_from = CASE WHEN deadline IS NULL
                           THEN to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') END
 WHERE kind IS NULL;

-- The progress journal of an open-ended assignment, 3.2: what was done and
-- what it produced are required, the rest when there is something to say.
CREATE TABLE IF NOT EXISTS task_progress (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_id   INTEGER NOT NULL REFERENCES users(id),
  did         TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  metric      DOUBLE PRECISION,
  blocker     TEXT,
  help_needed TEXT,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_task_progress ON task_progress(task_id, id DESC);

-- Block 4.1: roles. A cluster head is scoped by the cluster they head, the
-- two association roles by `uyushma_id` (which was already there), and the
-- global AI view is a grant the chairman switches on per person rather than a
-- property of a role (4.2: "not by role, by a separate permission").
ALTER TABLE users ADD COLUMN IF NOT EXISTS klaster_id INTEGER
  REFERENCES klasterlar(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS global_ai INTEGER NOT NULL DEFAULT 0;

-- Who is attached to a project (4.2: staff see "attached" projects). The
-- project's owner and deputy are attached by those columns and need no row
-- here; everyone else — a colleague on the work, an outside project lead —
-- has one. Assigning work on a project attaches its assignee.
CREATE TABLE IF NOT EXISTS project_members (
  project_id INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id);

-- Data changes that must run exactly once, recorded by name. A backfill that
-- re-ran on every start would quietly re-attach whoever was detached since.
CREATE TABLE IF NOT EXISTS schema_once (
  key    TEXT PRIMARY KEY,
  ran_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Closing project visibility (4.2, the owner's call: strictly as the TZ says)
-- must not hide a project from the people already working on it. So everyone
-- the record shows at work on a project is attached to it first: whoever gave,
-- took or reviewed an assignment on it, wrote in its journal or follows a
-- thread, sat in one of its meetings, answers for one of its agreements.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_once WHERE key = 'project_members_backfill') THEN
    INSERT INTO project_members (project_id, user_id)
    SELECT DISTINCT links.project_id, links.user_id
      FROM (
        SELECT loyiha_id AS project_id, to_user_id AS user_id FROM tasks
        UNION SELECT loyiha_id, from_user_id FROM tasks
        UNION SELECT loyiha_id, reviewer_user_id FROM tasks
        UNION SELECT t.loyiha_id, s.to_user_id
                FROM task_stages s JOIN tasks t ON t.id = s.task_id
        UNION SELECT th.project_id, e.author_id
                FROM thread_entries e JOIN project_threads th ON th.id = e.thread_id
        UNION SELECT th.project_id, m.user_id
                FROM thread_members m JOIN project_threads th ON th.id = m.thread_id
        UNION SELECT mp.project_id, ms.user_id
                FROM meeting_projects mp JOIN meeting_staff ms ON ms.meeting_id = mp.meeting_id
        UNION SELECT loyiha_id, responsible_id FROM kelishuvlar
        UNION SELECT loyiha_id, id FROM users
      ) links
     WHERE links.project_id IS NOT NULL AND links.user_id IS NOT NULL
       -- tasks.loyiha_id and users.loyiha_id carry no foreign key.
       AND EXISTS (SELECT 1 FROM loyihalar l WHERE l.id = links.project_id)
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = links.user_id)
    ON CONFLICT DO NOTHING;
    INSERT INTO schema_once (key) VALUES ('project_members_backfill');
  END IF;
END;
$$;

-- TZ 4.4: the audit trail. Who did what, when: every create, change and
-- delete (written by the trigger below), and every question put to the
-- global AI view (written by the assistant). Read by the chairman and AI Lab
-- only; never changed and never deleted — the trigger refuses both, whoever
-- asks, so "the journal is not deleted" does not rest on the code being kind.
-- `actor_id` has no foreign key on purpose: a removed account's history is
-- exactly what the journal is for.
CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at        TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  actor_id  INTEGER,
  -- INSERT | UPDATE | DELETE | AI_GLOBAL
  action    TEXT NOT NULL,
  -- The table written, or 'assistant' for an AI question.
  entity    TEXT NOT NULL,
  entity_id TEXT,
  detail    JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_at     ON audit_log(id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_actor  ON audit_log(actor_id, id DESC);

CREATE OR REPLACE FUNCTION audit_log_is_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();

-- The memory contour, and the history of the work done against it. Chat,
-- notifications, live-recording scratch rows and personal assistant history
-- are left out on purpose: they are not the Assembly's record of anything.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'loyihalar', 'project_threads', 'thread_entries',
    'meetings', 'meeting_conclusions', 'meeting_memory',
    'meeting_projects', 'meeting_staff', 'kelishuvlar', 'kelishuv_parties',
    'klasterlar', 'project_stages', 'project_documents',
    'agreements', 'partners', 'contacts', 'partner_notes', 'partner_ideas',
    'tasks', 'task_events', 'task_stages', 'task_progress',
    'project_members'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS archive_on_delete ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER archive_on_delete BEFORE DELETE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION archive_deleted_row()', t);
  END LOOP;
END;
$$;

-- TZ 4.4: every create, change and delete, written by the database so no
-- route can forget one. The author is `app.user_id`, which the write path
-- sets from the session (lib/pg.ts, `sessionActor`); a write outside any
-- request — the bot, a migration — is recorded with no author, which is true.
--
-- What is kept is what changed, and never a secret: a password shows only as
-- changed, and text longer than 2000 characters (a transcript, a file's
-- extracted text) is cut to its opening, with its length — the row itself
-- still holds it. A touch of `last_seen` alone is not a change anybody made.
CREATE OR REPLACE FUNCTION audit_value(key TEXT, value JSONB) RETURNS JSONB AS $$
  SELECT CASE
    WHEN key = 'password_hash' THEN to_jsonb('***'::text)
    WHEN jsonb_typeof(value) = 'string' AND length(value #>> '{}') > 2000
      THEN to_jsonb(left(value #>> '{}', 200) || '… (' || length(value #>> '{}') || ')')
    ELSE value
  END;
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  actor   INTEGER := NULLIF(current_setting('app.user_id', true), '')::INTEGER;
  payload JSONB;
  row_id  TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT jsonb_object_agg(n.key, jsonb_build_object(
             'from', audit_value(n.key, o.value), 'to', audit_value(n.key, n.value)))
      INTO payload
      FROM jsonb_each(to_jsonb(NEW)) n
      JOIN jsonb_each(to_jsonb(OLD)) o ON o.key = n.key
     WHERE n.value IS DISTINCT FROM o.value AND n.key NOT IN ('last_seen');
    IF payload IS NULL THEN RETURN NULL; END IF;
    row_id := to_jsonb(NEW) ->> 'id';
  ELSIF TG_OP = 'INSERT' THEN
    SELECT jsonb_object_agg(key, audit_value(key, value)) INTO payload
      FROM jsonb_each(to_jsonb(NEW)) WHERE key NOT IN ('last_seen');
    row_id := to_jsonb(NEW) ->> 'id';
  ELSE
    SELECT jsonb_object_agg(key, audit_value(key, value)) INTO payload
      FROM jsonb_each(to_jsonb(OLD)) WHERE key NOT IN ('last_seen');
    row_id := to_jsonb(OLD) ->> 'id';
  END IF;
  INSERT INTO audit_log (actor_id, action, entity, entity_id, detail)
  VALUES (actor, TG_OP, TG_TABLE_NAME, row_id, payload);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- The Assembly's records and who may use them. Chat, notifications, the
-- assistant's history and the agents' run logs are left out on purpose: they
-- are either private conversation or a log of their own.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'uyushmalar', 'klasterlar',
    'loyihalar', 'project_members', 'project_threads', 'thread_entries',
    'thread_members', 'project_stages', 'project_documents',
    'meetings', 'meeting_projects', 'meeting_staff',
    'kelishuvlar', 'kelishuv_parties', 'agreements',
    'partners', 'contacts', 'partner_notes',
    'tasks', 'task_stages', 'task_progress'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS audit_on_write ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- The organisational memory: what the AI assistant answers from.
--
-- Every record the platform already keeps — a task, a meeting, a journal
-- entry, a chat attachment, a voice note, a project document, a library file
-- — is read once into this contour and kept searchable here. The original
-- rows stay where they are and remain the truth; what lives here is derived:
-- the extracted text, cut into passages, with an optional embedding, and the
-- facts the model read out of it, each pointing back at the row it came from.
--
-- Nothing here grants access. Who may read a passage is decided at retrieval
-- time against the live tables (lib/knowledge/access.ts), so a change of
-- project membership or a deleted message takes effect on the next question.
-- ---------------------------------------------------------------------------

-- The document library: files staff upload for the assistant to answer from,
-- outside any project. `visibility` says who may read one: every member of
-- staff (ALL), the members of one project (PROJECT), one department
-- (DEPARTMENT), or the uploader alone (PRIVATE).
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title       TEXT NOT NULL,
  file_key    TEXT NOT NULL,
  file_name   TEXT NOT NULL,
  file_size   INTEGER NOT NULL,
  file_mime   TEXT NOT NULL,
  -- What the file was: Word, Excel, PowerPoint, PDF, Rasm, Matn.
  format      TEXT NOT NULL,
  visibility  TEXT NOT NULL DEFAULT 'ALL',
  project_id  INTEGER REFERENCES loyihalar(id) ON DELETE SET NULL,
  department  TEXT,
  -- Goes up every time the file is replaced; the source row follows it.
  version     INTEGER NOT NULL DEFAULT 1,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_project ON knowledge_documents(project_id);

-- One row per original record read into the memory. (kind, ref_id) is the
-- identity: ingesting the same record twice updates this row rather than
-- adding a second one, and `fingerprint` — a hash of the content as read —
-- is what tells an unchanged record from a changed one, so a re-run costs
-- nothing when nothing moved.
--
-- `occurred_at` is when the thing happened (valid time); `created_at` and
-- `indexed_at` are when the platform learned of it and when it was last read
-- (ingestion time). The assistant is handed both.
CREATE TABLE IF NOT EXISTS knowledge_sources (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- task | meeting | thread_entry | message | project_document | library
  -- | kelishuv | agreement | project
  kind          TEXT NOT NULL,
  ref_id        INTEGER NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  fingerprint   TEXT,
  title         TEXT NOT NULL DEFAULT '',
  author_id     INTEGER,
  occurred_at   TEXT,
  lang          TEXT,
  -- Where the record sits, copied for filtering; access itself is re-checked
  -- against the live tables on every retrieval.
  project_id    INTEGER,
  company_id    INTEGER,
  meeting_id    INTEGER,
  task_id       INTEGER,
  thread_id     INTEGER,
  group_id      INTEGER,
  from_user_id  INTEGER,
  to_user_id    INTEGER,
  uyushma_id    INTEGER,
  -- How much to trust it when sources disagree: a confirmed task record
  -- outranks a transcript, which outranks a chat line. 0..1.
  reliability   REAL NOT NULL DEFAULT 0.7,
  -- PENDING | PROCESSING | READY | PARTIAL | FAILED | DELETED | SKIPPED
  status        TEXT NOT NULL DEFAULT 'PENDING',
  -- Why a read failed or was partial, in a code the UI translates.
  reason        TEXT,
  text_chars    INTEGER NOT NULL DEFAULT 0,
  chunk_count   INTEGER NOT NULL DEFAULT 0,
  -- Whether the facts pass has run for this version.
  facts_at      TEXT,
  embedded_at   TEXT,
  indexed_at    TEXT,
  created_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE (kind, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_status  ON knowledge_sources(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_project ON knowledge_sources(project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_when    ON knowledge_sources(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_task    ON knowledge_sources(task_id);

-- A source cut into passages of about a page, in reading order. The search
-- column is kept by Postgres itself, with the `simple` configuration: the
-- corpus is Uzbek, Russian and English at once and no one stemmer fits all
-- three, so matching is by prefix (lib/knowledge/text.ts, `searchTerms`).
--
-- `embedding` is a plain float array rather than a pgvector column so the
-- schema needs no extension the production image does not ship; similarity
-- is `knowledge_cosine` below. Fine at the Assembly's scale (thousands of
-- passages); a vector index is the upgrade path past that.
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id   INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  position    INTEGER NOT NULL,
  -- A heading or section label the passage sits under, when the text had one.
  section     TEXT,
  body        TEXT NOT NULL,
  search      tsvector GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED,
  embedding   REAL[],
  embedding_model TEXT,
  UNIQUE (source_id, version, position)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_search ON knowledge_chunks USING GIN (search);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source ON knowledge_chunks(source_id, position);

-- What the model read out of a source: a decision, a commitment, an action
-- item, a deadline, a plain fact. Each carries its provenance — the source
-- and the passage it was read from, whether it was stated outright or
-- inferred, and the model's confidence — so an answer can say which.
-- A fact that names work already on the task list is linked to that task
-- rather than raised again (`task_id`).
CREATE TABLE IF NOT EXISTS knowledge_facts (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id   INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  chunk_id    INTEGER REFERENCES knowledge_chunks(id) ON DELETE SET NULL,
  -- decision | commitment | action_item | deadline | fact | risk
  kind        TEXT NOT NULL,
  subject     TEXT,
  statement   TEXT NOT NULL,
  -- Who is responsible, as written; resolved to a user when the name matched.
  who         TEXT,
  who_user_id INTEGER,
  due_on      TEXT,
  -- direct: written in the source. inferred: the model's reading of it.
  stated      TEXT NOT NULL DEFAULT 'direct',
  confidence  REAL NOT NULL DEFAULT 0.5,
  -- The exact words the fact rests on, for the reader to check.
  quote       TEXT,
  task_id     INTEGER,
  -- proposed | confirmed | rejected — a person's verdict, when given.
  status      TEXT NOT NULL DEFAULT 'proposed',
  search      tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(subject, '') || ' ' || statement || ' ' || coalesce(who, ''))) STORED,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_knowledge_facts_source ON knowledge_facts(source_id, version);
CREATE INDEX IF NOT EXISTS idx_knowledge_facts_search ON knowledge_facts USING GIN (search);
CREATE INDEX IF NOT EXISTS idx_knowledge_facts_task   ON knowledge_facts(task_id);

-- Connections the reading found between records: a meeting that mentions a
-- project, a message about a task, a document attached to a company. Each is
-- evidence-backed (`source_id`) and never the only copy of anything.
CREATE TABLE IF NOT EXISTS knowledge_links (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id   INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  -- project | person | task | company | meeting
  to_kind     TEXT NOT NULL,
  to_id       INTEGER NOT NULL,
  -- mentions | about | assigned | produced | attached
  relation    TEXT NOT NULL DEFAULT 'mentions',
  confidence  REAL NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE (source_id, to_kind, to_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_links_to ON knowledge_links(to_kind, to_id);

-- The work queue. Reading a file, transcribing a recording, asking for
-- embeddings and extracting facts all take seconds to minutes, so none of it
-- runs inside the request that created the record: a job is queued and a
-- worker picks it up (lib/knowledge/jobs.ts). Claiming uses SKIP LOCKED, so
-- the web app and the bot can both run workers without doubling the work.
-- A failed job is retried with a growing delay until `max_attempts`.
CREATE TABLE IF NOT EXISTS knowledge_jobs (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id    INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  -- index (read + chunk) | embed | facts | reconcile
  kind         TEXT NOT NULL DEFAULT 'index',
  -- QUEUED | RUNNING | DONE | FAILED
  status       TEXT NOT NULL DEFAULT 'QUEUED',
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  run_after    TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  locked_at    TEXT,
  locked_by    TEXT,
  error        TEXT,
  duration_ms  INTEGER,
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  finished_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_due ON knowledge_jobs(status, run_after, id);
-- One open job per (source, kind): a record edited three times in a minute
-- is read once, not three times.
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_jobs_open
  ON knowledge_jobs(source_id, kind) WHERE status IN ('QUEUED', 'RUNNING');

-- The passages an answer was built from, kept with the answer so "show me
-- the evidence" works after a reload and after the records changed.
ALTER TABLE assistant_messages ADD COLUMN IF NOT EXISTS evidence JSONB;

-- Cosine similarity of two embeddings. Plain SQL over unnest: no extension,
-- and a few milliseconds per thousand passages, which is the scale here.
CREATE OR REPLACE FUNCTION knowledge_cosine(a REAL[], b REAL[]) RETURNS REAL AS $$
  SELECT CASE
    WHEN a IS NULL OR b IS NULL OR cardinality(a) = 0 OR cardinality(a) <> cardinality(b) THEN NULL
    ELSE (
      SELECT (SUM(x * y) / NULLIF(SQRT(SUM(x * x)) * SQRT(SUM(y * y)), 0))::real
        FROM unnest(a, b) AS t(x, y)
    )
  END
$$ LANGUAGE sql IMMUTABLE;

-- The library's files are the Assembly's record as much as a project's
-- documents are: a removed one goes to the archive like the rest.
DO $$
BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS archive_on_delete ON knowledge_documents';
  EXECUTE 'CREATE TRIGGER archive_on_delete BEFORE DELETE ON knowledge_documents '
          'FOR EACH ROW EXECUTE FUNCTION archive_deleted_row()';
  EXECUTE 'DROP TRIGGER IF EXISTS audit_on_write ON knowledge_documents';
  EXECUTE 'CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON knowledge_documents '
          'FOR EACH ROW EXECUTE FUNCTION audit_row()';
END;
$$;

-- A voice note's words, once the memory has transcribed it: kept on the
-- message so the chat can show them and nothing transcribes the same audio
-- twice.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcript TEXT;

-- ---------------------------------------------------------------------------
-- Settings the chairman changes without a deployment (TZ 5.2: "nisbatlar
-- sozlamalarda o'zgartiriladi"). One JSON document per key.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
DO $$
BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS audit_on_write ON settings';
  EXECUTE 'CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON settings '
          'FOR EACH ROW EXECUTE FUNCTION audit_row()';
END;
$$;

-- ---------------------------------------------------------------------------
-- TZ block 6: the associations the Assembly is built on, and the nine-stage
-- partnership path for companies.
-- ---------------------------------------------------------------------------

-- 6.1 The association record. The name the table was born with is the
-- Uzbek (latin) one; the other three languages sit beside it.
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS name_uzc TEXT;
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS name_ru TEXT;
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS name_en TEXT;
-- GR | BR | FR | PR — the department that answers for the association.
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS kontur TEXT;
-- The member of staff who answers for it (TZ: "Assambleya mas'uli").
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS responsible_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- The association's own head: a name, a post and a way to reach them; the
-- platform account, when there is one, stays in head_user_id.
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS head_name TEXT;
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS head_position TEXT;
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS head_contact TEXT;
-- FAOL | SUST | TOXTATILGAN
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'FAOL';
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS updated_at TEXT;
ALTER TABLE uyushmalar ADD COLUMN IF NOT EXISTS created_by INTEGER;

-- The projects an association takes part in — several, so a link table
-- rather than the one `loyihalar.uyushma_id` the first release had.
CREATE TABLE IF NOT EXISTS uyushma_projects (
  uyushma_id INTEGER NOT NULL REFERENCES uyushmalar(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  PRIMARY KEY (uyushma_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_uyushma_projects_project ON uyushma_projects(project_id);

-- A company may belong to an association (its member companies).
ALTER TABLE partners ADD COLUMN IF NOT EXISTS uyushma_id INTEGER REFERENCES uyushmalar(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_partners_uyushma ON partners(uyushma_id);

-- 6.2 The partnership path. Nine stages in place of four statuses; the
-- status column stays and is written from the stage, so every page that
-- filters by it keeps working.
ALTER TABLE partners ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'NEW_CONTACT';
ALTER TABLE partners ADD COLUMN IF NOT EXISTS stage_since TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS deal_value DOUBLE PRECISION;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS deal_currency TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS next_step TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS next_step_on TEXT;
-- 6.3 "tekshiruv holati": NOT_CHECKED | CHECKED | FLAGGED
ALTER TABLE partners ADD COLUMN IF NOT EXISTS verification TEXT NOT NULL DEFAULT 'NOT_CHECKED';
CREATE INDEX IF NOT EXISTS idx_partners_stage ON partners(stage);

-- Every move along the path, kept: the TZ asks for the transition history.
CREATE TABLE IF NOT EXISTS partner_stage_history (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  from_stage TEXT,
  to_stage   TEXT NOT NULL,
  -- manual | meeting | kelishuv | contract — what moved it.
  reason     TEXT NOT NULL DEFAULT 'manual',
  note       TEXT,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_partner_stage_history ON partner_stage_history(partner_id, id DESC);

-- Once: companies that existed before the path get a stage from their
-- status, and a clock that starts now rather than at their creation — a
-- company "stuck" since 2026-08 on day one would ring every owner's bell.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_once WHERE key = 'partner_stage_backfill') THEN
    UPDATE partners SET
      stage = CASE status WHEN 'ACTIVE' THEN 'ACTIVE' WHEN 'PAUSED' THEN 'NEGOTIATION'
                          WHEN 'ARCHIVED' THEN 'CLOSED' ELSE 'NEW_CONTACT' END,
      stage_since = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    WHERE stage_since IS NULL;
    INSERT INTO schema_once (key) VALUES ('partner_stage_backfill');
  END IF;
END;
$$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['uyushma_projects', 'partner_stage_history', 'uyushmalar'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS archive_on_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER archive_on_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION archive_deleted_row()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS audit_on_write ON %I', t);
    EXECUTE format('CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- TZ block 8: decision points, review cadence, cached reports.
-- ---------------------------------------------------------------------------

-- 8.3: a project changes phase only through a decision — continue, rework or
-- stop — taken by a named person and written down. The row keeps both ends
-- of the move so the life cycle can be read back as a list of decisions.
CREATE TABLE IF NOT EXISTS project_decisions (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES loyihalar(id) ON DELETE CASCADE,
  phase_from  TEXT,
  phase_to    TEXT,
  -- CONTINUE | REWORK | STOP
  outcome     TEXT NOT NULL,
  note        TEXT,
  decided_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_decisions_project ON project_decisions(project_id, id DESC);

-- 8.2: when the project was last looked at by its tier's rhythm — a decision,
-- or a review that changed nothing. The next review is computed from it.
ALTER TABLE loyihalar ADD COLUMN IF NOT EXISTS last_reviewed_at TEXT;

-- 8.5: reports computed in the background, read at request time.
CREATE TABLE IF NOT EXISTS report_cache (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  computed_at TEXT NOT NULL
);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_decisions'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS archive_on_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER archive_on_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION archive_deleted_row()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS audit_on_write ON %I', t);
    EXECUTE format('CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END;
$$;

-- One assignment sent to several departments at once: each copy is an
-- ordinary task (so every counter keeps meaning one task, one holder), and
-- the group only ties them together for "3 of 4 departments done". Never a
-- task row itself — a parent in `tasks` would be counted by every query that
-- reads it.
CREATE TABLE IF NOT EXISTS task_groups (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title        TEXT NOT NULL,
  from_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES task_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_groups_author ON task_groups(from_user_id, id DESC);

DO $$
BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS audit_on_write ON task_groups';
  EXECUTE 'CREATE TRIGGER audit_on_write AFTER INSERT OR UPDATE OR DELETE ON task_groups '
          'FOR EACH ROW EXECUTE FUNCTION audit_row()';
END;
$$;
