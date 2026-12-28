"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2, CheckCircle2, Clock } from "lucide-react";
import { Spinner } from "@/components/ui/Spinner";
import { ghostIconButton, primaryButton } from "@/components/ui/buttonStyles";
import { apiErrorMessage, clientErrorMessage } from "@/lib/apiError";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

type Entry = {
  id: string;
  discordUserId: string | null;
  email: string | null;
  note: string | null;
  /** 登録後、実際に一度でもログインしたか（していないとグループに招待できない） */
  signedIn: boolean;
};

// 許可リスト（このアプリにログインできる人）の管理UI。
// 以前は packages/db/seed-allowlist.ts を書き換えて実行するしか手段が無かった。
export function AllowlistManager() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [discordUserId, setDiscordUserId] = useState("");
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; name: string } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch("/api/allowlist");
      if (!res.ok) throw new Error("許可リストの取得に失敗しました");
      const data = await res.json();
      setEntries(data.entries ?? []);
    } catch (e) {
      setError(clientErrorMessage(e, "許可リストの取得に失敗しました"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/allowlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discordUserId, email, note }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(apiErrorMessage(res.status, data, "追加に失敗しました"));
      setDiscordUserId("");
      setEmail("");
      setNote("");
      await load();
    } catch (err) {
      setError(clientErrorMessage(err, "追加に失敗しました"));
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    if (deletingId) return;
    setDeletingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/allowlist/${id}`, { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(apiErrorMessage(res.status, data, "削除に失敗しました"));
      setEntries((prev) => prev.filter((entry) => entry.id !== id));
    } catch (err) {
      setError(clientErrorMessage(err, "削除に失敗しました"));
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="mt-6 max-w-2xl">
      {confirming && (
        <ConfirmDialog
          title="許可リストから外しますか？"
          message={`「${confirming.name}」はこのアプリにログインできなくなります（いま使っている場合も1時間以内に止まります）。投稿した写真は残ります。`}
          confirmLabel="外す"
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const id = confirming.id;
            setConfirming(null);
            remove(id);
          }}
        />
      )}

      <form
        onSubmit={add}
        className="flex flex-col gap-3 rounded-xl bg-steam-surface p-4"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="text-2xs text-steam-muted">DiscordユーザーID</label>
            <input
              value={discordUserId}
              onChange={(e) => setDiscordUserId(e.target.value)}
              placeholder="123456789012345678"
              inputMode="numeric"
              className="mt-1 w-full rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-xs text-steam-text outline-none focus:border-steam-blue"
            />
          </div>
          <div>
            <label className="text-2xs text-steam-muted">メールアドレス</label>
            <input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="friend@example.com"
              className="mt-1 w-full rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-xs text-steam-text outline-none focus:border-steam-blue"
            />
          </div>
        </div>
        <div>
          <label className="text-2xs text-steam-muted">メモ（誰なのか分かるように）</label>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="たける"
            className="mt-1 w-full rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-xs text-steam-text outline-none focus:border-steam-blue"
          />
        </div>
        <p className="text-3xs text-steam-muted">
          DiscordユーザーIDは、Discordの「開発者モード」をONにしてユーザーを右クリック →
          「ユーザーIDをコピー」で取得できます。どちらか一方でも登録できます。
        </p>
        <button
          type="submit"
          disabled={saving}
          className={`${primaryButton} w-fit`}
        >
          {saving ? <Spinner size={12} /> : <Plus size={13} />} 許可リストに追加
        </button>
      </form>

      {error && <p className="mt-3 text-xs text-danger">{error}</p>}

      <div className="mt-4">
        {loading ? (
          <p className="text-xs text-steam-muted">読み込み中…</p>
        ) : entries.length === 0 ? (
          <p className="text-xs text-steam-muted">まだ誰も登録されていません。</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {entries.map((entry) => (
              <li
                key={entry.id}
                className="flex items-center gap-3 rounded-lg bg-steam-panel px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-steam-text">
                    {entry.note || entry.email || entry.discordUserId}
                  </p>
                  <p className="truncate text-4xs text-steam-muted">
                    {[entry.discordUserId && `Discord: ${entry.discordUserId}`, entry.email]
                      .filter(Boolean)
                      .join(" / ")}
                  </p>
                </div>

                {entry.signedIn ? (
                  <span className="flex flex-shrink-0 items-center gap-1 text-xs text-positive">
                    <CheckCircle2 size={11} /> ログイン済み
                  </span>
                ) : (
                  <span
                    className="flex flex-shrink-0 items-center gap-1 text-xs text-steam-muted"
                    title="本人が一度ログインするまでグループに招待できません"
                  >
                    <Clock size={11} /> 未ログイン
                  </span>
                )}

                <button
                  onClick={() => setConfirming({ id: entry.id, name: entry.note || entry.email || entry.discordUserId || "この人" })}
                  disabled={deletingId === entry.id}
                  aria-label="許可リストから外す"
                  className={`${ghostIconButton} hover:text-danger`}
                >
                  {deletingId === entry.id ? <Spinner size={12} /> : <Trash2 size={12} />}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="mt-4 text-3xs text-steam-muted">
        新しいメンバーの導線：① ここに追加 → ② 本人がDiscordでログイン → ③
        グループの「メンバー」から招待。②を挟まないと招待候補に出てきません。
      </p>
    </div>
  );
}
