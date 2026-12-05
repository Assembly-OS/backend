import { all, get, now, run } from "./pg";
import {
  doneSql,
  openSql,
  overdueSql,
  rejectedSql,
  silentSql,
  statusList,
  CLOSED_STATUSES,
} from "./metrics";
import { overseesWork } from "./oversight";
import { projectScope, type Viewer } from "./project-visibility";
import { EXTERNAL_ROLES, isExternal, isManager } from "./types";
import type {
  MessageKind,
  QueuedTaskRow,
  Role,
  TaskRow,
  TaskStatus,
  TaskStage,
  User,
} from "./types";

/**
 * The author's note when they sent the work back — `tasks.result_comment` only
 * ever holds what the *executor* wrote, so without this the "fix these things"
 * message the author typed lived in the audit log and was never shown.
 *
 * Only counted when it postdates the last submission: once the executor hands
 * the work in again, the old objection is answered and stops being an
 * instruction. `idx_events_task(task_id, id)` covers both lookups.
 */
const RETURN_COMMENT = `
  (SELECT e.comment FROM task_events e
    WHERE e.task_id = t.id AND e.action IN ('QAYTARILDI', 'QAYTA_OCHILDI')
      AND e.comment IS NOT NULL
      AND e.id > COALESCE((SELECT MAX(e2.id) FROM task_events e2
                            WHERE e2.task_id = t.id AND e2.action = 'TOPSHIRILDI'), 0)
    ORDER BY e.id DESC LIMIT 1)
`;

/**
 * Three joins that are NULL on almost every row, and that is the deal.
 *
 * A chain keeps `tasks` as the mirror of whichever stage is current, so every
 * other query in this file — inbox, execute, sent, overdue, the dashboards —
 * goes on meaning exactly what it meant before. The price is paid once, here:
 * the current stage's own instruction, what the previous person handed in, and
 * the names for the progress strip. On a one-stage assignment all four come
 * back NULL and the UI shows nothing new.
 */
const TASK_SELECT = `
  SELECT t.*,
         uf.full_name AS from_name, uf.login AS from_login, uf.role AS from_role,
         ut.full_name AS to_name,   ut.login AS to_login,   ut.role AS to_role,
         l.name AS loyiha_name,
         cs.instruction    AS stage_instruction,
         ps.result_comment AS prev_result_comment,
         pu.full_name      AS prev_stage_name,
         (SELECT string_agg(su.full_name, ',' ORDER BY s2.position)
            FROM task_stages s2 JOIN users su ON su.id = s2.to_user_id
           WHERE s2.task_id = t.id AND t.stage_count > 1) AS stage_names,
         ${RETURN_COMMENT} AS return_comment,
         -- The progress journal, TZ 3.2: when it was last written, the last
         -- figure in it, and whether the work has gone quiet past its rhythm.
         (SELECT MAX(p.created_at) FROM task_progress p WHERE p.task_id = t.id) AS last_report_at,
         (SELECT p.metric FROM task_progress p
           WHERE p.task_id = t.id AND p.metric IS NOT NULL
           ORDER BY p.id DESC LIMIT 1) AS last_metric,
         (${silentSql("t")}) AS is_silent
  FROM tasks t
  JOIN users uf ON uf.id = t.from_user_id
  JOIN users ut ON ut.id = t.to_user_id
  LEFT JOIN loyihalar l ON l.id = t.loyiha_id
  LEFT JOIN task_stages cs ON cs.task_id = t.id AND cs.position = t.current_stage
  LEFT JOIN task_stages ps ON ps.task_id = t.id AND ps.position = t.current_stage - 1
  LEFT JOIN users pu ON pu.id = ps.to_user_id
`;

/* ------------------------------------------------------------------ */
/* Task lists — one per page of the assignment pipeline                */
/* ------------------------------------------------------------------ */

/** «Topshiriq qabul qilish» — sent to me, waiting for accept/reject. */
export async function inboxTasks(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.to_user_id = ? AND t.status = 'YANGI'
     ORDER BY CASE t.priority WHEN 'KRITIK' THEN 0 WHEN 'YUQORI' THEN 1 WHEN 'ORTA' THEN 2 ELSE 3 END,
              t.created_at DESC`,
    userId,
  );
}

/**
 * «Topshiriqni bajarish» — accepted by me, still open. Newest first: what just
 * landed is what the executor has not seen yet, so it belongs at the top.
 * Priority and lateness are reachable from the filter bar instead of the sort.
 * `id` breaks ties because seeded rows can share a `created_at` second.
 */
export async function executeTasks(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.to_user_id = ?
       AND t.status IN ('QABUL_QILINDI','BAJARILMOQDA','QAYTARILDI','TEKSHIRUVDA')
     ORDER BY t.created_at DESC, t.id DESC`,
    userId,
  );
}

/* ------------------------------------------------------------------ */
/* The whole Assembly's work, for those who oversee it                 */
/* ------------------------------------------------------------------ */

/** Filters the organisation's task list understands. */
export const ORG_BUCKETS = [
  "open",
  "review",
  "returned",
  "overdue",
  "silent",
  "done",
  "rejected",
] as const;
export type OrgBucket = (typeof ORG_BUCKETS)[number];

// The card list shows twelve before a "show more" of its own; a page of the
// same size keeps one pager on screen, not two.
export const ORG_PAGE = 12;

export interface OrgTaskFilter {
  /** A department code, `NONE` for work with no department, or all. */
  department?: string | null;
  bucket?: OrgBucket | null;
  /** Matches the code, the title, or either person's name. */
  q?: string | null;
  page?: number;
}

/**
 * Every assignment in the Assembly, filtered and paged — the list behind
 * "who has done what" for the chairman's side and the management coordinator.
 *
 * The caller checks `overseesWork`; this function does not, because it is a
 * query and not a door. The buckets are the same SQL the counters use
 * (`openSql`, `overdueSql`, `silentSql`…), so a number on the dashboard and
 * the length of the list it opens cannot disagree.
 */
export async function orgTasks(
  filter: OrgTaskFilter,
): Promise<{ rows: TaskRow[]; total: number }> {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.department === "NONE") where.push("t.to_department IS NULL");
  else if (filter.department) {
    where.push("t.to_department = ?");
    params.push(filter.department);
  }
  switch (filter.bucket) {
    case "open":
      where.push(openSql("t"));
      break;
    case "review":
      where.push("t.status = 'TEKSHIRUVDA'");
      break;
    case "returned":
      where.push("t.status = 'QAYTARILDI'");
      break;
    case "overdue":
      where.push(overdueSql("t"));
      params.push(todayUtc());
      break;
    case "silent":
      where.push(silentSql("t"));
      break;
    case "done":
      where.push(doneSql("t"));
      break;
    case "rejected":
      where.push(rejectedSql("t"));
      break;
  }
  const q = filter.q?.trim();
  if (q) {
    where.push(
      "(t.code ILIKE ? OR t.title ILIKE ? OR uf.full_name ILIKE ? OR ut.full_name ILIKE ?)",
    );
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    params.push(like, like, like, like);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = Math.max(1, Math.floor(filter.page ?? 1));

  const total = await get<{ n: string }>(
    `SELECT COUNT(*) AS n FROM tasks t
       JOIN users uf ON uf.id = t.from_user_id
       JOIN users ut ON ut.id = t.to_user_id
     ${clause}`,
    ...params,
  );
  const rows = await all<TaskRow>(
    `${TASK_SELECT} ${clause}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT ${ORG_PAGE} OFFSET ${(page - 1) * ORG_PAGE}`,
    ...params,
  );
  return { rows, total: Number(total?.n ?? 0) };
}

/** One copy of a multi-department assignment, as its group shows it. */
export interface TaskGroupMember {
  task_id: number;
  code: string;
  department: string | null;
  to_name: string;
  status: TaskStatus;
  overdue: boolean;
}

/** An assignment sent to several recipients, with its copies' progress. */
export interface TaskGroupProgress {
  id: number;
  title: string;
  created_at: string;
  from_name: string;
  total: number;
  done: number;
  members: TaskGroupMember[];
}

/** Groups shown at a time — the latest ones; older groups are in the lists. */
export const GROUP_LIMIT = 8;

/**
 * "3 of 4 departments done": the latest assignments sent to several
 * recipients, each with the state of every copy. `authorId` narrows to one
 * author's groups (the assign page); without it, the whole Assembly's (the
 * overview, which the caller has already gated on `overseesWork`).
 *
 * The copies are ordinary tasks, so "done" is the same `doneSql` every
 * counter uses; a group whose copies were all withdrawn is not shown.
 */
export async function taskGroups(authorId?: number): Promise<TaskGroupProgress[]> {
  const groups = await all<{ id: number; title: string; created_at: string; from_name: string }>(
    `SELECT g.id, g.title, g.created_at, u.full_name AS from_name
       FROM task_groups g JOIN users u ON u.id = g.from_user_id
      WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.group_id = g.id)
        ${authorId !== undefined ? "AND g.from_user_id = ?" : ""}
      ORDER BY g.id DESC
      LIMIT ${GROUP_LIMIT}`,
    ...(authorId !== undefined ? [authorId] : []),
  );
  if (groups.length === 0) return [];

  const ids = groups.map((group) => group.id);
  const members = await all<TaskGroupMember & { group_id: number; done: boolean }>(
    `SELECT t.group_id, t.id AS task_id, t.code, t.to_department AS department,
            u.full_name AS to_name, t.status,
            (${overdueSql("t")}) AS overdue,
            (${doneSql("t")}) AS done
       FROM tasks t JOIN users u ON u.id = t.to_user_id
      WHERE t.group_id IN (${ids.map(() => "?").join(",")})
      ORDER BY t.to_department NULLS LAST, t.id`,
    todayUtc(),
    ...ids,
  );

  return groups.map((group) => {
    const mine = members.filter((member) => member.group_id === group.id);
    return {
      ...group,
      total: mine.length,
      done: mine.filter((member) => member.done).length,
      members: mine.map(({ task_id, code, department, to_name, status, overdue }) => ({
        task_id,
        code,
        department,
        to_name,
        status,
        overdue,
      })),
    };
  });
}

/** One person's load, for the organisation overview. */
export interface WorkloadRow {
  id: number;
  full_name: string;
  login: string;
  role: Role;
  department: string | null;
  position: string | null;
  open: number;
  overdue: number;
  review: number;
  done: number;
}

/**
 * Who carries what: every member of staff who takes work, with their open,
 * overdue, handed-in and finished counts. Ordered by what most needs a look —
 * overdue first, then the heaviest load.
 */
export async function workload(): Promise<WorkloadRow[]> {
  const day = todayUtc();
  const rows = await all<WorkloadRow>(
    `SELECT u.id, u.full_name, u.login, u.role, u.department, u.position,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_user_id = u.id AND ${openSql("t")}) AS open,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_user_id = u.id AND ${overdueSql("t")}) AS overdue,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_user_id = u.id AND t.status = 'TEKSHIRUVDA') AS review,
            (SELECT COUNT(*) FROM task_stages s WHERE s.to_user_id = u.id AND ${doneSql("s")}) AS done
       FROM users u
      WHERE u.is_active = 1 AND u.role NOT IN (${TAKES_NO_WORK})
      ORDER BY overdue DESC, open DESC, u.full_name`,
    day,
  );
  return rows.map((row) => ({
    ...row,
    open: Number(row.open),
    overdue: Number(row.overdue),
    review: Number(row.review),
    done: Number(row.done),
  }));
}

/** The coordinator's own desk: what she handed out, by where it stands. */
export interface DeskCounts {
  created: number;
  toMe: number;
  pendingReview: number;
  approved: number;
  returned: number;
  rejected: number;
  overdue: number;
}

export async function deskCounts(userId: number): Promise<DeskCounts> {
  const row = await get<Record<keyof DeskCounts, string>>(
    `SELECT
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ?) AS created,
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND ${openSql()}) AS "toMe",
       (SELECT COUNT(*) FROM tasks WHERE COALESCE(reviewer_user_id, from_user_id) = ?
          AND status = 'TEKSHIRUVDA') AS "pendingReview",
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${doneSql()}) AS approved,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND status = 'QAYTARILDI') AS returned,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${rejectedSql()}) AS rejected,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${overdueSql()}) AS overdue`,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    todayUtc(),
  );
  const n = (key: keyof DeskCounts) => Number(row?.[key] ?? 0);
  return {
    created: n("created"),
    toMe: n("toMe"),
    pendingReview: n("pendingReview"),
    approved: n("approved"),
    returned: n("returned"),
    rejected: n("rejected"),
    overdue: n("overdue"),
  };
}

/** «Topshiriq berish» — everything I handed out. */
export async function assignedTasks(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.from_user_id = ? ORDER BY t.created_at DESC`,
    userId,
  );
}

/**
 * «Ishchilardan qabul qilish» — results submitted to me for approval.
 *
 * COALESCE, not `from_user_id`: when a stage names its own reviewer the work
 * comes to them instead of the author, which is what lets a chain of two run
 * "prepare → check" without a detour.
 */
export async function reviewTasks(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE COALESCE(t.reviewer_user_id, t.from_user_id) = ?
       AND t.status = 'TEKSHIRUVDA'
     ORDER BY t.submitted_at DESC`,
    userId,
  );
}

/**
 * Stages waiting their turn on this person — read-only, no buttons, in no
 * counter. Nobody should have a half-finished task drop on them out of
 * nowhere; seeing the queue ahead of you is the point of a chain.
 */
export async function queuedTasks(userId: number): Promise<QueuedTaskRow[]> {
  return await all<QueuedTaskRow>(
    `SELECT t.id, t.code, t.title, t.deadline, t.priority,
            t.stage_count, s.position AS stage_position, s.instruction,
            uf.full_name AS from_name, uh.full_name AS holder_name
       FROM task_stages s
       JOIN tasks t  ON t.id = s.task_id
       JOIN users uf ON uf.id = t.from_user_id
       JOIN users uh ON uh.id = t.to_user_id
      WHERE s.to_user_id = ? AND s.status = 'KUTMOQDA'
        AND t.status NOT IN ('BAJARILDI','RAD_ETILDI')
      ORDER BY t.deadline NULLS LAST, s.position`,
    userId,
  );
}

/** Every turn of one task, in order — for the expanded card. */
export async function taskStages(
  taskId: number,
): Promise<(TaskStage & { to_name: string })[]> {
  return await all<TaskStage & { to_name: string }>(
    `SELECT s.*, u.full_name AS to_name
       FROM task_stages s JOIN users u ON u.id = s.to_user_id
      WHERE s.task_id = ? ORDER BY s.position`,
    taskId,
  );
}

/**
 * Past the deadline and still open. Two lists, because the dashboard counts
 * them separately: what I owe someone, and what my people owe me. The
 * predicate is the same one `counters()` uses, so the numbers always agree.
 */
const OVERDUE = `t.deadline IS NOT NULL AND t.deadline < ?
                 AND t.status NOT IN ('BAJARILDI','RAD_ETILDI')`;

/**
 * The bound `date('now')` used to supply. It is computed here rather than in
 * SQL because Postgres's `current_date` follows the server's timezone, while
 * every stored deadline is a UTC 'YYYY-MM-DD' string — comparing the two as
 * text is exactly what SQLite was doing, and stays right only while the bound
 * is UTC too.
 */
const todayUtc = () => now().slice(0, 10);

export async function overdueReceived(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.to_user_id = ? AND ${OVERDUE} ORDER BY t.deadline`,
    userId,
    todayUtc(),
  );
}

export async function overdueSent(userId: number): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.from_user_id = ? AND ${OVERDUE} ORDER BY t.deadline`,
    userId,
    todayUtc(),
  );
}

export async function taskById(id: number): Promise<TaskRow | undefined> {
  return await get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, id);
}

/**
 * The tasks behind one person's "done" figure in the report, for `from`..`to`.
 *
 * Same predicate as that count in `weeklyReport`: an approval, credited to the
 * executor of the stage it closed rather than to whoever holds the task now.
 * One row per task, dated by its latest approval in the stretch — a task that
 * was returned and approved again is one piece of work, not two.
 */
export async function completedTasks(
  userId: number,
  from: string,
  to: string,
): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `SELECT x.*, d.completed_at
       FROM (${TASK_SELECT}) x
       JOIN (SELECT e.task_id, MAX(e.created_at) AS completed_at
               FROM task_events e
               JOIN tasks t ON t.id = e.task_id
               LEFT JOIN task_stages s
                      ON s.task_id = e.task_id AND s.position = e.stage_position
              WHERE COALESCE(s.to_user_id, t.to_user_id) = ?
                AND e.action IN ('TASDIQLANDI','BOSQICH_TASDIQLANDI')
                AND e.created_at >= ? AND e.created_at < ?
              GROUP BY e.task_id) d ON d.task_id = x.id
      ORDER BY d.completed_at DESC, x.id DESC`,
    userId,
    from,
    to,
  );
}

export interface TaskEventRow {
  id: number;
  action: string;
  comment: string | null;
  created_at: string;
  full_name: string;
  login: string;
}

export async function taskEvents(taskId: number): Promise<TaskEventRow[]> {
  return await all<TaskEventRow>(
    `SELECT e.id, e.action, e.comment, e.created_at, u.full_name, u.login
     FROM task_events e JOIN users u ON u.id = e.user_id
     WHERE e.task_id = ? ORDER BY e.id`,
    taskId,
  );
}

/* ------------------------------------------------------------------ */
/* People                                                             */
/* ------------------------------------------------------------------ */

export async function userById(id: number): Promise<User | undefined> {
  return await get<User>("SELECT * FROM users WHERE id = ?", id);
}

export async function userByLogin(login: string): Promise<User | undefined> {
  return await get<User>(
    "SELECT * FROM users WHERE lower(login) = lower(?) AND is_active = 1",
    login,
  );
}

export async function rais(): Promise<User | undefined> {
  return await get<User>("SELECT * FROM users WHERE role = 'RAIS' LIMIT 1");
}

export async function subordinates(userId: number): Promise<User[]> {
  return await all<User>(
    "SELECT * FROM users WHERE manager_id = ? AND is_active = 1 ORDER BY full_name",
    userId,
  );
}

/** SQL list of the roles that take no assignments: the chairman, outsiders. */
const TAKES_NO_WORK = ["RAIS", ...EXTERNAL_ROLES].map((role) => `'${role}'`).join(",");

/** Who this user is allowed to hand an assignment to. */
export async function assignableUsers(user: User): Promise<User[]> {
  // The chairman, and whoever acts as his hands, may hand work to anyone. For
  // the assistant that is the whole point of the post: he is asked to place
  // work across the Assembly, and a list of heads only let him reach five
  // people out of fourteen.
  // Nobody on any branch below may be handed work they cannot receive. The
  // chairman only hands work out and accepts results (`receivesTasks`), and
  // his inbox and execute pages redirect him away — so an assignment addressed
  // to him was accepted by the API and then seen by no one. It was also how he
  // came to be offered under "My team" in the audit. The API validates the
  // assignee against this same list, so excluding him here closes both.
  // Nor may anyone outside the Assembly be handed work, nor hand it out
  // (TZ 4.3): their part is a project's status or an association's meetings.
  if (isExternal(user.role)) return [];
  // The management coordinator has the same reach for placing work.
  if (overseesWork(user)) {
    return await all<User>(
      `SELECT * FROM users WHERE is_active = 1 AND role NOT IN (${TAKES_NO_WORK})
       ORDER BY role, full_name`,
    );
  }
  if (user.role === "LOYIHA_RAHBARI") {
    // TZ 4.2: a project lead assigns "to the team" — himself, whoever reports
    // to him, and the staff attached to the projects he is attached to.
    return await all<User>(
      `SELECT * FROM users u
        WHERE u.is_active = 1 AND u.role NOT IN (${TAKES_NO_WORK})
          AND (u.id = ? OR u.manager_id = ?
               OR EXISTS (
                 SELECT 1 FROM loyihalar l
                  WHERE (l.owner_id = ? OR l.deputy_id = ?
                         OR EXISTS (SELECT 1 FROM project_members me
                                     WHERE me.project_id = l.id AND me.user_id = ?))
                    AND (l.owner_id = u.id OR l.deputy_id = u.id
                         OR EXISTS (SELECT 1 FROM project_members pm
                                     WHERE pm.project_id = l.id AND pm.user_id = u.id))))
        ORDER BY CASE WHEN u.id = ? THEN 0 WHEN u.manager_id = ? THEN 1 ELSE 2 END,
                 u.role, u.full_name`,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
    );
  }
  if (user.role === "ISHCHI") {
    // Staff still may not hand work to anyone else. Themselves is not handing
    // work to anyone — it is writing down what they are already doing.
    return await all<User>(
      "SELECT * FROM users WHERE id = ? AND is_active = 1",
      user.id,
    );
  }
  // Heads: own staff, peer departments and cluster and project leads — and
  // themselves. Somebody whose work is entirely their own had no way to record
  // it: the chairman's assistant received nothing from anyone, so the execute
  // page stayed empty and there was never a result to submit.
  return await all<User>(
    `SELECT * FROM users
     WHERE is_active = 1 AND role NOT IN (${TAKES_NO_WORK})
       AND (id = ?
            OR manager_id = ?
            OR role IN ('KOORDINATOR','KLASTER_RAHBARI','BOLIM_RAHBARI','AI_LAB','LOYIHA_RAHBARI'))
     ORDER BY CASE WHEN id = ? THEN 0 WHEN manager_id = ? THEN 1 ELSE 2 END,
              role, full_name`,
    user.id,
    user.id,
    user.id,
    user.id,
  );
}

export interface DirectoryEntry {
  id: number;
  login: string;
  full_name: string;
  role: Role;
  department: string | null;
  position: string | null;
  /** Bucket used to group the staff directory in the chat rail. */
  group: string;
}

/**
 * SQL: the people someone outside the Assembly may talk to (TZ 4.3, "writing
 * to the Assembly's responsible person"): the member of staff they deal with
 * (their `manager_id`), the leads of their own project, and the rest of their
 * own association. Everyone else — the staff list itself — is closed to them.
 */
function contactsOf(viewer: User): { sql: string; params: (number | null)[] } {
  return {
    sql: `(u.id = ?
           OR u.id IN (SELECT l.owner_id FROM loyihalar l
                        JOIN project_members pm ON pm.project_id = l.id AND pm.user_id = ?
                       UNION
                       SELECT l.deputy_id FROM loyihalar l
                        JOIN project_members pm ON pm.project_id = l.id AND pm.user_id = ?)
           OR (u.uyushma_id = ? AND u.role IN ('UYUSHMA_RAISI', 'UYUSHMA_VAKILI')))`,
    params: [viewer.manager_id ?? -1, viewer.id, viewer.id, viewer.uyushma_id ?? -1],
  };
}

/**
 * Everyone a user can start a conversation with: for the staff, the whole
 * active staff and the Assembly's outside contacts; for someone outside it,
 * their contacts only.
 */
export async function directory(viewer: User): Promise<DirectoryEntry[]> {
  const scope = isExternal(viewer.role)
    ? contactsOf(viewer)
    : { sql: "TRUE", params: [] };
  return await all<DirectoryEntry>(
    `SELECT u.id, u.login, u.full_name, u.role, u.department, u.position,
            CASE u.role
              WHEN 'RAIS' THEN 'RAIS'
              WHEN 'LOYIHA_RAHBARI' THEN 'LOYIHA'
              WHEN 'TASHQI_LOYIHA_RAHBARI' THEN 'TASHQI'
              WHEN 'UYUSHMA_RAISI' THEN 'UYUSHMA'
              WHEN 'UYUSHMA_VAKILI' THEN 'UYUSHMA'
              ELSE COALESCE(u.department, 'RAIS')
            END AS "group"
     FROM users u
     WHERE u.is_active = 1 AND u.id != ? AND ${scope.sql}
     ORDER BY CASE u.role
                WHEN 'RAIS' THEN 0 WHEN 'BOLIM_RAHBARI' THEN 1 WHEN 'AI_LAB' THEN 2
                ELSE 3 END,
              u.full_name`,
    viewer.id,
    ...scope.params,
  );
}

/** Whether `viewer` may write to `other` directly (TZ 4.3). */
export async function canMessage(viewer: User, other: User): Promise<boolean> {
  if (!isExternal(viewer.role)) return true;
  const scope = contactsOf(viewer);
  return Boolean(
    await get(
      `SELECT 1 FROM users u WHERE u.id = ? AND u.is_active = 1 AND ${scope.sql}`,
      other.id,
      ...scope.params,
    ),
  );
}

/* ------------------------------------------------------------------ */
/* Dashboard counters                                                 */
/* ------------------------------------------------------------------ */

export interface Counters {
  incoming: number;
  inWork: number;
  onReview: number;
  completed: number;
  overdue: number;
  sent: number;
  /** Of the assignments I handed out: still open / approved / past due. */
  sentActive: number;
  sentDone: number;
  sentOverdue: number;
  /** Open-ended work gone quiet past its rhythm: mine, and what I handed out. */
  silent: number;
  sentSilent: number;
  unread: number;
  team: number;
}

/**
 * Unread across both rails: one-to-one messages still marked unread, plus group
 * messages past this member's high-water mark. Four placeholders, every one of
 * them the same user id.
 */
const UNREAD_TOTAL = `
  (SELECT COUNT(*) FROM messages
     WHERE to_user_id = ? AND group_id IS NULL AND read_at IS NULL)
  + (SELECT COUNT(*) FROM messages m
       JOIN group_members gm ON gm.group_id = m.group_id AND gm.user_id = ?
      WHERE m.from_user_id != ?
        AND m.id > COALESCE((SELECT r.last_read_id FROM group_reads r
                              WHERE r.group_id = m.group_id AND r.user_id = ?), 0))
`;

export async function counters(userId: number): Promise<Counters> {
  const day = todayUtc();
  const row = await get<Counters>(
    `SELECT
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND status = 'YANGI') AS incoming,
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND status IN ('QABUL_QILINDI','BAJARILMOQDA','QAYTARILDI')) AS "inWork",
       (SELECT COUNT(*) FROM tasks WHERE COALESCE(reviewer_user_id, from_user_id) = ?
          AND status = 'TEKSHIRUVDA') AS "onReview",
       -- Counted over stages, not tasks: the moment a chain moves on, its
       -- first participant stops being \`to_user_id\` and the work they
       -- actually finished would vanish from their own tally.
       (SELECT COUNT(*) FROM task_stages s WHERE s.to_user_id = ? AND ${doneSql('s')}) AS completed,
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND ${overdueSql()}) AS overdue,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ?) AS sent,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${openSql()}) AS "sentActive",
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${doneSql()}) AS "sentDone",
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${overdueSql()}) AS "sentOverdue",
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND ${silentSql()}) AS silent,
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND ${silentSql()}) AS "sentSilent",
       ${UNREAD_TOTAL} AS unread,
       (SELECT COUNT(*) FROM users WHERE manager_id = ? AND is_active = 1) AS team`,
    userId,
    userId,
    userId,
    userId,
    userId,
    day, // overdue
    userId,
    userId,
    userId,
    userId,
    day, // sentOverdue
    userId, // silent
    userId, // sentSilent
    userId,
    userId,
    userId,
    userId,
    userId,
  );
  return (
    row ?? {
      incoming: 0,
      inWork: 0,
      onReview: 0,
      completed: 0,
      overdue: 0,
      sent: 0,
      sentActive: 0,
      sentDone: 0,
      sentOverdue: 0,
      silent: 0,
      sentSilent: 0,
      unread: 0,
      team: 0,
    }
  );
}

/**
 * Cheap "has anything changed for me?" probe the client polls while a page is
 * open. Every assignment and every pipeline transition writes a `task_events`
 * row, so the highest event id on my tasks is a complete revision marker —
 * when it moves, the page I am looking at is stale and must be re-rendered.
 */
export interface Pulse {
  taskRev: number;
  /**
   * Latest event anywhere in the organisation. The dashboard charts and the
   * statistics page summarise everyone's work, so a manager's page goes stale
   * from activity that never touches them personally — `taskRev` alone would
   * never notice. Zero for staff, who see no organisation-wide figures.
   */
  orgRev: number;
  msgRev: number;
  incoming: number;
  inWork: number;
  onReview: number;
  unread: number;
}

export async function pulse(user: User): Promise<Pulse> {
  const userId = user.id;
  const mine = (await get<Omit<Pulse, "orgRev">>(
    `SELECT
       (SELECT COALESCE(MAX(e.id), 0) FROM task_events e
          JOIN tasks t ON t.id = e.task_id
          WHERE t.to_user_id = ? OR t.from_user_id = ?) AS "taskRev",
       (SELECT COALESCE(MAX(id), 0) FROM messages
          WHERE to_user_id = ? OR from_user_id = ?
             OR group_id IN (SELECT group_id FROM group_members WHERE user_id = ?)) AS "msgRev",
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND status = 'YANGI') AS incoming,
       (SELECT COUNT(*) FROM tasks WHERE to_user_id = ? AND status IN ('QABUL_QILINDI','BAJARILMOQDA','QAYTARILDI')) AS "inWork",
       (SELECT COUNT(*) FROM tasks WHERE from_user_id = ? AND status = 'TEKSHIRUVDA') AS "onReview",
       ${UNREAD_TOTAL} AS unread`,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
    userId,
  ))!;

  const orgRev = isManager(user.role)
    ? Number(
        (
          await get<{ rev: number }>(
            "SELECT COALESCE(MAX(id), 0) AS rev FROM task_events",
          )
        )?.rev ?? 0,
      )
    : 0;

  return { ...mine, orgRev };
}

export async function recentTasks(
  userId: number,
  limit = 6,
): Promise<TaskRow[]> {
  return await all<TaskRow>(
    `${TASK_SELECT} WHERE t.to_user_id = ? OR t.from_user_id = ?
     ORDER BY t.created_at DESC LIMIT ?`,
    userId,
    userId,
    limit,
  );
}

/* ------------------------------------------------------------------ */
/* Organisation-wide analytics (Rais command centre + statistics)      */
/* ------------------------------------------------------------------ */

export interface OrgTotals {
  users: number;
  uyushmalar: number;
  loyihalar: number;
  tasks: number;
  done: number;
  overdue: number;
  members: number;
  budget: number;
  /**
   * Assignments that belong to no department. Shown as their own slice of the
   * department ring, so the ring adds up to `tasks` whatever the data holds —
   * the audit found the ring at 41 beside a total of 67, and the 26 missing
   * were exactly these.
   */
  unassigned: number;
}

export async function orgTotals(): Promise<OrgTotals> {
  return (await get<OrgTotals>(
    `SELECT
       (SELECT COUNT(*) FROM users WHERE is_active = 1) AS users,
       (SELECT COUNT(*) FROM uyushmalar) AS uyushmalar,
       (SELECT COUNT(*) FROM loyihalar) AS loyihalar,
       (SELECT COUNT(*) FROM tasks) AS tasks,
       (SELECT COUNT(*) FROM tasks WHERE ${doneSql()}) AS done,
       (SELECT COUNT(*) FROM tasks WHERE ${overdueSql()}) AS overdue,
       (SELECT COALESCE(SUM(members_count),0) FROM uyushmalar) AS members,
       (SELECT COALESCE(SUM(budget),0) FROM loyihalar) AS budget,
       (SELECT COUNT(*) FROM tasks WHERE to_department IS NULL) AS unassigned`,
    todayUtc(),
  ))!;
}

export interface DeptStat {
  department: string;
  head_name: string | null;
  head_login: string | null;
  staff: number;
  total: number;
  done: number;
  active: number;
  overdue: number;
}

export async function departmentStats(): Promise<DeptStat[]> {
  return await all<DeptStat>(
    `SELECT d.department,
            h.full_name AS head_name,
            h.login AS head_login,
            (SELECT COUNT(*) FROM users s WHERE s.department = d.department AND s.role = 'ISHCHI' AND s.is_active = 1) AS staff,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_department = d.department) AS total,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_department = d.department AND ${doneSql('t')}) AS done,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_department = d.department AND ${openSql('t')}) AS active,
            (SELECT COUNT(*) FROM tasks t WHERE t.to_department = d.department AND ${overdueSql('t')}) AS overdue
     -- Exactly one row per department, in a fixed order. The head used to be
     -- a plain join on role, so a second BOLIM_RAHBARI in a department — the
     -- chairman's assistant carries that role, and now must carry a
     -- department too — doubled the row and the ring counted that
     -- department's work twice. The order matters as much: the chart gives
     -- colours by position, and without ORDER BY a department changed colour
     -- between page loads. The earliest head wins, which is the department's
     -- own rather than whoever was attached to it later.
     FROM (VALUES ('GR', 1), ('FR', 2), ('BR', 3), ('PR', 4), ('AI_LAB', 5))
          AS d(department, ord)
     LEFT JOIN LATERAL (
       SELECT full_name, login FROM users
        WHERE department = d.department
          AND role IN ('BOLIM_RAHBARI','AI_LAB') AND is_active = 1
        ORDER BY id
        LIMIT 1
     ) h ON true
     ORDER BY d.ord`,
    todayUtc(),
  );
}

export interface UyushmaStat {
  id: number;
  name: string;
  short_name: string;
  sector: string;
  region: string;
  members_count: number;
  head_name: string | null;
  head_login: string | null;
  projects: number;
  budget: number;
  tasks_total: number;
  tasks_done: number;
  tasks_active: number;
  tasks_overdue: number;
}

export async function uyushmaStats(): Promise<UyushmaStat[]> {
  return await all<UyushmaStat>(
    `SELECT u.id, u.name, u.short_name, u.sector, u.region, u.members_count,
            h.full_name AS head_name, h.login AS head_login,
            (SELECT COUNT(*) FROM loyihalar l WHERE l.uyushma_id = u.id) AS projects,
            (SELECT COALESCE(SUM(l.budget),0) FROM loyihalar l WHERE l.uyushma_id = u.id) AS budget,
            (SELECT COUNT(*) FROM tasks t WHERE t.uyushma_id = u.id) AS tasks_total,
            (SELECT COUNT(*) FROM tasks t WHERE t.uyushma_id = u.id AND ${doneSql('t')}) AS tasks_done,
            (SELECT COUNT(*) FROM tasks t WHERE t.uyushma_id = u.id AND ${openSql('t')}) AS tasks_active,
            (SELECT COUNT(*) FROM tasks t WHERE t.uyushma_id = u.id AND ${overdueSql('t')}) AS tasks_overdue
     FROM uyushmalar u
     LEFT JOIN users h ON h.id = u.head_user_id
     ORDER BY u.name`,
    todayUtc(),
  );
}

export interface StatusSlice {
  status: string;
  count: number;
}

export async function taskStatusBreakdown(
  uyushmaId?: number,
): Promise<StatusSlice[]> {
  return uyushmaId
    ? await all<StatusSlice>(
        "SELECT status, COUNT(*) AS count FROM tasks WHERE uyushma_id = ? GROUP BY status",
        uyushmaId,
      )
    : await all<StatusSlice>(
        "SELECT status, COUNT(*) AS count FROM tasks GROUP BY status",
      );
}

export interface ProjectRow {
  id: number;
  code: string;
  name: string;
  status: string;
  progress: number;
  budget: number;
  deadline: string | null;
  owner_name: string | null;
  owner_login: string | null;
  uyushma_name: string | null;
}

/** The projects this person can see (TZ 4.2), furthest along first. */
export async function projects(viewer: Viewer): Promise<ProjectRow[]> {
  const scope = projectScope(viewer);
  return await all<ProjectRow>(
    `SELECT l.id, l.code, l.name, l.status, l.progress, l.budget, l.deadline,
            o.full_name AS owner_name, o.login AS owner_login, u.name AS uyushma_name
     FROM loyihalar l
     LEFT JOIN users o ON o.id = l.owner_id
     LEFT JOIN uyushmalar u ON u.id = l.uyushma_id
     WHERE ${scope.sql}
     ORDER BY l.progress DESC`,
    ...scope.params,
  );
}

/* ------------------------------------------------------------------ */
/* Team performance                                                   */
/* ------------------------------------------------------------------ */

export interface TeamMemberStat extends User {
  total: number;
  done: number;
  active: number;
  overdue: number;
}

export async function teamStats(managerId: number): Promise<TeamMemberStat[]> {
  return await all<TeamMemberStat>(
    // All four read \`task_stages\`, which the backfill filled with one row per
    // existing task — so on a plain assignment every number is what it was.
    // On a chain they stop crediting the whole job to whoever happens to hold
    // it last, and the deadline still comes from the task: there is one
    // deadline for the whole chain, deliberately, so "overdue" keeps one
    // meaning.
    `SELECT u.*,
            (SELECT COUNT(*) FROM task_stages s WHERE s.to_user_id = u.id) AS total,
            (SELECT COUNT(*) FROM task_stages s WHERE s.to_user_id = u.id AND ${doneSql('s')}) AS done,
            (SELECT COUNT(*) FROM task_stages s WHERE s.to_user_id = u.id AND ${openSql('s')}) AS active,
            (SELECT COUNT(*) FROM task_stages s JOIN tasks t ON t.id = s.task_id
              WHERE s.to_user_id = u.id
                AND t.deadline IS NOT NULL AND t.deadline < ?
                AND s.status NOT IN ('KUTMOQDA',${statusList(CLOSED_STATUSES)})) AS overdue
     FROM users u WHERE u.manager_id = ? AND u.is_active = 1
     ORDER BY u.full_name`,
    todayUtc(),
    managerId,
  );
}

/* ------------------------------------------------------------------ */
/* Chat                                                               */
/* ------------------------------------------------------------------ */

export interface Conversation {
  id: number;
  login: string;
  full_name: string;
  role: Role;
  department: string | null;
  position: string | null;
  last_body: string;
  /** Lets the rail label an attachment ("Photo", "Voice message") when the
   *  caption is empty, instead of showing a blank preview line. */
  last_kind: MessageKind;
  last_at: string;
  last_from: number;
  unread: number;
}

export async function conversations(userId: number): Promise<Conversation[]> {
  return await all<Conversation>(
    `WITH partners AS (
       SELECT CASE WHEN from_user_id = ? THEN to_user_id ELSE from_user_id END AS pid,
              MAX(id) AS last_id
       FROM messages
       WHERE group_id IS NULL AND (from_user_id = ? OR to_user_id = ?)
       GROUP BY pid
     )
     SELECT u.id, u.login, u.full_name, u.role, u.department, u.position,
            m.body AS last_body, m.kind AS last_kind,
            m.created_at AS last_at, m.from_user_id AS last_from,
            (SELECT COUNT(*) FROM messages x
              WHERE x.from_user_id = u.id AND x.to_user_id = ? AND x.read_at IS NULL) AS unread
     FROM partners p
     JOIN users u ON u.id = p.pid
     JOIN messages m ON m.id = p.last_id
     ORDER BY m.id DESC`,
    userId,
    userId,
    userId,
    userId,
  );
}

export interface ChatMessage {
  id: number;
  from_user_id: number;
  to_user_id: number;
  body: string;
  kind: MessageKind;
  file_name: string | null;
  file_size: number | null;
  file_mime: string | null;
  duration: number | null;
  created_at: string;
  read_at: string | null;
}

/**
 * Everything a thread row needs, minus `file_key`: the storage path is a
 * server-side detail, and these rows are handed straight to a Client Component.
 * Attachments are addressed by message id through `/api/files/[id]` instead.
 */
const MESSAGE_COLUMNS = `id, from_user_id, to_user_id, body, kind,
                         file_name, file_size, file_mime, duration,
                         created_at, read_at`;

/** The ids of everyone this user has exchanged messages with. */
export async function conversationPartnerIds(
  userId: number,
): Promise<number[]> {
  const rows = await all<{ id: number }>(
    `SELECT DISTINCT
       CASE WHEN from_user_id = ? THEN to_user_id ELSE from_user_id END AS id
     FROM messages
     WHERE group_id IS NULL AND (from_user_id = ? OR to_user_id = ?)`,
    userId,
    userId,
    userId,
  );
  return rows.map((row) => row.id);
}

/* ------------------------------------------------------------------ */
/* Group chats                                                        */
/* ------------------------------------------------------------------ */

export interface GroupSummary {
  id: number;
  title: string;
  created_by: number;
  members: number;
  last_body: string;
  last_kind: MessageKind;
  last_at: string | null;
  last_from_name: string | null;
  unread: number;
}

/**
 * The groups this user belongs to, most recently active first. A group with no
 * messages yet still appears — it was just created and someone has to speak
 * first — which is why the message join is a LEFT one.
 */
export async function userGroups(userId: number): Promise<GroupSummary[]> {
  return await all<GroupSummary>(
    `SELECT g.id, g.title, g.created_by,
            (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS members,
            COALESCE(last.body, '')     AS last_body,
            COALESCE(last.kind, 'text') AS last_kind,
            last.created_at             AS last_at,
            lu.full_name                AS last_from_name,
            (SELECT COUNT(*) FROM messages x
              WHERE x.group_id = g.id
                AND x.from_user_id != ?
                AND x.id > COALESCE((SELECT r.last_read_id FROM group_reads r
                                      WHERE r.group_id = g.id AND r.user_id = ?), 0)
            ) AS unread
       FROM chat_groups g
       JOIN group_members me ON me.group_id = g.id AND me.user_id = ?
       LEFT JOIN messages last
              ON last.id = (SELECT MAX(id) FROM messages WHERE group_id = g.id)
       LEFT JOIN users lu ON lu.id = last.from_user_id
      ORDER BY COALESCE(last.id, 0) DESC, g.id DESC`,
    userId,
    userId,
    userId,
  );
}

export interface GroupRow {
  id: number;
  title: string;
  created_by: number;
  created_at: string;
}

export async function groupById(
  groupId: number,
): Promise<GroupRow | undefined> {
  return await get<GroupRow>("SELECT * FROM chat_groups WHERE id = ?", groupId);
}

export async function isGroupMember(
  groupId: number,
  userId: number,
): Promise<boolean> {
  return (
    (await get<{ user_id: number }>(
      "SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?",
      groupId,
      userId,
    )) !== undefined
  );
}

export interface GroupMember {
  id: number;
  login: string;
  full_name: string;
  role: Role;
}

export async function groupMembers(groupId: number): Promise<GroupMember[]> {
  return await all<GroupMember>(
    `SELECT u.id, u.login, u.full_name, u.role
       FROM group_members m JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ?
      ORDER BY u.full_name`,
    groupId,
  );
}

/** A group message carries its author's name: everyone sees several senders. */
export interface GroupMessage extends Omit<ChatMessage, "to_user_id" | "read_at"> {
  from_name: string;
  from_login: string;
}

export async function groupThread(
  groupId: number,
  opts: { before?: number; limit?: number } = {},
): Promise<GroupMessage[]> {
  const limit = opts.limit ?? THREAD_PAGE;
  const params: number[] = [groupId];
  if (opts.before) params.push(opts.before);
  params.push(limit);

  const rows = await all<GroupMessage>(
    `SELECT m.id, m.from_user_id, u.full_name AS from_name, u.login AS from_login,
            m.body, m.kind, m.file_name, m.file_size, m.file_mime, m.duration,
            m.created_at
       FROM messages m JOIN users u ON u.id = m.from_user_id
      WHERE m.group_id = ?
        ${opts.before ? "AND m.id < ?" : ""}
      ORDER BY m.id DESC
      LIMIT ?`,
    ...params,
  );
  return rows.reverse();
}

/**
 * Moves this member's high-water mark to the newest message in the group.
 * Returns true when it actually moved, so the caller only publishes then.
 */
export async function markGroupRead(
  groupId: number,
  userId: number,
): Promise<boolean> {
  const newest = Number(
    (
      await get<{ id: number }>(
        "SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE group_id = ?",
        groupId,
      )
    )?.id ?? 0,
  );
  const current = Number(
    (
      await get<{ last_read_id: number }>(
        "SELECT last_read_id FROM group_reads WHERE group_id = ? AND user_id = ?",
        groupId,
        userId,
      )
    )?.last_read_id ?? 0,
  );
  if (newest <= current) return false;

  await run(
    `INSERT INTO group_reads (group_id, user_id, last_read_id) VALUES (?,?,?)
     ON CONFLICT(group_id, user_id) DO UPDATE SET last_read_id = excluded.last_read_id`,
    groupId,
    userId,
    newest,
  );
  return true;
}

export interface Attachment {
  id: number;
  from_user_id: number;
  to_user_id: number | null;
  group_id: number | null;
  kind: MessageKind;
  file_name: string | null;
  file_mime: string | null;
  file_key: string | null;
}

/**
 * The stored blob behind one message, for `/api/files/[id]`. Includes both
 * participant ids so the route can verify the reader belongs to the thread —
 * an attachment is exactly as private as the conversation it was sent in.
 */
export async function attachment(
  messageId: number,
): Promise<Attachment | undefined> {
  return await get<Attachment>(
    `SELECT id, from_user_id, to_user_id, group_id, kind, file_name, file_mime, file_key
     FROM messages WHERE id = ?`,
    messageId,
  );
}

/** How many messages one thread page holds. */
export const THREAD_PAGE = 50;

/**
 * A page of a conversation, newest `THREAD_PAGE` by default, returned in
 * ascending (display) order. Pass `before` — the oldest id currently shown — to
 * fetch the previous page, so long threads load lazily instead of all at once.
 */
export async function thread(
  userId: number,
  otherId: number,
  opts: { before?: number; limit?: number } = {},
): Promise<ChatMessage[]> {
  const limit = opts.limit ?? THREAD_PAGE;
  const params: (number | null)[] = [userId, otherId, otherId, userId];
  if (opts.before) params.push(opts.before);
  params.push(limit);

  // Take the newest `limit` (optionally older than `before`), then flip to
  // ascending so the caller renders oldest → newest.
  const rows = await all<ChatMessage>(
    `SELECT ${MESSAGE_COLUMNS} FROM messages
     WHERE ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))
       ${opts.before ? "AND id < ?" : ""}
     ORDER BY id DESC
     LIMIT ?`,
    ...params,
  );
  return rows.reverse();
}
