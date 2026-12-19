import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/currentUser";
import { db } from "@/lib/db";
import { hasGroupPermission } from "@/lib/permissions";

// audit-activity-log: 意図的に記録しない（付箋は覚え書き。最近の動き・カレンダーに出すと騒がしくなるため。2026-12-19 ユーザー判断）

// POST /api/groups/:id/notes/:noteId/confirm … 自分宛ての付箋を「確認した」にする。**宛先の本人だけ**ができる
export async function POST(_req: Request, props: { params: Promise<{ id: string; noteId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const allowed = await hasGroupPermission(params.id, user.id, "VIEWER");
  if (!allowed) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  // 付箋がこのグループのもので、かつ自分が宛先に入っているときだけ。どちらでもなければ 404
  const { count } = await db.groupNoteMention.updateMany({
    where: { noteId: params.noteId, userId: user.id, note: { groupId: params.id } },
    data: { confirmedAt: new Date() },
  });
  if (count === 0) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
