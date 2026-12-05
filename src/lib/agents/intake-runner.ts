import { all, get, insert, now, run } from "@/lib/pg";
import { matchCompany } from "../meeting-fields";
import { isStage } from "../crm-stages";
import { PHASES, type Phase } from "../project-passport";
import { projectScope, type Viewer } from "../project-visibility";
import type { RecordPayload } from "./records";
import { autoApprovable } from "../signal-rules";
import { aiSettings } from "../settings";
import { clip, notifyBot, tg } from "@/lib/notify-bot";
import { assignableUsers } from "@/lib/queries";
import { projectOptions } from "@/lib/project-visibility";
import { createAssignment } from "@/lib/assignments";
import type { User } from "@/lib/types";
import {
  agentById,
  needsApproval,
  type ActionVerb,
  type AgentSpec,
} from "./registry";
import {
  analyzeDocument,
  analyzeMeeting,
  pick,
  type Candidate,
  type DraftTask,
  type MeetingAnalysis,
  type IntakeContext,
  type RecordDrafts,
} from "./intake";
import { recallMemory, rememberFacts } from "./live";
import { recordPartners } from "./partners";
import { isConfigured } from "./claude";
import { suggestMeetingFields } from "./prefill";
import type { ExtractedSource } from "./extract";
import { today } from "@/lib/crm";
import { storeSuggestion } from "@/lib/meetings";
import { resolveSuggestion, type MeetingSuggestion } from "@/lib/meeting-fields";

/**
 * Runs the two submission-driven agents and files what they produce.
 *
 * The trust boundary is here rather than in the model call. Whatever the model
 * returns is filtered against two things the model does not control: the set of
 * people this particular submitter is allowed to assign work to, and the
 * agent's declared action scope. A draft naming someone outside that set is
 * dropped with a reason, not quietly reassigned — a wrong owner on a real
 * assignment is worse than a missing one.
 *
 * Once a draft clears that filter it is carried out immediately: the assignment
 * is created and the owner gets his Telegram ping in the same request that
 * uploaded the document. The approval queue is still here and still works — it
 * is what a draft falls back to when execution fails — but it is no longer on
 * the path between a submitted order and the people who have to act on it.
 */

/**
 * Off switch for the automatic distribution, without a code change: set
 * `AI_AUTO_ASSIGN=0` and every extracted assignment goes back to waiting for
 * a human. The registry still decides *which* verbs are eligible.
 */
const AUTO_ENABLED = process.env.AI_AUTO_ASSIGN !== "0";

function runsImmediately(agent: AgentSpec, action: ActionVerb): boolean {
  return AUTO_ENABLED && !needsApproval(agent, action);
}

/** Marks a proposal as carried out, with what it produced. */
async function markExecuted(
  proposalId: number,
  result: string,
): Promise<void> {
  await run(
    `UPDATE agent_proposals
        SET status = 'executed', decided_by = 'avto', decided_at = ?, result = ?
      WHERE id = ?`,
    now(),
    result.slice(0, 200),
    proposalId,
  );
}

export interface IntakeResult {
  runId: number;
  status: "ok" | "blocked";
  detail?: string;
  /** Assignments created outright. */
  created: number;
  /** Assignments filed but still awaiting a person (execution failed). */
  drafts: number;
  dropped: number;
  summary?: string;
  keyPoints?: string[];
  /** Facts filed into the platform's memory by this run. */
  remembered?: number;
  /** Companies this meeting touched, and suggestions raised for them. */
  partners?: number;
  ideas?: number;
}

/** People this submitter may hand work to, in the shape the model is shown. */
async function candidatesFor(user: User): Promise<Candidate[]> {
  return (await assignableUsers(user)).map((person) => ({
    login: person.login,
    full_name: person.full_name,
    role: person.role,
    department: person.department,
    position: person.position,
  }));
}

/**
 * Proposes a meeting's fields from its transcript, checked against the rows
 * that exist — block 1.1 of the rebuild TZ, "the AI fills the fields, as a
 * suggestion". Returns the suggestion; writes nothing to the meeting.
 *
 * The run is logged like every other agent run, so what the form's button
 * costs is on the same page as what the analysis costs. Null when no model is
 * configured (and then nothing is logged: nothing ran) or when it gave nothing
 * usable.
 */
export async function prefillMeeting(
  owner: User,
  source: { meetingId: number | null; title: string; transcript: string; lang: string },
): Promise<MeetingSuggestion | null> {
  if (!isConfigured() || source.transcript.trim().length < 40) return null;
  const started = Date.now();
  const agent = agentById("meeting")!;

  const [staff, assignable, projects, companies] = await Promise.all([
    all<{ id: number; login: string; full_name: string; position: string | null }>(
      "SELECT id, login, full_name, position FROM users WHERE is_active = 1 ORDER BY full_name",
    ),
    assignableUsers(owner),
    // Only the projects the author can see (TZ 4.2): the model cannot suggest
    // linking what the form would not let them pick.
    projectOptions(owner).then((rows) => rows.slice(0, 300)),
    // Most recently in contact first. The model is shown the first few
    // hundred, to spell a name the way it was filed; every company is still
    // matched by name afterwards.
    all<{ id: number; name: string }>(
      "SELECT id, name FROM partners ORDER BY last_contact_at DESC NULLS LAST, name",
    ),
  ]);

  const day = today();
  const prefill = await suggestMeetingFields({
    title: source.title,
    transcript: source.transcript,
    lang: source.lang,
    writeIn: owner.lang ?? "uz",
    today: day,
    staff,
    projects,
    companies: companies.slice(0, 400).map((company) => company.name),
  });

  await writeRun({
    agent: agent.id,
    owner,
    sourceKind: "prefill",
    sourceRef: source.meetingId ? String(source.meetingId) : "form",
    status: prefill ? "ok" : "blocked",
    detail: prefill ? undefined : "AI maydonlarni taklif qila olmadi",
    contextRows: staff.length + projects.length + companies.length,
    tokensIn: prefill?.tokensIn,
    tokensOut: prefill?.tokensOut,
    durationMs: Date.now() - started,
    usedModel: prefill?.model,
  });
  if (!prefill) return null;

  return resolveSuggestion(prefill.answer, {
    staff,
    responsibles: assignable.map((person) => person.id),
    projects,
    companies,
    today: day,
  });
}

async function writeRun(fields: {
  agent: string;
  owner: User;
  sourceKind: string;
  sourceRef: string;
  status: "ok" | "blocked";
  detail?: string;
  contextRows?: number;
  proposals?: number;
  tokensIn?: number;
  tokensOut?: number;
  durationMs?: number;
  usedModel?: string;
}): Promise<number> {
  // RETURNING, not a following SELECT MAX(id): that id is only this run's
  // while a single process writes, and the move to a server ends that.
  return await insert(
    `INSERT INTO agent_runs
       (agent, trigger, actor, status, detail, context_rows, proposals,
        tokens_in, tokens_out, duration_ms, used_model,
        owner_user_id, source_kind, source_ref, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    fields.agent,
    "event",
    fields.owner.login,
    fields.status,
    fields.detail ?? null,
    fields.contextRows ?? 0,
    fields.proposals ?? 0,
    fields.tokensIn ?? 0,
    fields.tokensOut ?? 0,
    fields.durationMs ?? 0,
    fields.usedModel ?? null,
    fields.owner.id,
    fields.sourceKind,
    fields.sourceRef,
    now(),
  );
}

/**
 * Who checks a drafted assignment before it becomes one.
 *
 * The head of the department the work lands in — the person who knows whether
 * the model read the document right, whether that colleague is the correct
 * owner, and whether the deadline is achievable. Falling back to the submitter
 * when a department has no head is deliberate: a proposal routed to nobody is
 * a proposal nobody acts on.
 */
async function reviewerFor(assigneeId: number, owner: User): Promise<number> {
  const assignee = await get<{ department: string | null; id: number }>(
    "SELECT id, department FROM users WHERE id = ?",
    assigneeId,
  );
  if (assignee?.department) {
    const head = await get<{ id: number }>(
      `SELECT id FROM users
        WHERE is_active = 1 AND role = 'BOLIM_RAHBARI' AND department = ?
        ORDER BY id LIMIT 1`,
      assignee.department,
    );
    if (head) return head.id;
  }
  return owner.id;
}

/**
 * Files one extracted task and, when the agent is allowed to, creates it.
 *
 *  - `dropped`  — the model named somebody this submitter may not assign to.
 *  - `created`  — the assignment exists and its owner has been notified.
 *  - `queued`   — filed, but execution failed or auto-assign is off; a human
 *                 finishes it from the approval queue.
 *
 * The proposal row is written first either way, so a task can never exist
 * without the record of which run produced it.
 */
/** How loud a draft is: urgent work is P2, the rest P3. */
function severityFor(draft: DraftTask): string {
  return draft.priority === "KRITIK" || draft.priority === "YUQORI" ? "P2" : "P3";
}

async function fileDraft(
  runId: number,
  agent: AgentSpec,
  owner: User,
  draft: DraftTask,
  allowed: Map<string, Candidate>,
): Promise<"created" | "queued" | "dropped"> {
  const target = allowed.get(draft.assignee?.trim().toLowerCase() ?? "");
  if (!target) return "dropped";

  const assignee = await get<{ id: number }>(
    "SELECT id FROM users WHERE login = ? AND is_active = 1",
    target.login,
  );
  if (!assignee) return "dropped";

  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(draft.deadline)
    ? draft.deadline
    : null;

  const proposalId = await insert(
    `INSERT INTO agent_proposals
       (run_id, agent, action, title, body, severity, subject_kind, subject_id,
        payload, status, owner_user_id, reviewer_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    runId,
    agent.id,
    "suggest_task",
    draft.title.slice(0, 200),
    `${draft.description}\n\nMas'ul: ${target.full_name} (@${target.login})` +
      `${deadline ? `\nMuddat: ${deadline}` : ""}` +
      `\nMuhimlik: ${draft.priority}\n\nAsos: ${draft.rationale}`,
    severityFor(draft),
    "user",
    assignee.id,
    JSON.stringify({
      toUserId: assignee.id,
      title: draft.title.slice(0, 200),
      description: draft.description,
      priority: draft.priority,
      deadline,
    }),
    "pending",
    owner.id,
    await reviewerFor(assignee.id, owner),
    now(),
  );

  if (!runsImmediately(agent, "suggest_task")) {
    // TZ 7.1: a low-risk draft turns into the assignment on its own when the
    // chairman's side has switched that on. Off by default; the severity
    // limit is theirs too. The decision goes through the same gate a person
    // uses, so the priority limits and the audit row are the same.
    if (autoApprovable(severityFor(draft), await aiSettings())) {
      const { decideProposal } = await import("./orchestrator");
      const outcome = await decideProposal(proposalId, "approve", "auto");
      return outcome.ok ? "created" : "queued";
    }
    return "queued";
  }

  try {
    const code = await createTaskFromProposal(owner.id, {
      toUserId: assignee.id,
      title: draft.title.slice(0, 200),
      description: draft.description,
      priority: draft.priority,
      deadline,
    });
    await markExecuted(proposalId, `topshiriq yaratildi: ${code}`);
    return "created";
  } catch {
    // The assignment graph refused it, or the row would not write. The
    // proposal stays `pending` rather than disappearing — one that needs a
    // person is better than one that is silently lost.
    return "queued";
  }
}


/* ------------------------------------------------------------------ */
/* Record drafts (TZ 7.2)                                              */
/* ------------------------------------------------------------------ */

/** The base the model is shown, so its drafts name what exists. */
export async function intakeContext(owner: Viewer): Promise<IntakeContext> {
  const scope = projectScope(owner);
  return {
    companies: await all<{ id: number; name: string; stage: string }>(
      "SELECT id, name, stage FROM partners ORDER BY name LIMIT 300",
    ),
    projects: await all<{ id: number; code: string; name: string; phase: string | null }>(
      `SELECT l.id, l.code, l.name, l.phase FROM loyihalar l WHERE ${scope.sql} ORDER BY l.code LIMIT 150`,
      ...scope.params,
    ),
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateOr = (value: string | undefined) => (value && DATE.test(value) ? value : null);
const textOr = (value: string | undefined, max: number) => (value?.trim() ? value.trim().slice(0, max) : null);

/** A project named by code, or by name when the code is not in the list. */
function matchProject(named: string, projects: IntakeContext["projects"]): number | null {
  const key = named.trim().toLowerCase();
  if (!key) return null;
  const byCode = projects.find((p) => p.code.toLowerCase() === key);
  if (byCode) return byCode.id;
  const byName = projects.filter((p) => p.name.toLowerCase() === key || key.includes(p.name.toLowerCase()));
  return byName.length === 1 ? byName[0].id : null;
}

/**
 * Files what a document or meeting carried besides tasks: an agreement's
 * card, a company not yet in the base, a stage move, a phase a report
 * claims. Each is a proposal the submitter confirms — the TZ's rule that
 * the result is a proposal, never an automatic record. A stage or phase
 * naming nothing the base holds is dropped: there is nothing to move.
 */
export async function fileRecordDrafts(
  runId: number,
  agent: AgentSpec,
  owner: User,
  drafts: Partial<RecordDrafts>,
  context: IntakeContext,
  candidates: Candidate[],
  meetingId: number | null = null,
): Promise<{ queued: number; dropped: number }> {
  let queued = 0;
  let dropped = 0;
  const logins = new Map(candidates.map((c) => [c.login.toLowerCase(), c.login]));
  const file = async (
    title: string,
    body: string,
    severity: string,
    subject: { kind: string; id: number } | null,
    payload: RecordPayload,
  ) => {
    await insert(
      `INSERT INTO agent_proposals
         (run_id, agent, action, title, body, severity, subject_kind, subject_id, payload, status, owner_user_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      runId,
      agent.id,
      "suggest_record",
      title.slice(0, 200),
      body,
      severity,
      subject?.kind ?? null,
      subject?.id ?? null,
      JSON.stringify(payload),
      "pending",
      owner.id,
      now(),
    );
    queued++;
  };

  for (const draft of drafts.kelishuvlar ?? []) {
    if (!draft.title?.trim()) {
      dropped++;
      continue;
    }
    const parties = (draft.parties ?? []).map((name) => name.trim()).filter(Boolean);
    const partyIds = parties
      .map((name) => matchCompany(name, context.companies))
      .filter((id): id is number => id !== null);
    const owners = await Promise.all(
      (draft.obligations ?? []).map(async (o) => {
        const login = logins.get(o.owner?.trim().toLowerCase() ?? "");
        const row = login ? await get<{ id: number }>("SELECT id FROM users WHERE login = ?", login) : null;
        return { description: o.description?.trim() ?? "", owner_user_id: row?.id ?? null, deadline: dateOr(o.deadline) };
      }),
    );
    await file(
      `Kelishuv: ${draft.title}`,
      `${draft.content ?? ""}\n\nTomonlar: ${parties.join(", ") || "—"}` +
        `${draft.amount ? `\nSumma: ${draft.amount} ${draft.currency ?? ""}` : ""}` +
        `${draft.signed_on ? `\nImzolangan: ${draft.signed_on}` : ""}` +
        `${owners.length ? `\nMajburiyatlar: ${owners.length}` : ""}` +
        `\n\nAsos: ${draft.rationale ?? ""}`,
      "P2",
      partyIds[0] ? { kind: "company", id: partyIds[0] } : null,
      {
        kind: "kelishuv",
        title: draft.title.trim(),
        agreementKind: textOr(draft.kind, 20),
        content: textOr(draft.content, 8000),
        party_ids: [...new Set(partyIds)],
        parties,
        amount: Number.isFinite(draft.amount) && draft.amount > 0 ? draft.amount : null,
        currency: textOr(draft.currency, 3),
        signed_on: dateOr(draft.signed_on),
        valid_until: dateOr(draft.valid_until),
        loyiha_id: null,
        meeting_id: meetingId,
        obligations: owners.filter((o) => o.description),
      },
    );
  }

  for (const draft of drafts.companies ?? []) {
    const name = draft.name?.trim();
    if (!name || matchCompany(name, context.companies) !== null) {
      dropped++;
      continue;
    }
    await file(
      `Yangi kompaniya: ${name}`,
      `${draft.description ?? ""}\n${[draft.industry, draft.country, draft.city].filter(Boolean).join(" · ")}` +
        `${draft.head_name ? `\nRahbar: ${draft.head_name}${draft.head_position ? `, ${draft.head_position}` : ""}` : ""}` +
        `\n\nAsos: ${draft.rationale ?? ""}`,
      "P3",
      null,
      {
        kind: "company",
        name,
        industry: textOr(draft.industry, 120),
        description: textOr(draft.description, 2000),
        head_name: textOr(draft.head_name, 160),
        head_position: textOr(draft.head_position, 120),
        country: textOr(draft.country, 80),
        city: textOr(draft.city, 80),
        website: textOr(draft.website, 200),
      },
    );
  }

  for (const draft of drafts.stageUpdates ?? []) {
    const companyId = matchCompany(draft.company ?? "", context.companies);
    if (!companyId || !isStage(draft.stage)) {
      dropped++;
      continue;
    }
    const company = context.companies.find((c) => c.id === companyId)!;
    if (company.stage === draft.stage) {
      dropped++;
      continue;
    }
    await file(
      `Bosqich: ${company.name} → ${draft.stage}`,
      `${company.stage} → ${draft.stage}\n\nAsos: ${draft.rationale ?? ""}`,
      "P3",
      { kind: "company", id: companyId },
      { kind: "stage", company_id: companyId, stage: draft.stage, rationale: textOr(draft.rationale, 1000) },
    );
  }

  for (const draft of drafts.phaseUpdates ?? []) {
    const projectId = matchProject(draft.project ?? "", context.projects);
    if (!projectId || !PHASES.includes(draft.phase as Phase)) {
      dropped++;
      continue;
    }
    const project = context.projects.find((p) => p.id === projectId)!;
    if (project.phase === draft.phase) {
      dropped++;
      continue;
    }
    await file(
      `Loyiha fazasi: ${project.code} → ${draft.phase}`,
      `${project.name}: ${project.phase ?? "—"} → ${draft.phase}\n\nAsos: ${draft.rationale ?? ""}`,
      "P2",
      { kind: "project", id: projectId },
      { kind: "phase", project_id: projectId, phase: draft.phase, rationale: textOr(draft.rationale, 1000) },
    );
  }

  return { queued, dropped };
}

/**
 * A document in, draft assignments out — PDF, scan, photo, Word, Excel,
 * PowerPoint or plain text. Nothing is created until a human approves.
 */
export async function runDocumentIntake(
  owner: User,
  bytes: Buffer,
  source: ExtractedSource,
  fileName: string,
  fileKey: string,
): Promise<IntakeResult> {
  const started = Date.now();
  const agent = agentById("document")!;

  const candidates = await candidatesFor(owner);
  if (candidates.length === 0) {
    const runId = await writeRun({
      agent: agent.id,
      owner,
      sourceKind: source.kind,
      sourceRef: fileKey,
      status: "blocked",
      detail: "Sizga topshiriq taqsimlash huquqi berilmagan",
      durationMs: Date.now() - started,
    });
    return {
      runId,
      status: "blocked",
      detail: "Sizga topshiriq taqsimlash huquqi berilmagan",
      created: 0,
      drafts: 0,
      dropped: 0,
    };
  }

  const context = await intakeContext(owner);
  const analysis = await analyzeDocument(
    bytes,
    source,
    fileName,
    candidates,
    agent.tokenBudget,
    context,
  );
  if (!analysis) {
    const runId = await writeRun({
      agent: agent.id,
      owner,
      sourceKind: source.kind,
      sourceRef: fileKey,
      status: "blocked",
      detail: "AI tahlili amalga oshmadi (kalit yoki xizmat mavjud emas)",
      durationMs: Date.now() - started,
    });
    return {
      runId,
      status: "blocked",
      detail: "AI tahlili amalga oshmadi",
      created: 0,
      drafts: 0,
      dropped: 0,
    };
  }

  const allowed = new Map(
    candidates.map((person) => [person.login.toLowerCase(), person]),
  );
  const runId = await writeRun({
    agent: agent.id,
    owner,
    sourceKind: source.kind,
    sourceRef: fileKey,
    status: "ok",
    contextRows: candidates.length,
    proposals: analysis.tasks.length,
    tokensIn: analysis.tokensIn,
    tokensOut: analysis.tokensOut,
    durationMs: Date.now() - started,
    usedModel: analysis.model,
  });

  await run(
    `INSERT INTO agent_proposals
       (run_id, agent, action, title, body, severity, status, owner_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    runId,
    agent.id,
    "report",
    analysis.documentTitle.slice(0, 200) || fileName,
    analysis.summary,
    "P3",
    "auto",
    owner.id,
    now(),
  );

  let created = 0;
  let drafts = 0;
  let dropped = 0;
  for (const draft of analysis.tasks) {
    const outcome = await fileDraft(runId, agent, owner, draft, allowed);
    if (outcome === "created") created++;
    else if (outcome === "queued") drafts++;
    else dropped++;
  }

  const records = await fileRecordDrafts(runId, agent, owner, analysis, context, candidates);
  drafts += records.queued;

  const notes: string[] = [];
  if (created > 0) notes.push(`${created} ta topshiriq yaratildi`);
  if (records.queued > 0) notes.push(`${records.queued} ta yozuv taklifi (${analysis.kind})`);
  if (dropped > 0)
    notes.push(`${dropped} ta taklif noto'g'ri mas'ul tufayli rad etildi`);
  if (notes.length > 0) {
    await run(
      "UPDATE agent_runs SET detail = ? WHERE id = ?",
      notes.join("; "),
      runId,
    );
  }

  return {
    runId,
    status: "ok",
    created,
    drafts,
    dropped,
    summary: analysis.summary,
  };
}

/**
 * Who receives the meeting brief: the chairman, plus whoever runs his office.
 * `MEETING_BRIEF_LOGINS` overrides the default without a code change.
 */
/** The summary, key points and decisions as one readable block. */
function briefIn(analysis: MeetingAnalysis, lang: string): string {
  const points = analysis.keyPoints.map((item) => pick(item, lang)).filter(Boolean);
  const decisions = analysis.decisions.map((item) => pick(item, lang)).filter(Boolean);
  const labels =
    lang === "ru"
      ? { points: "Ключевые пункты", decisions: "Решения" }
      : lang === "en"
        ? { points: "Key points", decisions: "Decisions" }
        : { points: "Asosiy nuqtalar", decisions: "Qarorlar" };

  return (
    `${pick(analysis.summary, lang)}\n\n` +
    (points.length ? `${labels.points}:\n${points.map((p) => `• ${p}`).join("\n")}\n\n` : "") +
    (decisions.length ? `${labels.decisions}:\n${decisions.map((d) => `• ${d}`).join("\n")}` : "")
  );
}

async function briefRecipients(): Promise<
  { id: number; full_name: string; lang: string | null }[]
> {
  const extra = (process.env.MEETING_BRIEF_LOGINS ?? "muslimbek.komiljonov")
    .split(",")
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean);

  const marks = extra.map(() => "?").join(",") || "''";
  return await all<{ id: number; full_name: string; lang: string | null }>(
    `SELECT id, full_name, lang FROM users
      WHERE is_active = 1
        AND (role = 'RAIS' OR LOWER(login) IN (${marks}))`,
    ...extra,
  );
}

/** Transcript in; key points to the chairman's desk and draft assignments. */
export async function runMeetingIntake(
  owner: User,
  meetingId: number,
  title: string,
  transcript: string,
  lang = "uz-UZ",
): Promise<IntakeResult> {
  const started = Date.now();
  const agent = agentById("meeting")!;
  const candidates = await candidatesFor(owner);

  // The record's fields are proposed alongside the analysis, not after it:
  // the two read the same transcript and neither waits for the other.
  const [analysis, suggestion] = await Promise.all([
    analyzeMeeting(
      transcript,
      title,
      candidates,
      agent.tokenBudget,
      lang,
      // What earlier meetings left behind, so this one does not re-derive the
      // decisions they already reached.
      await recallMemory(),
    ),
    prefillMeeting(owner, { meetingId, title, transcript, lang }),
  ]);
  // Kept for review, never applied: the meeting page offers them to whoever
  // may edit it, and they become the record only when that person saves.
  if (suggestion) await storeSuggestion(meetingId, suggestion);

  if (!analysis) {
    const runId = await writeRun({
      agent: agent.id,
      owner,
      sourceKind: "transcript",
      sourceRef: String(meetingId),
      status: "blocked",
      detail: "AI tahlili amalga oshmadi (kalit yoki xizmat mavjud emas)",
      durationMs: Date.now() - started,
    });
    return {
      runId,
      status: "blocked",
      detail: "AI tahlili amalga oshmadi",
      created: 0,
      drafts: 0,
      dropped: 0,
    };
  }

  const runId = await writeRun({
    agent: agent.id,
    owner,
    sourceKind: "transcript",
    sourceRef: String(meetingId),
    status: "ok",
    contextRows: candidates.length,
    proposals: analysis.tasks.length,
    tokensIn: analysis.tokensIn,
    tokensOut: analysis.tokensOut,
    durationMs: Date.now() - started,
    usedModel: analysis.model,
  });

  // Written once per language, so the page can show whichever the reader is
  // using without a second model call — and so a conclusion survives even if
  // every task it produced is later rejected.
  for (const code of ["uz", "ru", "en"] as const) {
    await run(
      `INSERT INTO meeting_conclusions
         (meeting_id, lang, summary, key_points, decisions, created_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT (meeting_id, lang) DO UPDATE
          SET summary = EXCLUDED.summary,
              key_points = EXCLUDED.key_points,
              decisions = EXCLUDED.decisions,
              created_at = EXCLUDED.created_at`,
      meetingId,
      code,
      pick(analysis.summary, code),
      JSON.stringify(analysis.keyPoints.map((item) => pick(item, code))),
      JSON.stringify(analysis.decisions.map((item) => pick(item, code))),
      now(),
    );
  }

  const brief = briefIn(analysis, owner.lang ?? "uz");

  await run(
    `INSERT INTO agent_proposals
       (run_id, agent, action, title, body, severity, subject_kind, subject_id,
        status, owner_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    runId,
    agent.id,
    "report",
    title,
    brief.trim(),
    "P3",
    "meeting",
    meetingId,
    "auto",
    owner.id,
    now(),
  );

  // The brief goes to the chairman and his assistant as the meeting ends —
  // that is the whole point of recording it. The proposal row is still written
  // first, so the audit log shows what was sent and to whom.
  const sendNow = runsImmediately(agent, "notify");
  for (const recipient of await briefRecipients()) {
    // Each recipient reads the conclusion in the language they set for
    // themselves — the analysis already produced all three.
    const theirs = briefIn(analysis, recipient.lang ?? "uz");
    const proposalId = await insert(
      `INSERT INTO agent_proposals
         (run_id, agent, action, title, body, severity, subject_kind, subject_id,
          payload, status, owner_user_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      runId,
      agent.id,
      "notify",
      `Xulosa: ${title} → ${recipient.full_name}`,
      theirs.trim(),
      "P2",
      "user",
      recipient.id,
      JSON.stringify({ toUserId: recipient.id }),
      "pending",
      owner.id,
      now(),
    );
    if (!sendNow) continue;

    notifyBot(
      recipient.id,
      // Telegram rejects a message over 4096 characters outright, and a brief
      // that long has already failed at being a brief.
      clip(tg`🤖 <b>${title}</b>\n${theirs.trim()}`),
    );
    await markExecuted(proposalId, `xabar yuborildi: ${recipient.full_name}`);
  }

  // What this meeting should still be known for. Written before the tasks so
  // a failure to create one does not cost the record of why it existed.
  const remembered = await rememberFacts(meetingId, analysis.memory ?? []);
  // The agreement reached and the companies met, as drafts (TZ 7.2).
  await fileRecordDrafts(runId, agent, owner, analysis, await intakeContext(owner), candidates, meetingId);
  // Who this meeting was with, and what to put to them next.
  const partners = await recordPartners(meetingId, analysis.partners ?? []);

  const allowed = new Map(
    candidates.map((person) => [person.login.toLowerCase(), person]),
  );
  let created = 0;
  let drafts = 0;
  let dropped = 0;
  for (const draft of analysis.tasks) {
    const outcome = await fileDraft(runId, agent, owner, draft, allowed);
    if (outcome === "created") created++;
    else if (outcome === "queued") drafts++;
    else dropped++;
  }

  if (created > 0) {
    await run(
      "UPDATE agent_runs SET detail = ? WHERE id = ?",
      `${created} ta topshiriq yaratildi`,
      runId,
    );
  }

  return {
    runId,
    status: "ok",
    created,
    drafts,
    dropped,
    summary: pick(analysis.summary, owner.lang ?? "uz"),
    keyPoints: analysis.keyPoints.map((item) => pick(item, owner.lang ?? "uz")),
    remembered,
    partners: partners.companies,
    ideas: partners.ideas,
  };
}

/* ------------------------------------------------------------------ */
/* EXECUTION of an approved draft assignment                           */
/* ------------------------------------------------------------------ */

/**
 * Creates the real assignment behind an approved `suggest_task`, through the
 * same path a person's own form and a meeting's next step take. The note on
 * the creation event is what records that it began as an AI draft.
 */
export async function createTaskFromProposal(
  ownerId: number,
  payload: {
    toUserId: number;
    title: string;
    description?: string;
    priority?: string;
    deadline?: string | null;
  },
): Promise<string> {
  const { code } = await createAssignment(
    ownerId,
    payload,
    "AI taklifi asosida, tasdiqlangan",
  );
  return code;
}
