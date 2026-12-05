import { NextResponse } from "next/server";
import { get, now, tx } from "@/lib/pg";
import { currentUser } from "@/lib/session";
import { publish } from "@/lib/events";
import { notifyTaskEvent } from "@/lib/notifications";
import { priorityRefusal } from "@/lib/priority-rules";
import { priorityRoom } from "@/lib/priority-limits";
import { id as parseId, oneOf, str } from "@/lib/validate";
import { PRIORITIES, type Priority, type Task } from "@/lib/types";
import { remember } from "@/lib/knowledge/sources";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Changing the terms of an assignment already handed out: its title, its
 * description, its deadline, its priority.
 *
 * The author's right, as withdrawing is (`delete/route.ts`) — and the
 * chairman's. Whoever handed the work out is the one who answers for what it
 * asks; anyone else changing it would be changing somebody else's instruction
 * behind their back.
 *
 * Open work only. A finished or refused assignment is part of somebody's
 * record; to ask for more, reopen it (the `reopen` action) or hand out new work.
 *
 * Every change lands in the task's own history — a moved deadline as its own
 * event with the old and new date, since "the deadline changed" is the one
 * edit people argue about later — and in `audit_log` through the trigger.
 * The holder is told.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "AUTH" }, { status: 401 });

  const taskId = parseId((await params).id);
  if (!taskId) return NextResponse.json({ error: "BAD_ID" }, { status: 400 });

  const task = await get<Task>("SELECT * FROM tasks WHERE id = ?", taskId);
  if (!task) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  if (task.from_user_id !== user.id && user.role !== "RAIS")
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
  if (task.status === "BAJARILDI" || task.status === "RAD_ETILDI")
    return NextResponse.json({ error: "CLOSED" }, { status: 409 });

  const body = (await request.json()) as Record<string, unknown>;

  const title = "title" in body ? str(body.title, 200) : task.title;
  if (!title) return NextResponse.json({ error: "REQUIRED" }, { status: 400 });
  const description =
    "description" in body ? str(body.description, 4000) : task.description;

  // Open-ended work has no deadline to move (TZ 3.1): its clock is the report
  // rhythm. A deadline sent for it is refused rather than quietly stored.
  let deadline = task.deadline;
  if ("deadline" in body) {
    if (task.kind !== "MUDDATLI")
      return NextResponse.json({ error: "NO_DEADLINE_KIND" }, { status: 400 });
    const typed = str(body.deadline, 10);
    if (!typed || !DATE.test(typed))
      return NextResponse.json({ error: "DEADLINE_REQUIRED" }, { status: 400 });
    deadline = typed;
  }

  const priority = (
    "priority" in body ? oneOf(body.priority, PRIORITIES, task.priority) : task.priority
  ) as Priority;
  if (priority !== task.priority) {
    // TZ 3.5's limits hold for a raise as for a new task. This task is already
    // among the author's open ones, so it is taken out before counting.
    const room = await priorityRoom(task.from_user_id);
    const without = {
      ...room,
      authorOpen: Math.max(0, room.authorOpen - 1),
      authorHigh: Math.max(0, room.authorHigh - (task.priority === "YUQORI" ? 1 : 0)),
      kritikOpen: Math.max(0, room.kritikOpen - (task.priority === "KRITIK" ? 1 : 0)),
    };
    const refusal = priorityRefusal(priority, without);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 409 });
  }

  const note = str(body.note, 1000);
  const deadlineMoved = deadline !== task.deadline;
  const otherChanged =
    title !== task.title ||
    (description ?? null) !== (task.description ?? null) ||
    priority !== task.priority;
  if (!deadlineMoved && !otherChanged)
    return NextResponse.json({ ok: true, changed: false });

  const stamp = now();
  const events = await tx(async (q) => {
    await q.run(
      "UPDATE tasks SET title = ?, description = ?, deadline = ?, priority = ? WHERE id = ?",
      title,
      description,
      deadline,
      priority,
      taskId,
    );
    const written: number[] = [];
    if (deadlineMoved) {
      written.push(
        await q.insert(
          `INSERT INTO task_events (task_id, user_id, action, comment, created_at, stage_position)
           VALUES (?,?,'MUDDAT_OZGARDI',?,?,?)`,
          taskId,
          user.id,
          `${task.deadline ?? "—"} → ${deadline}${note ? `\n${note}` : ""}`,
          stamp,
          task.current_stage,
        ),
      );
    }
    if (otherChanged) {
      written.push(
        await q.insert(
          `INSERT INTO task_events (task_id, user_id, action, comment, created_at, stage_position)
           VALUES (?,?,'TAHRIRLANDI',?,?,?)`,
          taskId,
          user.id,
          note,
          stamp,
          task.current_stage,
        ),
      );
    }
    return written;
  });

  void remember("task", taskId);
  publish(task.from_user_id, task.to_user_id, user.id);

  if (task.to_user_id !== user.id) {
    await notifyTaskEvent({
      userId: task.to_user_id,
      verb: "edited",
      task: { id: taskId, code: task.code, title },
      actorName: user.full_name,
      detail: [deadlineMoved ? `⏰ ${task.deadline ?? "—"} → ${deadline}` : null, note]
        .filter(Boolean)
        .join("\n"),
      eventId: events[0],
    });
  }

  return NextResponse.json({ ok: true, changed: true });
}
