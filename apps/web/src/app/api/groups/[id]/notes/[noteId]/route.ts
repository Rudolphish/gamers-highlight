import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/currentUser";
import { db } from "@/lib/db";
import { hasGroupPermission } from "@/lib/permissions";
import { groupNoteRefs, validateNoteBody } from "@/lib/groupNotes";

// audit-activity-log: 意図的に記録しない（付箋は覚え書き。最近の動き・カレンダーに出すと騒がしくなるため。2026-12-19 ユーザー判断）

type Params = { params: Promise<{ id: string; noteId: string }> };

/**
 * 付箋がこのグループのものかを確かめる。**URL のグループと付箋のグループを必ず突き合わせる**
 * （自分のグループの権限で、他のグループの付箋の ID を書き換えられないように）。
 * 無いときも他のグループのものも同じ 404 にする（存在を伏せる）。
 */
async function findNote(groupId: string, noteId: string) {
  return db.groupNote.findFirst({ where: { id: noteId, groupId }, select: { id: true } });
}

// PATCH /api/groups/:id/notes/:noteId … 書き換える（メンバー全員ができる。2026-12-19 ユーザー判断）
export async function PATCH(req: Request, props: Params) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const allowed = await hasGroupPermission(params.id, user.id, "VIEWER");
  if (!allowed) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!(await findNote(params.id, params.noteId))) return NextResponse.json({ error: "not found" }, { status: 404 });

  const json = await req.json().catch(() => null);
  const refs = await groupNoteRefs(params.id, json?.body);
  if (!refs) return NextResponse.json({ error: "not found" }, { status: 404 });
  const parsed = validateNoteBody(json?.body, refs);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // 宛先は本文から作り直す。**残った人の「確認した」は消さない**（誤字を直しただけで確認がやり直しにならないように）。
  // 新しく宛先に入った人は未確認から始まる
  await db.$transaction([
    db.groupNoteMention.deleteMany({ where: { noteId: params.noteId, userId: { notIn: parsed.mentions } } }),
    db.groupNoteMention.createMany({
      data: parsed.mentions.map((userId) => ({ noteId: params.noteId, userId })),
      skipDuplicates: true,
    }),
    db.groupNote.update({ where: { id: params.noteId }, data: { body: parsed.body, editedById: user.id } }),
  ]);
  return NextResponse.json({ ok: true });
}

// DELETE /api/groups/:id/notes/:noteId … 剥がす（メンバー全員ができる）
export async function DELETE(_req: Request, props: Params) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const allowed = await hasGroupPermission(params.id, user.id, "VIEWER");
  if (!allowed) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!(await findNote(params.id, params.noteId))) return NextResponse.json({ error: "not found" }, { status: 404 });

  await db.groupNote.delete({ where: { id: params.noteId } });
  return NextResponse.json({ ok: true });
}
