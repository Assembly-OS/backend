import { test, before, after } from "node:test";
import assert from "node:assert/strict";

/**
 * The management coordinator against a real Postgres: who she may assign to,
 * which assignments she may read, and the organisation-wide list and counters
 * behind her pages. Same guard as the other database tests: a scratch
 * database with 'test' in its name, named by TEST_DATABASE_URL.
 */

const DATABASE = process.env.TEST_DATABASE_URL ?? process.env.KNOWLEDGE_TEST_DATABASE_URL;
const skip = DATABASE ? false : "TEST_DATABASE_URL is not set";
if (DATABASE && !/test/.test(new URL(DATABASE).pathname))
  throw new Error("TEST_DATABASE_URL must name a database with 'test' in its name");

before(() => {
  process.env.DATABASE_URL = DATABASE;
  process.env.KNOWLEDGE_WORKER = "0";
  process.env.EMBEDDING_PROVIDER = "none";
  process.env.AUTH_SECRET = "x".repeat(40);
  process.env.CRM_ADMIN_LOGINS = "crd_assistant";
}, { skip });

after(async () => {
  const { pool } = await import("../src/lib/pg.ts");
  await pool().end();
}, { skip });

type User = import("../src/lib/types.ts").User;

async function lib() {
  return {
    pg: await import("../src/lib/pg.ts"),
    queries: await import("../src/lib/queries.ts"),
    visibility: await import("../src/lib/task-visibility.ts"),
  };
}

const people: Record<string, User> = {};
const taskIds: Record<string, number> = {};

test("fixture: the chairman, his assistant, the coordinator, two departments", { skip }, async () => {
  const L = await lib();
  await L.pg.migrate();
  await L.pg.run(
    `TRUNCATE task_stages, task_events, tasks, notifications, users, archive, audit_log
     RESTART IDENTITY CASCADE`,
  );
  const stamp = L.pg.now();
  const mk = async (login: string, role: string, department: string | null, manager: number | null) => {
    const id = await L.pg.insert(
      `INSERT INTO users (login, password_hash, full_name, role, department, manager_id, lang, is_active, created_at)
       VALUES (?, 'x', ?, ?, ?, ?, 'en', 1, ?)`,
      login, `CRD ${login.slice(4)}`, role, department, manager, stamp,
    );
    people[login.slice(4)] = (await L.pg.get<User>("SELECT * FROM users WHERE id = ?", id))!;
    return id;
  };
  const rais = await mk("crd_rais", "RAIS", null, null);
  await mk("crd_assistant", "BOLIM_RAHBARI", "GR", rais);
  await mk("crd_coord", "KOORDINATOR", "GR", rais);
  const grHead = await mk("crd_grhead", "BOLIM_RAHBARI", "GR", rais);
  const prHead = await mk("crd_prhead", "BOLIM_RAHBARI", "PR", rais);
  await mk("crd_grstaff", "ISHCHI", "GR", grHead);
  await mk("crd_prstaff", "ISHCHI", "PR", prHead);

  // Two assignments nobody on the chairman's side is party to.
  const task = async (key: string, from: User, to: User, status: string, deadline: string | null) => {
    taskIds[key] = await L.pg.insert(
      `INSERT INTO tasks (code, title, from_user_id, to_user_id, to_department, priority, status,
                          deadline, created_at, current_stage, stage_count, kind)
       VALUES (?, ?, ?, ?, ?, 'ORTA', ?, ?, ?, 1, 1, 'MUDDATLI')`,
      `T-${key}`, `Task ${key}`, from.id, to.id, to.department, status, deadline, stamp,
    );
    await L.pg.run(
      `INSERT INTO task_stages (task_id, position, to_user_id, status, created_at) VALUES (?, 1, ?, ?, ?)`,
      taskIds[key], to.id, status, stamp,
    );
  };
  await task("pr_late", people.prhead, people.prstaff, "BAJARILMOQDA", "2020-01-01");
  await task("gr_done", people.grhead, people.grstaff, "BAJARILDI", "2099-01-01");
  await task("coord_review", people.coord, people.prhead, "TEKSHIRUVDA", "2099-01-01");
});

test("the coordinator may assign to anyone who takes work, as the assistant may", { skip }, async () => {
  const { queries } = await lib();
  const ids = async (who: User) => (await queries.assignableUsers(who)).map((u) => u.id).sort();
  const coordinator = await ids(people.coord);
  assert.deepEqual(coordinator, await ids(people.assistant));
  assert.ok(coordinator.includes(people.prstaff.id), "reaches another department's staff");
  assert.ok(!coordinator.includes(people.rais.id), "never the chairman");
  // A rank-and-file employee still reaches only themselves.
  assert.deepEqual(await ids(people.grstaff), [people.grstaff.id]);
});

test("department heads may hand work to the coordinator", { skip }, async () => {
  const { queries } = await lib();
  const reach = (await queries.assignableUsers(people.prhead)).map((u) => u.id);
  assert.ok(reach.includes(people.coord.id));
});

test("the coordinator reads any assignment; an outsider to it does not", { skip }, async () => {
  const { visibility } = await lib();
  assert.equal(await visibility.canSeeTask(people.coord, taskIds.pr_late), true);
  assert.equal(await visibility.canSeeTask(people.assistant, taskIds.pr_late), true);
  assert.equal(await visibility.canSeeTask(people.grstaff, taskIds.pr_late), false);
});

test("the organisation's list filters by department and bucket", { skip }, async () => {
  const { queries } = await lib();
  const all = await queries.orgTasks({});
  assert.equal(all.total, 3);
  const late = await queries.orgTasks({ bucket: "overdue" });
  assert.deepEqual(late.rows.map((r) => r.code), ["T-pr_late"]);
  const gr = await queries.orgTasks({ department: "GR" });
  assert.deepEqual(gr.rows.map((r) => r.code), ["T-gr_done"]);
  const found = await queries.orgTasks({ q: "pr_late" });
  assert.equal(found.total, 1);
  // A % in the search is a character, not a wildcard.
  assert.equal((await queries.orgTasks({ q: "%" })).total, 0);
});

test("workload and the coordinator's desk count the same things", { skip }, async () => {
  const { queries } = await lib();
  const load = await queries.workload();
  const pr = load.find((row) => row.id === people.prstaff.id)!;
  assert.equal(pr.open, 1);
  assert.equal(pr.overdue, 1);
  const desk = await queries.deskCounts(people.coord.id);
  assert.equal(desk.created, 1);
  assert.equal(desk.pendingReview, 1);
  assert.equal(desk.overdue, 0);
});

test("a multi-department assignment reports how many copies are done", { skip }, async () => {
  const L = await lib();
  const stamp = L.pg.now();
  const groupId = await L.pg.insert(
    "INSERT INTO task_groups (title, from_user_id, created_at) VALUES ('Q1 plan', ?, ?)",
    people.coord.id, stamp,
  );
  for (const [to, status] of [[people.grhead, "BAJARILDI"], [people.prhead, "BAJARILMOQDA"]] as const)
    await L.pg.insert(
      `INSERT INTO tasks (code, title, from_user_id, to_user_id, to_department, priority, status,
                          deadline, created_at, current_stage, stage_count, kind, group_id)
       VALUES (?, 'Q1 plan', ?, ?, ?, 'ORTA', ?, '2099-01-01', ?, 1, 1, 'MUDDATLI', ?)`,
      `T-g${to.id}`, people.coord.id, to.id, to.department, status, stamp, groupId,
    );
  const [group] = await L.queries.taskGroups(people.coord.id);
  assert.equal(group.title, "Q1 plan");
  assert.equal(group.total, 2);
  assert.equal(group.done, 1);
  assert.deepEqual(group.members.map((m) => m.department), ["GR", "PR"]);
  // Another author's view does not include it; the Assembly-wide one does.
  assert.equal((await L.queries.taskGroups(people.grhead.id)).length, 0);
  assert.equal((await L.queries.taskGroups()).length, 1);
});
