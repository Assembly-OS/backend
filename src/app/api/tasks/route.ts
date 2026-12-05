import { NextResponse } from "next/server";
import { get, now, tx } from "@/lib/pg";
import { currentUser } from "@/lib/session";
import { publish } from "@/lib/events";
import { notifyBot, tg } from "@/lib/notify-bot";
import { check, recordFailure } from "@/lib/rate-limit";
import { assignableUsers } from "@/lib/queries";
import { priorityRefusal, priorityRoom } from "@/lib/priority-limits";
import { attach, projectRights } from "@/lib/project-visibility";
import { id, oneOf, str } from "@/lib/validate";
import {
  PRIORITIES,
  REPORT_RHYTHMS,
  TASK_KINDS,
  TASK_SCOPES,
  isManager,
  type User,
} from "@/lib/types";
import { remember } from "@/lib/knowledge/sources";

/** Eight people is already an unusual chain; past that it is a process, not a
 *  task, and the form would be unreadable on a 360px screen. */
const MAX_STAGES = 8;

interface StageInput {
  toUserId: number;
  instruction: string | null;
  /** The next person checks this stage, instead of the author. */
  reviewNext: boolean;
}

/**
 * Normalise the chain the form sent.
 *
 * A plain assignment is a chain of one — there is no "no chain" branch here or
 * anywhere else, which is the whole reason the migration backfilled a stage
 * row for every task that already existed.
 */
function readChain(
  body: Record<string, unknown>,
  toUserId: number | null,
): StageInput[] | null {
  const raw = body.stages;
  if (!Array.isArray(raw) || raw.length === 0) {
    return toUserId ? [{ toUserId, instruction: null, reviewNext: false }] : null;
  }

  const chain: StageInput[] = [];
  for (const entry of raw) {
    const step = entry as Record<string, unknown>;
    const stageUser = id(step.toUserId);
    if (!stageUser) return null;
    chain.push({
      toUserId: stageUser,
      instruction: str(step.instruction, 2000),
      reviewNext: step.reviewNext === true,
    });
  }
  return chain;
}

/** Copies one author may fan out within the window (see the POST). */
const FANOUT_LIMIT = 40;
const FANOUT_WINDOW_MS = 10 * 60 * 1000;

/** Most recipients one request may fan out to: every department head and then
 *  some, without turning a typo into a hundred assignments. */
const MAX_RECIPIENTS = 20;

/**
 * `toUserIds`, when the form sent more than one person. `null` when it did
 * not (one recipient, or a chain); `"BAD"` when the list is malformed.
 */
function readRecipients(body: Record<string, unknown>): number[] | null | "BAD" {
  const raw = body.toUserIds;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return "BAD";
  const ids = raw.map((value) => id(value));
  if (ids.some((value) => value === null)) return "BAD";
  const unique = [...new Set(ids as number[])];
  if (unique.length === 0 || unique.length > MAX_RECIPIENTS) return "BAD";
  return unique.length === 1 ? null : unique;
}

export async function POST(request: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "AUTH" }, { status: 401 });

  const body = (await request.json()) as Record<string, unknown>;

  const title = str(body.title, 200);
  // Several recipients — "the same task to GR, FR and PR" — is several
  // independent assignments, one each, so every department accepts, works and
  // is reviewed on its own and the counters stay one-task-one-holder.
  const many = readRecipients(body);
  if (many === "BAD") return NextResponse.json({ error: "REQUIRED" }, { status: 400 });
  if (many && Array.isArray(body.stages) && body.stages.length > 0)
    return NextResponse.json({ error: "CHAIN_AND_MANY" }, { status: 400 });
  const chains: StageInput[][] | null = many
    ? many.map((toUserId) => [{ toUserId, instruction: null, reviewNext: false }])
    : (() => {
        const one = readChain(body, id(body.toUserId));
        return one ? [one] : null;
      })();
  if (!title || !chains) {
    return NextResponse.json({ error: "REQUIRED" }, { status: 400 });
  }
  if (chains[0].length > MAX_STAGES) {
    return NextResponse.json({ error: "TOO_MANY_STAGES" }, { status: 400 });
  }

  // Two turns in a row for the same person is a no-op that would still cost
  // them an accept and an approve. Non-adjacent repeats are fine: A → B → A is
  // an ordinary rework loop.
  const only = chains[0];
  for (let i = 1; i < only.length; i++) {
    if (only[i].toUserId === only[i - 1].toUserId) {
      return NextResponse.json({ error: "ADJACENT_DUPLICATE" }, { status: 400 });
    }
  }

  // The assignment graph is enforced server-side, not just hidden in the form —
  // and for EVERY person in the chain, or a chain becomes a way to hand work to
  // somebody the author may not hand work to.
  const allowed = new Set(
    (await assignableUsers(user)).map((candidate) => candidate.id),
  );
  if (chains.some((one) => one.some((stage) => !allowed.has(stage.toUserId)))) {
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
  }

  const priority = oneOf(body.priority, PRIORITIES, "ORTA");
  // TZ 3.5: the same rule the form uses to disable the options — counted for
  // every assignment this request creates, not just the first.
  const room = await priorityRoom(user.id);
  for (let i = 0; i < chains.length; i++) {
    const refusal = priorityRefusal(priority, room);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 409 });
    room.authorOpen += 1;
    if (priority === "YUQORI") room.authorHigh += 1;
    if (priority === "KRITIK") room.kritikOpen += 1;
  }
  // Weekly unless the author says otherwise: most assignments are errands,
  // and defaulting the other way would file every one of them under long work.
  const scope = oneOf(body.scope, TASK_SCOPES, "HAFTALIK");
  const description = str(body.description, 4000);
  const typedDeadline = str(body.deadline, 20);
  const loyihaId = body.loyihaId == null ? null : id(body.loyihaId);
  // Work may only be filed under a project its author can see (TZ 4.2) —
  // otherwise an id would attach people to a project nobody showed them.
  if (loyihaId !== null && !(await projectRights(user, loyihaId)))
    return NextResponse.json({ error: "BAD_PROJECT" }, { status: 400 });

  // TZ block 3.1. A caller that does not send a kind — an older client, an
  // integration — gets the one its deadline implies, so nothing that worked
  // yesterday starts failing today.
  const kind = oneOf(body.kind, TASK_KINDS, typedDeadline ? "MUDDATLI" : "MUDDATSIZ");
  if (kind === "MUDDATLI" && !typedDeadline) {
    return NextResponse.json({ error: "DEADLINE_REQUIRED" }, { status: 400 });
  }
  // Open-ended work carries no deadline at all: a date typed into the form
  // before the author switched kind is dropped, not kept as a false one.
  const deadline = kind === "MUDDATLI" ? typedDeadline : null;
  const reportRhythm =
    kind === "MUDDATSIZ" ? oneOf(body.reportRhythm, REPORT_RHYTHMS, "WEEKLY") : null;
  const rawTarget =
    body.targetValue === null || body.targetValue === undefined || body.targetValue === ""
      ? null
      : Number(String(body.targetValue).replace(",", "."));
  const targetValue =
    kind === "MUDDATSIZ" && rawTarget !== null && Number.isFinite(rawTarget) && rawTarget > 0
      ? rawTarget
      : null;
  const targetUnit = targetValue !== null ? str(body.targetUnit, 40) : null;

  // Delegated review: the author may name who checks the result instead of
  // themselves — another head, the coordinator. It is the author's own
  // decision, per task; nobody gains the right to approve work in general.
  const reviewerId = body.reviewerId == null || body.reviewerId === "" ? null : id(body.reviewerId);
  let delegate: number | null = null;
  if (reviewerId !== null && reviewerId !== user.id) {
    const reviewer = await get<User>(
      "SELECT * FROM users WHERE id = ? AND is_active = 1",
      reviewerId,
    );
    if (!reviewer || !isManager(reviewer.role))
      return NextResponse.json({ error: "BAD_REVIEWER" }, { status: 400 });
    // Nobody checks their own work: not the person holding the last turn,
    // nor any of the recipients of a fan-out.
    if (chains.some((one) => one[one.length - 1].toUserId === reviewerId))
      return NextResponse.json({ error: "SELF_REVIEW" }, { status: 400 });
    delegate = reviewerId;
  }

  // A fan-out is the one request that turns into many messages. Bounded per
  // author: 40 copies in ten minutes is a busy morning, not a flood.
  const fanKey = `task-fanout:${user.id}`;
  if (chains.length > 1) {
    const budget = check(fanKey, FANOUT_LIMIT, FANOUT_WINDOW_MS);
    if (budget.remaining < chains.length)
      return NextResponse.json(
        { error: "RATE_LIMITED", retryAfter: budget.retryAfter },
        { status: 429 },
      );
  }

  // `reviewNext` on the last stage is ignored — there is no next person — and
  // the last stage is where a delegated reviewer sits instead of the author.
  const reviewerOf = (stages: StageInput[], index: number) =>
    stages[index].reviewNext && index + 1 < stages.length
      ? stages[index + 1].toUserId
      : index === stages.length - 1
        ? delegate
        : null;

  const assignees = new Map<number, User>();
  for (const chain of chains) {
    const person = await get<User>("SELECT * FROM users WHERE id = ?", chain[0].toUserId);
    assignees.set(chain[0].toUserId, person!);
  }

  const stamp = now();
  // One transaction for the whole request: a group with half its copies, or a
  // task whose stages did not land, is worse than a clean refusal.
  const created = await tx(async (q) => {
    const groupId =
      chains.length > 1
        ? await q.insert(
            "INSERT INTO task_groups (title, from_user_id, created_at) VALUES (?,?,?)",
            title,
            user.id,
            stamp,
          )
        : null;

    const out: { id: number; code: string; chain: StageInput[] }[] = [];
    for (const chain of chains) {
      const first = chain[0];
      const assignee = assignees.get(first.toUserId)!;
      const seq =
        Number((await q.get<{ c: number }>("SELECT COUNT(*) AS c FROM tasks"))?.c ?? 0) + 1;
      const code = `T-${String(seq).padStart(4, "0")}`;

      // RETURNING, not a read-back by code: `code` comes from a row count, so two
      // concurrent creates can share one, and the read-back could then find either.
      const newId = await q.insert(
        `INSERT INTO tasks (code, title, description, from_user_id, to_user_id, to_department,
                            priority, status, deadline, loyiha_id, uyushma_id, scope, created_at,
                            current_stage, stage_count, reviewer_user_id,
                            kind, report_rhythm, target_value, target_unit, group_id)
         VALUES (?,?,?,?,?,?,?,'YANGI',?,?,?,?,?,1,?,?,?,?,?,?,?)`,
        code,
        title,
        description,
        user.id,
        first.toUserId,
        assignee.department,
        priority,
        deadline,
        loyihaId,
        assignee.uyushma_id ?? null,
        scope,
        stamp,
        chain.length,
        reviewerOf(chain, 0),
        kind,
        reportRhythm,
        targetValue,
        targetUnit,
        groupId,
      );

      for (let i = 0; i < chain.length; i++) {
        await q.run(
          `INSERT INTO task_stages (task_id, position, to_user_id, reviewer_user_id,
                                    instruction, status, created_at)
           VALUES (?,?,?,?,?,?,?)`,
          newId,
          i + 1,
          chain[i].toUserId,
          reviewerOf(chain, i),
          chain[i].instruction,
          i === 0 ? "YANGI" : "KUTMOQDA",
          stamp,
        );
      }

      await q.run(
        "INSERT INTO task_events (task_id, user_id, action, comment, created_at, stage_position) VALUES (?,?,'YARATILDI',NULL,?,1)",
        newId,
        user.id,
        stamp,
      );
      out.push({ id: newId, code, chain });
    }
    return out;
  });

  if (chains.length > 1) for (let i = 0; i < chains.length; i++) recordFailure(fanKey);

  // Everything below runs only once the whole request has landed.
  for (const { id: taskId, code, chain } of created) {
    // Into the organisational memory, read in the background.
    void remember("task", taskId);

    // Work on a project attaches whoever it passes through, so they can open the
    // project it belongs to (TZ 4.2).
    if (loyihaId !== null)
      for (const stage of chain) await attach(loyihaId, stage.toUserId, user.id);

    // The first assignee's inbox and counters, and everybody else's "coming to
    // you" list, refresh at once.
    publish(user.id, ...chain.map((stage) => stage.toUserId));

    // If the assignee linked Telegram (via the bot's /link), ping them there too.
    // Only the first person: the others get their bell when their turn actually
    // arrives, because three messages at once would read as three assignments.
    notifyBot(
      chain[0].toUserId,
      tg`🔔 <b>Yangi topshiriq</b> ${code}\n${title}` + (deadline ? tg`\n⏰ ${deadline}` : ""),
    );
  }

  return NextResponse.json({
    ok: true,
    id: created[0].id,
    code: created[0].code,
    stages: chains[0].length,
    created: created.map(({ id: taskId, code }) => ({ id: taskId, code })),
  });
}
