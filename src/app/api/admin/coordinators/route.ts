import { NextResponse } from "next/server";
import { hasAdminSession } from "@/lib/admin-auth";
import { setCoordinator } from "@/lib/staff-admin";
import { id as parseId } from "@/lib/validate";

/**
 * Appoints a member of staff as management coordinator, or stands one down.
 * Administration panel only — its own session, like every `/api/admin` route.
 *
 *   POST { userId, appoint: true }
 *   POST { userId, appoint: false, role: "BOLIM_RAHBARI" }
 *
 * See `setCoordinator` for what is refused and why.
 */
export async function POST(request: Request) {
  if (!(await hasAdminSession()))
    return NextResponse.json({ error: "AUTH" }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const userId = parseId(body.userId);
  if (!userId) return NextResponse.json({ error: "BAD_ID" }, { status: 400 });

  const { status, body: payload } = await setCoordinator(userId, body);
  return NextResponse.json(payload, { status });
}
