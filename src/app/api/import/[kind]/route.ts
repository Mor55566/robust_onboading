import { NextResponse, type NextRequest } from "next/server";
import { importMissionHistoryAction, importTasksAction } from "@/app/actions/super-admin";
import { getSession } from "@/lib/auth";

/**
 * The heavy imports go through here rather than being called as server actions:
 * Next.js sends a client's server actions one at a time, so batches "in
 * parallel" would still queue. Plain requests really do run side by side.
 */
export const maxDuration = 300;

const IMPORTS = {
  tasks: importTasksAction,
  "mission-history": importMissionHistoryAction,
};

/** Server actions check the origin themselves; a route handler has to. */
function isSameOrigin(request: NextRequest) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  return origin !== null && URL.canParse(origin) && new URL(origin).host === host;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ kind: string }> },
) {
  const { kind } = await params;
  if (!Object.hasOwn(IMPORTS, kind)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // The actions redirect a signed-out user, which a fetch can't follow usefully.
  // Their own role check still applies.
  if (!(await getSession())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { complexId, rows } = await request.json();
  const run = IMPORTS[kind as keyof typeof IMPORTS] as (
    complexId: string,
    rows: unknown[],
  ) => Promise<unknown>;
  return NextResponse.json(await run(complexId, rows));
}
