"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Plus, StickyNote, Trash2 } from "lucide-react";
import type { GroupNoteView } from "@/lib/groupNotes";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  addButton,
  badge,
  chipButton,
  dangerIconButton,
  ghostIconButton,
  primaryButton,
  secondaryButton,
} from "@/components/ui/buttonStyles";

/** `lib/groupNotes.ts` の `NOTE_MAX_LENGTH` と同じ値（サーバーの部品を読み込まないよう写しを持つ。判定はAPIが正本） */
const MAX_LENGTH = 200;

export type NoteMember = { userId: string; name: string };

/**
 * グループ画面の「ようす」の先頭に置く「メモ」（付箋。lib/groupNotes.ts）。
 *
 * - 本文で「@」を打つと、入力欄の上にメンバーの候補が出る。選ぶと「@名前 」が入り、その人が宛先になる
 * - 宛先の人が開くと、その付箋を枠で目立たせて「確認した」を出す
 * - 書き換え・剥がすはメンバー全員ができる（2026-12-19 ユーザー判断）
 *
 * 宛先は送る直前に「@名前」を `<@ID>` に置き換えて送る（`toStoredBody`）。候補から選ばずに手で「@名前」と
 * 書いても宛先になる。画面には絵文字を出さない（B125）
 */
export function GroupNotes({
  groupId,
  notes,
  members,
  currentUserId,
}: {
  groupId: string;
  notes: GroupNoteView[];
  members: NoteMember[];
  currentUserId: string;
}) {
  const router = useRouter();
  const [composing, setComposing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mineUnconfirmed = notes.filter((n) => n.mentions.some((m) => m.userId === currentUserId && !m.confirmed)).length;

  async function send(url: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(typeof data?.error === "string" ? data.error : "保存できませんでした");
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError("保存できませんでした");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const base = `/api/groups/${groupId}/notes`;

  return (
    <section aria-label="メモ" data-testid="group-notes">
      <div className="flex items-center gap-2">
        <StickyNote size={20} aria-hidden="true" className="text-steam-blue" />
        <h2 className="font-display text-xl font-bold text-steam-text">メモ</h2>
        {mineUnconfirmed > 0 && (
          <span data-testid="group-notes-unconfirmed" className={`${badge("blue")} font-bold`}>
            {`あなた宛て ${mineUnconfirmed}`}
          </span>
        )}
        {!composing && (
          <button
            type="button"
            onClick={() => {
              setComposing(true);
              setEditingId(null);
              setError(null);
            }}
            className={`${addButton} ml-auto`}
          >
            <Plus size={16} aria-hidden="true" /> メモを貼る
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}

      {composing && (
        <div className="mt-3">
          <NoteEditor
            members={members}
            currentUserId={currentUserId}
            initialText=""
            submitLabel="貼る"
            busy={busy}
            onCancel={() => setComposing(false)}
            onSubmit={async (body) => {
              if (await send(base, "POST", { body })) setComposing(false);
            }}
          />
        </div>
      )}

      {notes.length === 0 && !composing ? (
        <p className="mt-2 text-sm text-steam-muted">決めたことや、いなかった人に伝えたいことを残しておけます。</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2.5">
          {notes.map((n) => {
            const forMe = n.mentions.find((m) => m.userId === currentUserId);
            const highlight = forMe && !forMe.confirmed;
            if (editingId === n.id) {
              return (
                <li key={n.id}>
                  <NoteEditor
                    members={members}
                    currentUserId={currentUserId}
                    initialText={n.editText}
                    submitLabel="保存"
                    busy={busy}
                    onCancel={() => setEditingId(null)}
                    onSubmit={async (body) => {
                      if (await send(`${base}/${n.id}`, "PATCH", { body })) setEditingId(null);
                    }}
                  />
                </li>
              );
            }
            return (
              <li
                key={n.id}
                data-testid="group-note"
                data-for-me={highlight ? "true" : undefined}
                className={`flex flex-col gap-2 rounded-xl bg-steam-panel px-3.5 py-3 ${highlight ? "ring-2 ring-steam-blue" : ""}`}
              >
                {highlight && <p className="text-xs font-bold text-steam-blue">あなた宛てのメモ</p>}
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-steam-text">
                  {n.segments.map((s, i) =>
                    s.kind === "text" ? (
                      <span key={i}>{s.text}</span>
                    ) : (
                      <span key={i} data-testid="note-mention" className="font-bold text-steam-blue">
                        {`@${s.name}`}
                      </span>
                    )
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {n.mentions
                    .filter((m) => m.confirmed)
                    .map((m) => (
                      <span key={m.userId} className={badge("neutral")}>
                        {`${m.name} 確認済み`}
                      </span>
                    ))}
                  <span className="text-xs text-steam-muted">
                    {`${n.authorName}・${n.timeLabel}${n.edited ? "（編集済み）" : ""}`}
                  </span>
                  <div className="ml-auto flex items-center gap-1">
                    {highlight && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => send(`${base}/${n.id}/confirm`, "POST")}
                        className={addButton}
                      >
                        確認した
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="メモを書き換える"
                      title="書き換える"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(n.id);
                        setComposing(false);
                        setError(null);
                      }}
                      className={ghostIconButton}
                    >
                      <Pencil size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label="メモを剥がす"
                      title="剥がす"
                      disabled={busy}
                      onClick={() => setDeletingId(n.id)}
                      className={dangerIconButton}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {deletingId && (
        <ConfirmDialog
          title="このメモを剥がしますか？"
          message="剥がしたメモは元に戻せません。グループの全員の画面から消えます。"
          confirmLabel="剥がす"
          pending={busy}
          onCancel={() => setDeletingId(null)}
          onConfirm={async () => {
            await send(`${base}/${deletingId}`, "DELETE");
            setDeletingId(null);
          }}
        />
      )}
    </section>
  );
}

/** 入力欄の「@名前」を `<@ID>` に置き換える。長い名前から置き換える（「@A」が「@AB」の頭に当たらないように） */
export function toStoredBody(text: string, members: NoteMember[]): string {
  let out = text;
  for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
    if (!m.name) continue;
    out = out.split(`@${m.name}`).join(`<@${m.userId}>`);
  }
  return out;
}

function NoteEditor({
  members,
  currentUserId,
  initialText,
  submitLabel,
  busy,
  onCancel,
  onSubmit,
}: {
  members: NoteMember[];
  currentUserId: string;
  initialText: string;
  submitLabel: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (body: string) => void;
}) {
  const [text, setText] = useState(initialText);
  const [caret, setCaret] = useState(initialText.length);
  const ref = useRef<HTMLTextAreaElement>(null);
  // 候補を選んだあとのカーソルの位置。**描いた直後（次のキー入力より前）に置く。**
  // requestAnimationFrame で後から置くと、速く打ったときに打った文字の途中へカーソルが戻り、
  // 「B162」が「62…B1」のように割れた（B162 で一度だけ出た）
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    const pos = pendingCaret.current;
    pendingCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(pos, pos);
  }, [text]);

  // カーソルの直前が「@」＋空白を含まない文字のときだけ候補を出す（自分は宛先の候補に出さない）
  const query = /@([^\s@]*)$/.exec(text.slice(0, caret));
  const candidates = query
    ? members.filter((m) => m.userId !== currentUserId && m.name.toLowerCase().startsWith(query[1].toLowerCase()))
    : [];
  const length = [...text].length;
  const tooLong = length > MAX_LENGTH;

  function pick(m: NoteMember) {
    if (!query) return;
    const start = caret - query[0].length;
    const insert = `@${m.name} `;
    const next = text.slice(0, start) + insert + text.slice(caret);
    const pos = start + insert.length;
    pendingCaret.current = pos;
    setText(next);
    setCaret(pos);
  }

  return (
    <form
      data-testid="note-editor"
      className="flex flex-col gap-2.5 rounded-xl bg-steam-panel p-3 ring-1 ring-steam-border"
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim() || tooLong || busy) return;
        onSubmit(toStoredBody(text.trim(), members));
      }}
    >
      {candidates.length > 0 && (
        <div>
          <p className="text-xs text-steam-muted">宛先の候補</p>
          <div className="mt-1.5 flex flex-wrap gap-2" data-testid="note-mention-candidates">
            {candidates.map((m) => (
              <button key={m.userId} type="button" onClick={() => pick(m)} className={chipButton(false)}>
                {`@${m.name}`}
              </button>
            ))}
          </div>
        </div>
      )}
      <label className="text-xs text-steam-muted" htmlFor="note-editor-text">
        {`メモ（${MAX_LENGTH}字まで。「@」で宛先を付けられます）`}
      </label>
      <textarea
        id="note-editor-text"
        ref={ref}
        value={text}
        autoFocus
        rows={3}
        onChange={(e) => {
          setText(e.target.value);
          setCaret(e.target.selectionStart ?? e.target.value.length);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
        placeholder="例: @D 次に買う候補は〇〇。土曜21時から"
        className="min-h-[88px] w-full resize-y rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-sm leading-relaxed text-steam-text outline-none focus:border-steam-blue"
      />
      <div className="flex items-center gap-2">
        <span className={`font-num text-xs ${tooLong ? "text-danger" : "text-steam-muted"}`}>{`${length} / ${MAX_LENGTH}`}</span>
        <button type="button" onClick={onCancel} disabled={busy} className={`${secondaryButton} ml-auto`}>
          やめる
        </button>
        <button type="submit" disabled={busy || !text.trim() || tooLong} className={primaryButton}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
