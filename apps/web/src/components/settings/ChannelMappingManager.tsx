"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Spinner } from "@/components/ui/Spinner";
import { ghostIconButton, primaryButton } from "@/components/ui/buttonStyles";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

type GroupOption = { id: string; name: string; guildId: string };
type Mapping = { id: string; guildId: string; channelId: string; gameTitle: string };

export function ChannelMappingManager({ groups }: { groups: GroupOption[] }) {
  const [groupId, setGroupId] = useState(groups[0]?.id ?? "");
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [loading, setLoading] = useState(true);
  const [channelId, setChannelId] = useState("");
  const [gameTitle, setGameTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; name: string } | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const selectedGroup = groups.find((g) => g.id === groupId);

  useEffect(() => {
    setLoading(true);
    fetch("/api/discord/channel-mappings")
      .then((res) => res.json())
      .then((data) => setMappings(data.mappings ?? []))
      .finally(() => setLoading(false));
  }, []);

  const visibleMappings = mappings.filter((m) => m.guildId === selectedGroup?.guildId);

  async function addMapping() {
    if (!selectedGroup || !channelId.trim() || !gameTitle.trim()) return;
    setAdding(true);
    setError(null);
    try {
      const res = await fetch("/api/discord/channel-mappings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          guildId: selectedGroup.guildId,
          channelId: channelId.trim(),
          gameTitle: gameTitle.trim(),
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const { mapping } = await res.json();
      setMappings((prev) => [mapping, ...prev]);
      setChannelId("");
      setGameTitle("");
    } catch {
      setError("追加に失敗しました（同じチャンネルに既に別の設定がある可能性があります）");
    } finally {
      setAdding(false);
    }
  }

  async function removeMapping(id: string) {
    setRemovingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/discord/channel-mappings/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await res.text());
      setMappings((prev) => prev.filter((m) => m.id !== id));
    } catch {
      setError("削除に失敗しました");
    } finally {
      setRemovingId(null);
    }
  }

  if (groups.length === 0) {
    return (
      <p className="mt-6 text-sm text-steam-muted">
        Discordサーバーと紐付いたグループがありません。先に
        <a href="/groups/new" className="text-steam-blue hover:underline">
          グループを作成
        </a>
        してサーバーIDを設定してください。
      </p>
    );
  }

  return (
    <div className="mt-6 max-w-xl">
      {confirming && (
        <ConfirmDialog
          title="チャンネル連携を外しますか？"
          message={`「${confirming.name}」の振り分けをやめます。今ある写真は残ります。`}
          confirmLabel="外す"
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const id = confirming.id;
            setConfirming(null);
            removeMapping(id);
          }}
        />
      )}

      <div>
        <label className="text-2xs text-steam-muted">対象グループ</label>
        <select
          value={groupId}
          onChange={(e) => setGroupId(e.target.value)}
          className="mt-1 w-full rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-sm text-steam-text outline-none focus:border-steam-blue"
        >
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </div>

      <div className="mt-4 rounded-xl bg-steam-surface p-4">
        <p className="text-2xs text-steam-muted">
          特定のチャンネルへの投稿を、ハッシュタグ無しでも自動的に指定のゲームに振り分けます
          （ハッシュタグが優先され、無い場合のフォールバックとして使われます）。
        </p>

        {loading ? (
          <p className="mt-3 text-xs text-steam-muted">読み込み中…</p>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {visibleMappings.map((m) => (
              <li
                key={m.id}
                className="flex items-center gap-2 rounded-lg bg-steam-panel px-3 py-2"
              >
                <span className="min-w-0 flex-1 truncate text-xs text-steam-text">
                  チャンネル {m.channelId} → {m.gameTitle}
                </span>
                <button
                  onClick={() => setConfirming({ id: m.id, name: `${m.channelId} → ${m.gameTitle}` })}
                  disabled={removingId !== null}
                  className={`${ghostIconButton} hover:text-danger`}
                  aria-label="削除"
                >
                  {removingId === m.id ? <Spinner size={13} /> : <Trash2 size={13} />}
                </button>
              </li>
            ))}
            {visibleMappings.length === 0 && (
              <li className="text-2xs text-steam-muted">まだ設定がありません</li>
            )}
          </ul>
        )}

        <div className="mt-4 flex flex-col gap-2 border-t border-steam-border pt-4 sm:flex-row">
          <input
            value={channelId}
            onChange={(e) => setChannelId(e.target.value)}
            placeholder="チャンネルID"
            disabled={adding}
            className="flex-1 rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-xs text-steam-text outline-none focus:border-steam-blue disabled:opacity-50"
          />
          <input
            value={gameTitle}
            onChange={(e) => setGameTitle(e.target.value)}
            placeholder="ゲーム名"
            disabled={adding}
            className="flex-1 rounded-lg border border-steam-border bg-steam-bg px-3 py-2 text-xs text-steam-text outline-none focus:border-steam-blue disabled:opacity-50"
          />
          <button
            onClick={addMapping}
            disabled={adding || !channelId.trim() || !gameTitle.trim()}
            className={primaryButton}
          >
            {adding ? <Spinner size={12} /> : <Plus size={12} />}
            追加
          </button>
        </div>
        <p className="mt-2 text-3xs text-steam-muted">
          チャンネルIDはDiscordの開発者モードを有効にし、チャンネルを右クリック→「IDをコピー」で取得できます。
        </p>

        {error && <p className="mt-2 text-xs text-danger">{error}</p>}
      </div>
    </div>
  );
}
