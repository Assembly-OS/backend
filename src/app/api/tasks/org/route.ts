import { NextResponse } from "next/server";
import { currentUser } from "@/lib/session";
import { overseesWork } from "@/lib/oversight";
import { ORG_BUCKETS, orgTasks, workload, type OrgBucket } from "@/lib/queries";
import { DEPARTMENTS } from "@/lib/types";

/**
 * The whole Assembly's assignments, or everyone's load — for the chairman's
 * side and the management coordinator only. Everyone else is 403, whatever
 * the page in front of them shows or hides.
 *
 *   GET /api/tasks/org?department=GR&bucket=overdue&q=report&page=2
 *   GET /api/tasks/org?view=workload
 */
export async function GET(request: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "AUTH" }, { status: 401 });
  if (!overseesWork(user)) return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });

  const url = new URL(request.url);
  if (url.searchParams.get("view") === "workload")
    return NextResponse.json({ people: await workload() });

  const department = url.searchParams.get("department");
  const bucket = url.searchParams.get("bucket");
  const result = await orgTasks({
    department:
      department === "NONE" || (DEPARTMENTS as string[]).includes(department ?? "")
        ? department
        : null,
    bucket: (ORG_BUCKETS as readonly string[]).includes(bucket ?? "")
      ? (bucket as OrgBucket)
      : null,
    q: url.searchParams.get("q")?.slice(0, 100) ?? null,
    page: Number(url.searchParams.get("page")) || 1,
  });
  return NextResponse.json(result);
}
