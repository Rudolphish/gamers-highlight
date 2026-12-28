import Link from "next/link";
import { Plus, Users, Film } from "lucide-react";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getCurrentUser } from "@/lib/currentUser";
import { db } from "@/lib/db";
import { formatRelativeTime } from "@/lib/relative-time";
import { EmptyState } from "@/components/ui/EmptyState";
import { primaryButton } from "@/components/ui/buttonStyles";

// グループ一覧画面：自分が所有/参加しているグループ一覧
export default async function GroupsPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) return null;

  const user = await getCurrentUser();
  if (!user) return null;

  const groups = await db.group.findMany({
    where: {
      OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }],
    },
    orderBy: { updatedAt: "desc" },
    include: {
      _count: { select: { albums: true, members: true } },
    },
  });

  return (
    <main className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl font-bold tracking-wide text-steam-text sm:text-3xl">
          グループ
        </h1>
        <Link
          href="/groups/new"
          className={primaryButton}
        >
          <Plus size={16} aria-hidden="true" /> 新規グループ
        </Link>
      </div>

      {groups.length === 0 ? (
        <div className="mt-6">
          <EmptyState icon={Users} title="まだグループがありません" description="グループを作って仲間を招待しましょう。" />
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
          {groups.map((group) => (
            <Link
              key={group.id}
              href={`/groups/${group.id}`}
              className="rounded-xl bg-steam-surface p-3 transition hover:ring-1 hover:ring-steam-blue"
            >
              <p className="truncate font-display text-base font-semibold text-steam-text">
                {group.name}
              </p>
              <div className="mt-2 flex items-center gap-3 text-3xs text-steam-muted">
                <span className="flex items-center gap-1">
                  <Film size={11} /> {group._count.albums}
                </span>
                <span className="flex items-center gap-1">
                  <Users size={11} /> {group._count.members + 1}
                </span>
                <span className="ml-auto text-steam-muted">
                  {formatRelativeTime(group.updatedAt)}
                </span>
              </div>
            </Link>
          ))}
        </div>
      )}
    </main>
  );
}
