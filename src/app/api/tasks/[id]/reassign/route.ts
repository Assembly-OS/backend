import { NextResponse } from "next/server";
import { get, now, tx } from "@/lib/pg";
import { currentUser } from "@/lib/session";
import { publish } from "@/lib/events";
import { notifyTaskEvent } from "@/lib/notifications";
import { assignableUsers } from "@/lib/queries";
import { attach } from "@/lib/project-visibility";
import { id as parseId, str } from "@/lib/validate";
import type { Task, TaskStatus, User } from "@/lib/types";
import { remember } from "@/lib/knowledge/sources";

/**
 * Where reassigning makes sense: work somebody holds but has not handed in,
 * and work they refused — which, given to someone else, is the usual answer to
 * a refusal. Not work under review (the reviewer decides first) and not
 * finished work (reopen it instead).
 */
const MOVABLE: TaskStatus[] = [
  "YANGI",
  "QABUL_QILINDI",
  "BAJARILMOQDA",
  "QAYTARILDI",
  "RAD_ETILDI",
];

/**
 * Handing an assignment to somebody else — another person, or another
 * department through its head.
 *
 * The author's right, and the chairman's, as editing is. The new holder must be
 * someone the person moving it may assign to at all (`assignableUsers`), the
 * same server-side graph task creation enforces — so reassigning can never
 * reach further than assigning could.
 *
 * Only the current turn of a chain moves; the turns already done are the
 * record of who did them. The new holder starts from YANGI, with nothing
 * accepted or handed in, because to them the work genuinely is new.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "AUTH" }, { status: 401 });

  const taskId = parseId((await params).id);
  if (!taskId) return NextResponse.json({ error: "BAD_ID" }, { status: 400 });

  const body = (await request.json()) as Record<string, unknown>;
  const toUserId = parseId(body.toUserId);
  if (!toUserId) return NextResponse.json({ error: "REQUIRED" }, { status: 400 });
  const note = str(body.note, 1000);

  const task = await get<Task>("SELECT * FROM tasks WHERE id = ?", taskId);
  if (!task) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  if (task.from_user_id !== user.id && user.role !== "RAIS")
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
  if (!MOVABLE.includes(task.status))
    return NextResponse.json({ error: "BAD_STATE" }, { status: 409 });
  if (toUserId === task.to_user_id)
    return NextResponse.json({ error: "SAME_PERSON" }, { status: 400 });
  // Nobody checks their own work: the turn cannot go to whoever reviews it.
  if (toUserId === task.reviewer_user_id)
    return NextResponse.json({ error: "SELF_REVIEW" }, { status: 400 });

  const allowed = (await assignableUsers(user)).some((u) => u.id === toUserId);
  if (!allowed) return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });

  // The chain's rule from creation: the same person twice in a row is a turn
  // that costs an accept and an approve and does nothing.
  const neighbours = await get<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM task_stages
      WHERE task_id = ? AND position IN (?, ?) AND to_user_id = ?`,
    taskId,
    task.current_stage - 1,
    task.current_stage + 1,
    toUserId,
  );
  if ((neighbours?.n ?? 0) > 0)
    return NextResponse.json({ error: "ADJACENT_DUPLICATE" }, { status: 400 });

  const [previous, next] = await Promise.all([
    get<User>("SELECT * FROM users WHERE id = ?", task.to_user_id),
    get<User>("SELECT * FROM users WHERE id = ?", toUserId),
  ]);
  if (!next) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });

  const stamp = now();
  const eventId = await tx(async (q) => {
    await q.run(
      `UPDATE tasks SET to_user_id = ?, to_department = ?, uyushma_id = ?, status = 'YANGI',
                        accepted_at = NULL, submitted_at = NULL, closed_at = NULL,
                        result_comment = NULL, result_file_key = NULL,
                        result_file_name = NULL, result_file_size = NULL, seen_at = NULL
        WHERE id = ?`,
      toUserId,
      next.department,
      next.uyushma_id ?? null,
      taskId,
    );
    await q.run(
      `UPDATE task_stages SET to_user_id = ?, status = 'YANGI',
                              accepted_at = NULL, submitted_at = NULL, closed_at = NULL,
                              result_comment = NULL, result_file_key = NULL,
                              result_file_name = NULL, result_file_size = NULL
        WHERE task_id = ? AND position = ?`,
      toUserId,
      taskId,
      task.current_stage,
    );
    return await q.insert(
      `INSERT INTO task_events (task_id, user_id, action, comment, created_at, stage_position)
       VALUES (?,?,'QAYTA_TAYINLANDI',?,?,?)`,
      taskId,
      user.id,
      `${previous?.full_name ?? "—"} → ${next.full_name}${note ? `\n${note}` : ""}`,
      stamp,
      task.current_stage,
    );
  });

  void remember("task", taskId);
  if (task.loyiha_id !== null) await attach(task.loyiha_id, toUserId, user.id);
  publish(task.from_user_id, task.to_user_id, toUserId, user.id);

  const said = { id: taskId, code: task.code, title: task.title };
  if (toUserId !== user.id)
    await notifyTaskEvent({
      userId: toUserId,
      verb: "reassignedTo",
      task: said,
      actorName: user.full_name,
      detail: [task.deadline ? `⏰ ${task.deadline}` : null, note].filter(Boolean).join("\n"),
      eventId,
    });
  if (task.to_user_id !== user.id)
    await notifyTaskEvent({
      userId: task.to_user_id,
      verb: "reassignedFrom",
      task: said,
      actorName: user.full_name,
      detail: note,
      eventId,
    });

  return NextResponse.json({ ok: true });
}
