export type Role =
  | "RAIS"
  | "KOORDINATOR"
  | "KLASTER_RAHBARI"
  | "BOLIM_RAHBARI"
  | "LOYIHA_RAHBARI"
  | "AI_LAB"
  | "ISHCHI"
  | "TASHQI_LOYIHA_RAHBARI"
  | "UYUSHMA_RAISI"
  | "UYUSHMA_VAKILI";

export type Department = "GR" | "FR" | "BR" | "PR" | "AI_LAB";

export type TaskStatus =
  | "YANGI"
  | "QABUL_QILINDI"
  | "BAJARILMOQDA"
  | "TEKSHIRUVDA"
  | "BAJARILDI"
  | "QAYTARILDI"
  | "RAD_ETILDI";

export type Priority = "PAST" | "ORTA" | "YUQORI" | "KRITIK";

export type Locale = "uz" | "uzc" | "ru" | "en";

// Staff first, then the people outside the Assembly (TZ 4.1): the order the
// role picker lists them in.
export const ROLES: Role[] = [
  "RAIS",
  "KOORDINATOR",
  "KLASTER_RAHBARI",
  "BOLIM_RAHBARI",
  "LOYIHA_RAHBARI",
  "AI_LAB",
  "ISHCHI",
  "TASHQI_LOYIHA_RAHBARI",
  "UYUSHMA_RAISI",
  "UYUSHMA_VAKILI",
];

/**
 * People who work with the Assembly without working in it (TZ 4.1, 4.3): an
 * outside project lead, an association's chairman and its representative —
 * the one who carries the association's business to the Assembly and back.
 * They see their own project or their own association and nothing else, take
 * no assignments and hand out none.
 */
export const EXTERNAL_ROLES: Role[] = [
  "TASHQI_LOYIHA_RAHBARI",
  "UYUSHMA_RAISI",
  "UYUSHMA_VAKILI",
];

export function isExternal(role: Role): boolean {
  return EXTERNAL_ROLES.includes(role);
}

/** The two association roles, which are scoped by `users.uyushma_id`. */
export function isAssociationRole(role: Role): boolean {
  return role === "UYUSHMA_RAISI" || role === "UYUSHMA_VAKILI";
}

export const DEPARTMENTS: Department[] = ["GR", "FR", "BR", "PR", "AI_LAB"];

export const TASK_STATUSES: TaskStatus[] = [
  "YANGI",
  "QABUL_QILINDI",
  "BAJARILMOQDA",
  "TEKSHIRUVDA",
  "BAJARILDI",
  "QAYTARILDI",
  "RAD_ETILDI",
];

export const PRIORITIES: Priority[] = ["PAST", "ORTA", "YUQORI", "KRITIK"];

export interface User {
  id: number;
  login: string;
  full_name: string;
  role: Role;
  department: Department | null;
  position: string | null;
  uyushma_id: number | null;
  loyiha_id: number | null;
  manager_id: number | null;
  /** A cluster head's cluster (TZ 4.1); null for everyone else. */
  klaster_id: number | null;
  /** 1 when the chairman has granted the global AI view (TZ 4.2). */
  global_ai: number;
  phone: string | null;
  email: string | null;
  lang: Locale;
  is_active: number;
  last_seen: string | null;
  created_at: string;
}

export interface Uyushma {
  id: number;
  name: string;
  short_name: string;
  sector: string;
  region: string;
  members_count: number;
  head_user_id: number | null;
  created_at: string;
}

export interface Loyiha {
  id: number;
  code: string;
  name: string;
  status: string;
  progress: number;
  budget: number;
  owner_id: number | null;
  uyushma_id: number | null;
  deadline: string | null;
  created_at: string;
}

export interface Task {
  id: number;
  code: string;
  title: string;
  description: string | null;
  from_user_id: number;
  to_user_id: number;
  to_department: Department | null;
  priority: Priority;
  status: TaskStatus;
  deadline: string | null;
  loyiha_id: number | null;
  uyushma_id: number | null;
  result_comment: string | null;
  created_at: string;
  accepted_at: string | null;
  submitted_at: string | null;
  closed_at: string | null;
  /** Weekly errand or long-running work. */
  scope: TaskScope;
  /** Storage key of the file handed in with the result, when there was one. */
  result_file_key: string | null;
  result_file_name: string | null;
  result_file_size: number | null;
  /** Which stage of the chain this row currently mirrors. 1 on a plain task. */
  current_stage: number;
  /** How many stages the chain has. 1 on a plain task. */
  stage_count: number;
  /** Who approves the CURRENT stage. NULL = the author, as it always was. */
  reviewer_user_id: number | null;
  /** Deadline-bound or open-ended, TZ block 3.1. */
  /** Set on each copy of an assignment sent to several recipients at once. */
  group_id?: number | null;
  kind: TaskKind;
  /** How often open-ended work is reported on. NULL on deadline-bound work. */
  report_rhythm: ReportRhythm | null;
  /** The figure open-ended work is aiming at, when it has one. */
  target_value: number | null;
  target_unit: string | null;
  /** Where the rhythm starts counting for work that predates it. */
  silence_from: string | null;
}

/**
 * A stage's status: waiting its turn — or exactly what a task's status is.
 *
 * `KUTMOQDA` lives only in `task_stages` and never reaches `tasks.status`,
 * which is why `TASK_STATUSES`, `statusTone`, the filter strips, the four
 * dictionaries and the bot's status printing are untouched by chains.
 */
export type StageStatus = "KUTMOQDA" | TaskStatus;

/** One person's turn at a task, in the order the author arranged them. */
export interface TaskStage {
  id: number;
  task_id: number;
  position: number;
  to_user_id: number;
  reviewer_user_id: number | null;
  instruction: string | null;
  status: StageStatus;
  result_comment: string | null;
  accepted_at: string | null;
  submitted_at: string | null;
  closed_at: string | null;
  created_at: string;
}

export interface TaskRow extends Task {
  from_name: string;
  from_login: string;
  from_role: Role;
  to_name: string;
  to_login: string;
  to_role: Role;
  loyiha_name: string | null;
  /** The author's "fix this" note, live only until the work is resubmitted. */
  return_comment: string | null;
  /** What the previous stage handed in — the second person has to be able to
   *  read what the first one did, or passing the work on means nothing. */
  prev_result_comment: string | null;
  prev_stage_name: string | null;
  /** The CURRENT stage's own instruction, if the author wrote one. */
  stage_instruction: string | null;
  /** Every participant's name, in order, for the stage strip: "A,B,C". */
  stage_names: string | null;
  /** When the report credits this person with finishing it. Set only by
   *  `completedTasks`; absent on every list of the assignment pipeline. */
  completed_at?: string | null;
  /** The newest entry in the progress journal, if any. */
  last_report_at: string | null;
  /** The newest figure reported, for progress against `target_value`. */
  last_metric: number | null;
  /** Open-ended, taken on, and quiet past its rhythm — "Jim". */
  is_silent: boolean;
}

/**
 * A stage that has not come round yet — shown read-only under "Sizga
 * kelmoqda". Nobody should be handed a half-finished task out of nowhere;
 * seeing the queue ahead of you is the whole point of a chain.
 */
export interface QueuedTaskRow {
  id: number;
  code: string;
  title: string;
  deadline: string | null;
  priority: Priority;
  stage_position: number;
  stage_count: number;
  instruction: string | null;
  from_name: string;
  holder_name: string;
}

/** What a chat row carries: plain text, or one attached blob plus a caption. */
export type MessageKind = "text" | "photo" | "voice" | "file";

export interface Message {
  id: number;
  from_user_id: number;
  to_user_id: number;
  /** The text, or the attachment's caption — empty string when there is none. */
  body: string;
  kind: MessageKind;
  file_name: string | null;
  file_size: number | null;
  file_mime: string | null;
  /** Storage key, server-side only — never serialised to the client. */
  file_key: string | null;
  /** Voice length in seconds. */
  duration: number | null;
  created_at: string;
  read_at: string | null;
}

/**
 * Roles that command a vertical: they may hand out tasks and review results.
 * The association chairman left this list with block 4 — he is outside the
 * Assembly and hands its staff no work (the owner's call, 2026-09-21).
 */
export const MANAGER_ROLES: Role[] = [
  "RAIS",
  "KOORDINATOR",
  "KLASTER_RAHBARI",
  "LOYIHA_RAHBARI",
  "BOLIM_RAHBARI",
  "AI_LAB",
];

/**
 * Weekly work and long work read differently and are planned differently: an
 * errand due Friday and a programme running to December do not belong in one
 * list. Two values, because a third would need somebody to decide what it
 * means.
 */
export const TASK_SCOPES = ["HAFTALIK", "UMUMIY"] as const;
export type TaskScope = (typeof TASK_SCOPES)[number];

/**
 * TZ block 3.1. MUDDATLI: the execution is the person's own, so it has a
 * deadline. MUDDATSIZ: it depends on an outside party, so it has a report
 * rhythm instead, and silence past the rhythm is what gets flagged.
 */
export const TASK_KINDS = ["MUDDATLI", "MUDDATSIZ"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const REPORT_RHYTHMS = ["WEEKLY", "MONTHLY"] as const;
export type ReportRhythm = (typeof REPORT_RHYTHMS)[number];

export function isManager(role: Role): boolean {
  return MANAGER_ROLES.includes(role);
}

/**
 * The Rais only hands out assignments and accepts results — nobody assigns
 * work to the chairman, so the inbox/execute pages do not apply to that role.
 */
export function receivesTasks(role: Role): boolean {
  // Nor to anyone outside the Assembly: an external user's part is the
  // project's status and the association's meetings, not the task queue.
  return role !== "RAIS" && !isExternal(role);
}

/**
 * Badge tone: a neutral chip, hue carried by the text alone.
 *
 * The earlier scheme filled each chip with its own pastel — seven for status,
 * four for priority — so a single task row could show four saturated
 * rectangles and none of them meant anything more than the others. Colour is a
 * signal; spending it on every chip spends it on nothing. Here the chip is
 * always the page's own surface, and only the word is coloured, which leaves
 * the rose of an overdue critical task as the one thing on the row that shouts.
 */
const CHIP = "bg-[var(--surface)] ring-[var(--line)]";

export function statusTone(status: TaskStatus): string {
  switch (status) {
    // Waiting on someone: no hue, it is the resting state.
    case "YANGI":
      return `${CHIP} muted`;
    case "QABUL_QILINDI":
      return `${CHIP} text-sky-700 dark:text-sky-300`;
    // Work is happening.
    case "BAJARILMOQDA":
      return `${CHIP} text-amber-700 dark:text-amber-300`;
    // Waiting on the manager — the same "needs attention" family.
    case "TEKSHIRUVDA":
      return `${CHIP} text-amber-800 dark:text-amber-200`;
    case "BAJARILDI":
      return `${CHIP} text-emerald-700 dark:text-emerald-300`;
    // Something went wrong and someone has to act.
    case "QAYTARILDI":
    case "RAD_ETILDI":
      return `${CHIP} text-rose-700 dark:text-rose-300`;
  }
}

/**
 * How far talks with a company have come, as a meeting records it.
 *
 * Only a signed contract is green: a memorandum or a letter of intent is
 * information, not a result, and the TZ's rule is that nothing unsigned is
 * reported as concluded. Stopped talks are the one red. Ongoing negotiation
 * is the resting state and takes no colour.
 */
export function legalTone(status: string | null): string {
  switch (status) {
    case "CONTRACT":
      return `${CHIP} text-emerald-700 dark:text-emerald-300`;
    case "STOPPED":
      return `${CHIP} text-rose-700 dark:text-rose-300`;
    case "MOU":
    case "LOI":
    case "TERM_SHEET":
      return `${CHIP} text-sky-700 dark:text-sky-300`;
    default:
      return `${CHIP} muted`;
  }
}

/**
 * Where an agreement stands. In force is information, not an alarm; only an
 * agreement whose term ran out while still open is red, because that one is
 * waiting on somebody to renew it or close it. A draft and a cancelled one
 * take no colour.
 */
export function kelishuvTone(view: string): string {
  switch (view) {
    case "OPEN":
      return `${CHIP} text-sky-700 dark:text-sky-300`;
    case "DONE":
      return `${CHIP} text-emerald-700 dark:text-emerald-300`;
    case "EXPIRED":
      return `${CHIP} text-rose-700 dark:text-rose-300`;
    default:
      return `${CHIP} muted`;
  }
}

/** A plain neutral chip, for labels that are a category rather than a state. */
export const NEUTRAL_TONE = `${CHIP} muted`;

/** A record the TZ calls incomplete: waiting on somebody to finish it. */
export const INCOMPLETE_TONE = `${CHIP} text-amber-700 dark:text-amber-300`;

/**
 * Priority is a modifier, not a state — it stays quiet until it is worth
 * hearing. Normal and low are plain text; only high and critical take colour.
 */
export function priorityTone(priority: Priority): string {
  switch (priority) {
    case "PAST":
    case "ORTA":
      return `${CHIP} muted`;
    case "YUQORI":
      return `${CHIP} text-amber-700 dark:text-amber-300`;
    case "KRITIK":
      return "bg-rose-50 text-rose-700 ring-rose-600/25 dark:bg-rose-500/10 dark:text-rose-300 dark:ring-rose-400/30";
  }
}
