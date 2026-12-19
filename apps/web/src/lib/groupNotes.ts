import { db } from "./db";
import { formatRelativeTime } from "./relative-time";

/**
 * グループ画面の「メモ」（付箋。2026-12-19 ユーザー判断）。
 *
 * 集まったメンバーで決めたこと（次に買う候補・次に集まる日時など）を、その場にいなかった人へ残す覚え書き。
 * 本文で「@名前」と書いた人が宛先になり、その人がグループ画面を開くと付箋が目立ち、「確認した」で戻る。
 *
 * **宛先は本文の中に `<@ユーザーID>` の形で埋めて保存する**（Discord のメンションと同じ形）。
 * 宛先の一覧（`GroupNoteMention`）は**保存のたびに本文から作り直す**ので、本文と宛先が食い違わない。
 * 名前ではなく ID なので、表示名を変えても同じ名前の人がいても宛先はずれない。
 * 画面では表示のたびに今の名前へ置き換え、書き換えるときは入力欄に「@名前」の形で戻す（`NotesEditor`）。
 *
 * **グループの中身のキャッシュ（`getGroupContent`）には載せず、ページが毎回読む。**
 * 書き込みは付箋のAPIだけなので無効化の経路を作らずに済み、「貼ったのに出ない」が起きない。
 */

/** 本文の上限（画面に出る文字で数える。`<@ID>` は「@名前」の長さで数える） */
export const NOTE_MAX_LENGTH = 200;
/** 1つのグループに貼れる枚数。剥がさずに溜まり続けると、ようすの先頭が付箋で埋まるため */
export const NOTES_PER_GROUP = 20;

const MENTION_TOKEN = /<@([A-Za-z0-9_-]{1,64})>/g;

/** 本文に埋まっている宛先の ID（重複なし・出てきた順） */
export function mentionedIds(body: string): string[] {
  return [...new Set([...body.matchAll(MENTION_TOKEN)].map((m) => m[1]))];
}

export type NoteSegment = { kind: "text"; text: string } | { kind: "mention"; userId: string; name: string };

/** 本文を「文字」と「宛先」に分ける。名前が分からない（グループを抜けた）人は「@メンバー」と出す */
export function splitNoteBody(body: string, names: Map<string, string>): NoteSegment[] {
  const out: NoteSegment[] = [];
  let last = 0;
  for (const m of body.matchAll(MENTION_TOKEN)) {
    if (m.index! > last) out.push({ kind: "text", text: body.slice(last, m.index) });
    out.push({ kind: "mention", userId: m[1], name: names.get(m[1]) ?? "メンバー" });
    last = m.index! + m[0].length;
  }
  if (last < body.length) out.push({ kind: "text", text: body.slice(last) });
  return out;
}

/** 画面に出る文字数（`<@ID>` を「@名前」として数える） */
export function displayLength(body: string, names: Map<string, string>): number {
  return splitNoteBody(body, names).reduce(
    (n, s) => n + [...(s.kind === "text" ? s.text : `@${s.name}`)].length,
    0
  );
}

/** グループのメンバー（オーナーを含む）の ID → 表示名 */
export async function groupMemberNames(groupId: string): Promise<Map<string, string> | null> {
  const group = await db.group.findUnique({
    where: { id: groupId },
    select: {
      owner: { select: { id: true, name: true, email: true } },
      members: { select: { user: { select: { id: true, name: true, email: true } } } },
    },
  });
  if (!group) return null;
  return new Map(
    [group.owner, ...group.members.map((m) => m.user)].map((u) => [u.id, u.name ?? u.email ?? "メンバー"])
  );
}

/**
 * 送られてきた本文を確かめる。宛先は**このグループのメンバー**でなければならない
 * （ID を手で書けば誰でも宛先にできてしまうため。他のグループの人の名前もこの経路で引ける）。
 */
export function validateNoteBody(
  raw: unknown,
  names: Map<string, string>
): { ok: true; body: string; mentions: string[] } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "本文がありません" };
  const body = raw.replace(/\r\n?/g, "\n").trim();
  if (!body) return { ok: false, error: "本文がありません" };
  const mentions = mentionedIds(body);
  if (mentions.some((id) => !names.has(id))) return { ok: false, error: "宛先にグループのメンバーではない人が含まれています" };
  if (displayLength(body, names) > NOTE_MAX_LENGTH) return { ok: false, error: `${NOTE_MAX_LENGTH}字までです` };
  return { ok: true, body, mentions };
}

export type GroupNoteView = {
  id: string;
  segments: NoteSegment[];
  /** 書き換えるときに入力欄へ入れる文字（宛先は「@名前」の形） */
  editText: string;
  /** 書き換えるときの宛先（入力欄の「@名前」を ID に戻すのに使う） */
  editMentions: { userId: string; name: string }[];
  authorName: string;
  /** 「3時間前」など。サーバーで作る（CLAUDE.md「クライアント部品の中で Date.now() から表示を作らない」） */
  timeLabel: string;
  edited: boolean;
  mentions: { userId: string; name: string; confirmed: boolean }[];
};

/** グループ画面に出す付箋（新しい順）。`names` はページが持っているメンバーの名前 */
export async function listGroupNotes(groupId: string, names: Map<string, string>): Promise<GroupNoteView[]> {
  const notes = await db.groupNote.findMany({
    where: { groupId },
    orderBy: { createdAt: "desc" },
    take: NOTES_PER_GROUP,
    select: {
      id: true,
      body: true,
      createdAt: true,
      editedById: true,
      author: { select: { id: true, name: true, email: true } },
      mentions: { select: { userId: true, confirmedAt: true } },
    },
  });
  return notes.map((n) => {
    const segments = splitNoteBody(n.body, names);
    const ids = mentionedIds(n.body);
    const confirmed = new Map(n.mentions.map((m) => [m.userId, m.confirmedAt !== null]));
    return {
      id: n.id,
      segments,
      editText: segments.map((s) => (s.kind === "text" ? s.text : `@${s.name}`)).join(""),
      editMentions: ids.filter((id) => names.has(id)).map((id) => ({ userId: id, name: names.get(id)! })),
      authorName: names.get(n.author.id) ?? n.author.name ?? n.author.email ?? "メンバー",
      timeLabel: formatRelativeTime(n.createdAt),
      edited: n.editedById !== null,
      mentions: ids.map((id) => ({ userId: id, name: names.get(id) ?? "メンバー", confirmed: confirmed.get(id) ?? false })),
    };
  });
}
