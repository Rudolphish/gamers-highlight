import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/currentUser";
import { db } from "@/lib/db";
import { hasGroupPermission } from "@/lib/permissions";
import { NOTES_PER_GROUP, groupMemberNames, validateNoteBody } from "@/lib/groupNotes";

// audit-activity-log: 意図的に記録しない（付箋は覚え書き。最近の動き・カレンダーに出すと騒がしくなるため。2026-12-19 ユーザー判断）

// POST /api/groups/:id/notes … 付箋を貼る（グループのメンバーなら誰でも）。body: { body: "…<@ユーザーID>…" }
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const allowed = await hasGroupPermission(params.id, user.id, "VIEWER");
  if (!allowed) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const json = await req.json().catch(() => null);
  const names = await groupMemberNames(params.id);
  if (!names) return NextResponse.json({ error: "not found" }, { status: 404 });
  const parsed = validateNoteBody(json?.body, names);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const count = await db.groupNote.count({ where: { groupId: params.id } });
  if (count >= NOTES_PER_GROUP) {
    return NextResponse.json({ error: `貼れるのは${NOTES_PER_GROUP}枚までです。用が済んだものを剥がしてください` }, { status: 409 });
  }

  const note = await db.groupNote.create({
    data: {
      groupId: params.id,
      authorId: user.id,
      body: parsed.body,
      mentions: { create: parsed.mentions.map((userId) => ({ userId })) },
    },
    select: { id: true },
  });
  return NextResponse.json({ note }, { status: 201 });
}
