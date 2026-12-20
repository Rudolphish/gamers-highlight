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

/**
 * 本文に埋める印。宛先は `<@ユーザーID>`、ゲームは `<#g:グループのゲームID>`、ウィッシュリストの提案は `<#p:提案ID>`
 * （2026-12-20 から。「#」で選んだゲームを付箋からゲーム詳細へのリンクにする）
 */
const TOKEN = /<(@|#g:|#p:)([A-Za-z0-9_-]{1,64})>/g;

/** 印の中身を表示名へ置き換えるための表。**すべてそのグループのものだけを入れる**（よそのグループの名前を引かせない） */
export type NoteRefs = {
  /** メンバー（オーナーを含む）の ID → 表示名 */
  names: Map<string, string>;
  /** グループのゲームの ID → タイトル */
  games: Map<string, string>;
  /** 提案の ID → タイトル（採用・取り下げの後も、表に入っていれば名前を出せる） */
  proposals: Map<string, string>;
};

function tokens(body: string) {
  return [...body.matchAll(TOKEN)].map((m) => ({ kind: m[1], id: m[2], index: m.index!, length: m[0].length }));
}

/** 本文に埋まっている宛先の ID（重複なし・出てきた順） */
export function mentionedIds(body: string): string[] {
  return [...new Set(tokens(body).filter((t) => t.kind === "@").map((t) => t.id))];
}

/** 本文に埋まっているゲーム（`g`）と提案（`p`）の ID */
export function referencedGames(body: string): { games: string[]; proposals: string[] } {
  const all = tokens(body);
  return {
    games: [...new Set(all.filter((t) => t.kind === "#g:").map((t) => t.id))],
    proposals: [...new Set(all.filter((t) => t.kind === "#p:").map((t) => t.id))],
  };
}

export type NoteSegment =
  | { kind: "text"; text: string }
  | { kind: "mention"; userId: string; name: string }
  /** ゲーム（`ref: "game"`）か提案（`ref: "proposal"`）。消えたものは title が null（リンクにしない） */
  | { kind: "game"; ref: "game" | "proposal"; id: string; title: string | null };

/** 消えたゲーム・提案の表示 */
export const MISSING_GAME_LABEL = "削除されたゲーム";

/** 本文を「文字」「宛先」「ゲーム」に分ける。名前が分からない（グループを抜けた）人は「@メンバー」と出す */
export function splitNoteBody(body: string, refs: NoteRefs): NoteSegment[] {
  const out: NoteSegment[] = [];
  let last = 0;
  for (const t of tokens(body)) {
    if (t.index > last) out.push({ kind: "text", text: body.slice(last, t.index) });
    if (t.kind === "@") out.push({ kind: "mention", userId: t.id, name: refs.names.get(t.id) ?? "メンバー" });
    else if (t.kind === "#g:") out.push({ kind: "game", ref: "game", id: t.id, title: refs.games.get(t.id) ?? null });
    else out.push({ kind: "game", ref: "proposal", id: t.id, title: refs.proposals.get(t.id) ?? null });
    last = t.index + t.length;
  }
  if (last < body.length) out.push({ kind: "text", text: body.slice(last) });
  return out;
}

/** 画面や入力欄に出す形の文字（宛先は「@名前」、ゲームは「#タイトル」） */
export function segmentText(s: NoteSegment): string {
  if (s.kind === "text") return s.text;
  if (s.kind === "mention") return `@${s.name}`;
  return `#${s.title ?? MISSING_GAME_LABEL}`;
}

/** 画面に出る文字数（印を「@名前」「#タイトル」として数える） */
export function displayLength(body: string, refs: NoteRefs): number {
  return splitNoteBody(body, refs).reduce((n, s) => n + [...segmentText(s)].length, 0);
}

/**
 * 書き込みのときの表。メンバーと、**本文が指しているゲーム・提案のうちこのグループのもの**だけを引く。
 * グループが無ければ null
 */
export async function groupNoteRefs(groupId: string, body: unknown): Promise<NoteRefs | null> {
  const ids = typeof body === "string" ? referencedGames(body) : { games: [], proposals: [] };
  const [group, games, proposals] = await Promise.all([
    db.group.findUnique({
      where: { id: groupId },
      select: {
        owner: { select: { id: true, name: true, email: true } },
        members: { select: { user: { select: { id: true, name: true, email: true } } } },
      },
    }),
    ids.games.length
      ? db.groupGame.findMany({ where: { groupId, id: { in: ids.games } }, select: { id: true, title: true } })
      : [],
    ids.proposals.length
      ? db.groupGameProposal.findMany({ where: { groupId, id: { in: ids.proposals } }, select: { id: true, title: true } })
      : [],
  ]);
  if (!group) return null;
  return {
    names: new Map(
      [group.owner, ...group.members.map((m) => m.user)].map((u) => [u.id, u.name ?? u.email ?? "メンバー"])
    ),
    games: new Map(games.map((g) => [g.id, g.title])),
    proposals: new Map(proposals.map((p) => [p.id, p.title])),
  };
}

/**
 * 送られてきた本文を確かめる。宛先は**このグループのメンバー**、ゲームと提案は**このグループのもの**でなければならない
 * （ID を手で書けば何でも埋められてしまうため。よそのグループの名前もこの経路で引ける）。
 */
export function validateNoteBody(
  raw: unknown,
  refs: NoteRefs
): { ok: true; body: string; mentions: string[] } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "本文がありません" };
  const body = raw.replace(/\r\n?/g, "\n").trim();
  if (!body) return { ok: false, error: "本文がありません" };
  const mentions = mentionedIds(body);
  if (mentions.some((id) => !refs.names.has(id))) return { ok: false, error: "宛先にグループのメンバーではない人が含まれています" };
  const ref = referencedGames(body);
  if (ref.games.some((id) => !refs.games.has(id)) || ref.proposals.some((id) => !refs.proposals.has(id))) {
    return { ok: false, error: "このグループにないゲームが含まれています" };
  }
  if (displayLength(body, refs) > NOTE_MAX_LENGTH) return { ok: false, error: `${NOTE_MAX_LENGTH}字までです` };
  return { ok: true, body, mentions };
}

export type GroupNoteView = {
  id: string;
  segments: NoteSegment[];
  /** 書き換えるときに入力欄へ入れる文字（宛先は「@名前」、ゲームは「#タイトル」の形） */
  editText: string;
  authorName: string;
  /** 「3時間前」など。サーバーで作る（CLAUDE.md「クライアント部品の中で Date.now() から表示を作らない」） */
  timeLabel: string;
  edited: boolean;
  mentions: { userId: string; name: string; confirmed: boolean }[];
};

/**
 * グループ画面に出す付箋（新しい順）。`refs` はページが持っているもの（メンバー・ゲーム・ウィッシュリストの提案）。
 * 付箋が指している提案が採用・取り下げでページの表に無いときだけ、その分を引き足す（ふだんは問い合わせが増えない）
 */
export async function listGroupNotes(groupId: string, refs: NoteRefs): Promise<GroupNoteView[]> {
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
  const missing = [...new Set(notes.flatMap((n) => referencedGames(n.body).proposals))].filter((id) => !refs.proposals.has(id));
  let all = refs;
  if (missing.length) {
    const more = await db.groupGameProposal.findMany({ where: { groupId, id: { in: missing } }, select: { id: true, title: true } });
    all = { ...refs, proposals: new Map([...refs.proposals, ...more.map((p) => [p.id, p.title] as const)]) };
  }
  return notes.map((n) => {
    const segments = splitNoteBody(n.body, all);
    const ids = mentionedIds(n.body);
    const confirmed = new Map(n.mentions.map((m) => [m.userId, m.confirmedAt !== null]));
    return {
      id: n.id,
      segments,
      editText: segments.map(segmentText).join(""),
      authorName: all.names.get(n.author.id) ?? n.author.name ?? n.author.email ?? "メンバー",
      timeLabel: formatRelativeTime(n.createdAt),
      edited: n.editedById !== null,
      mentions: ids.map((id) => ({ userId: id, name: all.names.get(id) ?? "メンバー", confirmed: confirmed.get(id) ?? false })),
    };
  });
}
