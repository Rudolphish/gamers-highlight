// Webのライブラリ関数を、Next.jsのリクエストの外から直接呼んで確かめる。
//
// **HTTPからは届かない処理のためだけに置く。** ログインの途中（NextAuthの signIn コールバック）で
// 動く処理は、DiscordのOAuthを通さないと呼ばれないので、総合テストからは叩けない。
// HTTPで叩けるものは flows / api-sweep で確かめること（ここに寄せない）。
//
// flows.mjs が tsx で起動し、標準出力の最後の1行（JSON）を受け取って表に載せる。
//   node_modules/.bin/tsx --tsconfig apps/web/tsconfig.json tools/local-test/lib-checks.mts
import { randomUUID } from "node:crypto";
import { db } from "../../apps/web/src/lib/db";
import { consumeInviteForAllowlist } from "../../apps/web/src/lib/groupInvites";
import { adminEmails, isAdminConfigured, isAdminEmail } from "../../apps/web/src/lib/admin";
import { linkDiscordUser, isStillAllowed } from "../../apps/web/src/lib/discordAccount";
import { authOptions } from "../../apps/web/src/lib/auth";
import { isCronRequest } from "../../apps/web/src/lib/cronAuth";
import { describeDbError } from "../../apps/web/src/lib/dbError";
import { classifyAuthError } from "../../apps/web/src/lib/authErrorLog";
import { getGamePlaySummary, getGroupPlayTotals, getPlayCalendar } from "../../apps/web/src/lib/playLog";
import { getRecentActivity, getRecentActivityForGroups, mergeTimeline, playTimelineEntries } from "../../apps/web/src/lib/activityFeed";
import { GET as checkWishlistPrices } from "../../apps/web/src/app/api/cron/check-wishlist-prices/route";
import { toWishlistPrice } from "../../apps/web/src/lib/wishlistPrice";
import { parseSteamStoreLow } from "../../apps/web/src/lib/itad";
import { THEME_COLORS, backgroundShades, themeCssDeclarations, themeShades } from "../../apps/web/src/lib/themeColors";
import { readFileSync } from "node:fs";
import { nodeVersionStatus } from "../../apps/web/src/lib/nodeRuntime";
import { PATCH_NOTES, CURRENT_VERSION } from "../../apps/web/src/content/patchNotes";
import { buildReleaseEmbed } from "../../apps/web/src/lib/releaseNotes";
import { EmbedBuilder, embedLength } from "@discordjs/builders";

type Row = { id: string; item: string; ok: boolean; detail: string };
const rows: Row[] = [];
const check = (id: string, item: string, ok: boolean, detail: unknown = "") =>
  rows.push({ id, item, ok, detail: ok ? "" : String(typeof detail === "string" ? detail : JSON.stringify(detail)) });

// ── 管理者の判定は「未設定なら誰も管理者ではない」（フェイルクローズ） ──
// CIは ADMIN_EMAILS を設定した状態でしか流していないので、未設定の側はここでしか見られない
{
  const saved = process.env.ADMIN_EMAILS;
  try {
    delete process.env.ADMIN_EMAILS;
    const unset = { admin: isAdminEmail("admin@example.com"), configured: isAdminConfigured(), list: adminEmails() };
    process.env.ADMIN_EMAILS = "";
    const empty = { admin: isAdminEmail("admin@example.com"), configured: isAdminConfigured() };
    process.env.ADMIN_EMAILS = " , ,";
    const commas = { admin: isAdminEmail("admin@example.com"), empty: isAdminEmail("") };
    check(
      "F234",
      "ADMIN_EMAILS が未設定・空・区切りだけなら、誰も管理者にならない",
      !unset.admin && !unset.configured && unset.list.length === 0 && !empty.admin && !empty.configured && !commas.admin && !commas.empty,
      { unset, empty, commas }
    );
    process.env.ADMIN_EMAILS = "Admin@Example.com , other@example.com";
    check(
      "F235",
      "ADMIN_EMAILS は大文字小文字と空白の差を無視して照合する（載っていない人は弾く）",
      isAdminEmail("admin@example.com") && isAdminEmail(" ADMIN@example.com ") && !isAdminEmail("member@example.com"),
      adminEmails()
    );
  } finally {
    if (saved === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = saved;
  }
}

// ── 1回限りの招待リンクを、誰も加入しないうちに3人が踏む ──
// ログインした時点で1回分を消費する作り（CLAUDE.md「招待リンクは『ログインした時点』で1回分を消費する」）。
// 以前は加入時にしか数えておらず、3人とも許可リストに載った
{
  const group = await db.group.findFirst({ where: { name: "テストグループ" }, select: { id: true, ownerId: true } });
  const token = `lib-check-${randomUUID()}`;
  const people = ["199000000000000001", "199000000000000002", "199000000000000003"];
  let inviteId: string | null = null;
  let extraInviteId: string | null = null;
  try {
    if (!group) throw new Error("seed のテストグループが無い");
    const invite = await db.groupInvite.create({
      data: {
        groupId: group.id,
        token,
        role: "VIEWER",
        maxUses: 1,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        createdById: group.ownerId,
      },
    });
    inviteId = invite.id;

    const results = [];
    for (const p of people) results.push(await consumeInviteForAllowlist(token, p));
    const entries = await db.allowlistEntry.count({ where: { inviteId: invite.id } });
    const after = await db.groupInvite.findUnique({ where: { id: invite.id }, select: { usedCount: true } });
    check(
      "F236",
      "1回限りのリンクを3人が踏んでも、許可リストに載るのは最初の1人だけ",
      // 2人目以降は「使い切り」として弾かれる（入口の有効性チェックで落ちるか、条件付き更新で落ちるかは問わない）
      results[0] === "registered" && results.slice(1).every((r) => r !== "registered") && entries === 1 && after?.usedCount === 1,
      { results, entries, usedCount: after?.usedCount }
    );

    // 同じ人がもう一度ログインしても、2回目は数えない（再ログインで枠が減らない）。
    // 1回限りのリンクだと使い切りで先に弾かれて確かめられないので、2回分のリンクで見る
    const token2 = `${token}-2`;
    const invite2 = await db.groupInvite.create({
      data: { groupId: group.id, token: token2, role: "VIEWER", maxUses: 2, expiresAt: new Date(Date.now() + 60 * 60 * 1000), createdById: group.ownerId },
    });
    extraInviteId = invite2.id;
    const first2 = await consumeInviteForAllowlist(token2, "199000000000000004");
    const again = await consumeInviteForAllowlist(token2, "199000000000000004");
    const after2 = await db.groupInvite.findUnique({ where: { id: invite2.id }, select: { usedCount: true } });
    check(
      "F237",
      "既に許可リストにいる人の再ログインでは枠を消費しない",
      first2 === "registered" && again === "already-allowed" && after2?.usedCount === 1,
      { first2, again, usedCount: after2?.usedCount }
    );

    const bogus = await consumeInviteForAllowlist("no-such-token", "199000000000000009");
    check("F238", "存在しないトークンでは許可リストに載らない", bogus === "invalid", bogus);
  } catch (e) {
    check("F236x", "招待の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.allowlistEntry.deleteMany({
      where: { discordUserId: { in: [...people, "199000000000000004", "199000000000000009"] } },
    });
    await db.groupInvite.deleteMany({ where: { id: { in: [inviteId, extraInviteId].filter((x): x is string => !!x) } } });
  }
}

// ── ログインの照合は Discord のユーザーID。未確認のメールアドレスは信用しない（2026-10-15 脆弱性チェック） ──
// 以前はメールアドレスで User を upsert しており、他人の古いアドレスを名乗ると他人の行に入れた
{
  const A = "198000000000000001"; // 乗っ取られる側
  const B = "198000000000000002"; // 名乗る側（許可リストにいるメンバー）
  const C = "198000000000000003"; // 未確認のアドレスで初めて来る人
  const mail = (s: string) => `${s}-${randomUUID().slice(0, 8)}@example.com`;
  const victimMail = mail("victim");
  const freeMail = mail("free");
  const allowMail = mail("allow");
  const ids = [A, B, C];
  try {
    const victim = await db.user.create({ data: { email: victimMail, name: "被害者", provider: "discord", discordUserId: A } });
    await db.user.create({ data: { email: mail("b"), name: "メンバーB", provider: "discord", discordUserId: B } });

    // B がAさんの（いまは Discord 側で空いた）アドレスを確認済みとして名乗っても、Aさんの行には入らない
    const asB = await linkDiscordUser({ discordUserId: B, email: victimMail, emailVerified: true, name: "B", image: null });
    // 結びついていない Discord ID がAさんのアドレスで来ても、Aさんの行には結ばない
    const asNew = await linkDiscordUser({ discordUserId: "198000000000000009", email: victimMail, emailVerified: true, name: "?", image: null });
    const victimAfter = await db.user.findUnique({ where: { id: victim.id }, select: { discordUserId: true, email: true } });
    check(
      "F279",
      "他人のメールアドレスを名乗っても他人の行には入れない（照合は Discord のユーザーID）",
      asB.ok && asB.userId !== victim.id && !asNew.ok && victimAfter?.discordUserId === A && victimAfter?.email === victimMail,
      { asB, asNew, victimAfter }
    );

    // 未確認のアドレスは保存しない・許可リストのメール照合にも使わない
    const asC = await linkDiscordUser({ discordUserId: C, email: freeMail, emailVerified: false, name: "C", image: null });
    const cRow = asC.ok ? await db.user.findUnique({ where: { id: asC.userId }, select: { email: true } }) : null;
    await db.allowlistEntry.create({ data: { email: allowMail, note: "lib-checks: メールだけの登録" } });
    const signIn = authOptions.callbacks!.signIn!;
    const tryLogin = (verified: boolean) =>
      signIn({
        user: { id: "x", email: allowMail, name: "D", image: null },
        account: { provider: "discord", providerAccountId: "198000000000000004", type: "oauth" },
        profile: { verified } as never,
      } as never);
    const unverified = await tryLogin(false);
    const verified = await tryLogin(true);
    check(
      "F280",
      "Discord で未確認のメールアドレスは保存せず、許可リストのメール照合にも使わない（確認済みなら通る）",
      asC.ok && cRow?.email === null && unverified === false && verified === true,
      { asC, cRow, unverified, verified }
    );
    ids.push("198000000000000004");

    // jwt：サインインの回は Discord ID で行を引き、メールは DB の値にする（Discord から来た値ではなく）
    const jwt = authOptions.callbacks!.jwt!;
    const signedIn = await jwt({
      token: { email: victimMail },
      user: { id: "x", email: victimMail },
      account: { provider: "discord", providerAccountId: B, type: "oauth" },
    } as never);
    const bRow = await db.user.findUnique({ where: { discordUserId: B }, select: { id: true, email: true } });
    check(
      "F281",
      "ログインの回は Discord ID で本人の行を引き、管理者の判定に使うメールも DB の値にする",
      signedIn.userId === bRow?.id && signedIn.email === bRow?.email && signedIn.email !== victimMail,
      { signedIn: { userId: signedIn.userId, email: signedIn.email }, bRow }
    );

    // 許可リストの見直し：1時間たつと見直し、外されていれば締め出す（載っていれば通す・開発用ログインは見ない）
    const old = Date.now() - 2 * 60 * 60 * 1000;
    const notAllowed = await jwt({ token: { userId: victim.id, allowCheckedAt: old } } as never);
    const admin = await db.user.findUnique({ where: { email: "admin@example.com" }, select: { id: true } });
    const allowed = await jwt({ token: { userId: admin!.id, allowCheckedAt: old } } as never);
    const fresh = await jwt({ token: { userId: victim.id, allowCheckedAt: Date.now() - 60 * 1000 } } as never);
    const dev = await jwt({ token: { userId: victim.id, allowCheckedAt: old, devLogin: true } } as never);
    const session = await authOptions.callbacks!.session!({ session: { user: { email: "x" }, expires: "" }, token: notAllowed } as never);
    check(
      "F282",
      "許可リストから外された人は1時間ごとの見直しで締め出される（載っている人・見直し前・開発用ログインは通す）",
      notAllowed.revoked === true &&
        (notAllowed.allowCheckedAt as number) > old &&
        !allowed.revoked &&
        !fresh.revoked &&
        !dev.revoked &&
        (session as { user?: unknown }).user === undefined &&
        (await isStillAllowed(admin!.id)) &&
        !(await isStillAllowed(victim.id)),
      { notAllowed: notAllowed.revoked, allowed: allowed.revoked, fresh: fresh.revoked, dev: dev.revoked, session }
    );
  } catch (e) {
    check("F279x", "ログインの照合の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.allowlistEntry.deleteMany({ where: { email: allowMail } });
    await db.user.deleteMany({ where: { OR: [{ discordUserId: { in: [...ids, "198000000000000009"] } }, { email: { in: [victimMail, freeMail, allowMail] } }] } });
  }
}

// ── Discord のアイコンはログインのたびに追従する（2026-10-21。グループの見出しに顔として出すようにしたため） ──
// 以前は作るときにしか書いておらず、Discord でアイコンを変えた人は古いURL（404）のままだった。
// 表示名は追従しない（プロフィールで変えた名前を上書きしない）。画像が来なかった回は今のアイコンを消さない
{
  const D = "198000000000000021"; // 2回目以降のログイン
  const E = "198000000000000022"; // 許可リストのメールで先に作られた行に結びつく人
  const eMail = `avatar-${randomUUID().slice(0, 8)}@example.com`;
  const URL1 = "https://cdn.discordapp.com/avatars/21/old.png";
  const URL2 = "https://cdn.discordapp.com/avatars/21/new.png";
  try {
    const d = await db.user.create({ data: { email: null, name: "変えた名前", avatarUrl: URL1, provider: "discord", discordUserId: D } });
    await linkDiscordUser({ discordUserId: D, email: null, emailVerified: false, name: "Discordの名前", image: URL2 });
    const afterChange = await db.user.findUnique({ where: { id: d.id }, select: { avatarUrl: true, name: true } });
    await linkDiscordUser({ discordUserId: D, email: null, emailVerified: false, name: "Discordの名前", image: null });
    const afterNull = await db.user.findUnique({ where: { id: d.id }, select: { avatarUrl: true } });
    const e = await db.user.create({ data: { email: eMail, name: null } });
    await linkDiscordUser({ discordUserId: E, email: eMail, emailVerified: true, name: "E", image: URL1 });
    const eAfter = await db.user.findUnique({ where: { id: e.id }, select: { avatarUrl: true, discordUserId: true } });
    check(
      "F312",
      "Discord のアイコンはログインのたびに新しいURLへ追従し（表示名は上書きしない）、画像が来なかった回は消さず、メールで先に作られた行には結ぶときに入る",
      afterChange?.avatarUrl === URL2 && afterChange?.name === "変えた名前" && afterNull?.avatarUrl === URL2 &&
        eAfter?.discordUserId === E && eAfter?.avatarUrl === URL1,
      { afterChange, afterNull, eAfter }
    );
  } catch (e) {
    check("F312x", "アイコンの追従の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.user.deleteMany({ where: { OR: [{ discordUserId: { in: [D, E] } }, { email: eMail }] } });
  }
}

// ── cron の合言葉は「未設定なら誰も通さない」（フェイルクローズ） ──
// 総合テストのサーバーは CRON_SECRET を設定して起動するので、未設定の側はここでしか見られない
{
  const saved = process.env.CRON_SECRET;
  const req = (auth?: string) => new Request("http://localhost/api/cron/check-bot-health", { headers: auth ? { authorization: auth } : {} });
  try {
    delete process.env.CRON_SECRET;
    const unset = { undef: isCronRequest(req("Bearer undefined")), bare: isCronRequest(req("Bearer ")), none: isCronRequest(req()) };
    process.env.CRON_SECRET = "";
    const empty = { bare: isCronRequest(req("Bearer ")), undef: isCronRequest(req("Bearer undefined")) };
    process.env.CRON_SECRET = "s3cret";
    const set = { ok: isCronRequest(req("Bearer s3cret")), wrong: isCronRequest(req("Bearer s3creT")), longer: isCronRequest(req("Bearer s3cret!")), none: isCronRequest(req()) };
    check(
      "F286",
      "CRON_SECRET が未設定・空なら cron を誰も呼べない（「Bearer undefined」でも通らない）。設定時は一致したときだけ通る",
      !unset.undef && !unset.bare && !unset.none && !empty.bare && !empty.undef && set.ok && !set.wrong && !set.longer && !set.none,
      { unset, empty, set }
    );
  } finally {
    if (saved === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = saved;
  }
}

// ── DBの例外を画面へ返すとき、中身（接続先・クエリ）を出さない ──
// 想定外の例外は本番でしか起きないので、HTTPからは狙って起こせない
{
  const raw = new Error(
    "\nInvalid `prisma.groupInvite.create()` invocation:\n\n\nCan't reach database server at `db.abcdefgh.supabase.co:5432`"
  );
  const generic = describeDbError(raw);
  const known = describeDbError(Object.assign(new Error("Unique constraint failed on the fields: (`token`)"), { code: "P2002" }));
  check(
    "F288",
    "想定外のDBの例外は決まった文言だけを返し、接続先やクエリを含めない（既知のコードは今までどおり理由を返す）",
    !/supabase|5432|prisma|invocation/i.test(generic) && generic.length > 0 && known === "同じ内容が既に登録されています。",
    { generic, known }
  );
}

// ── ログインの失敗の記録は、外から作れる文をそのまま残さない ──
// コールバックの `?error_description=` に書いた文はそのまま例外のメッセージになる。
// 文や端末でまとめるキーが増えると、適当なURLを叩くだけで通知チャンネルを埋められる
{
  const crafted = (d: string) =>
    classifyAuthError("OAUTH_CALLBACK_ERROR", { error: { name: "OPError", message: `weird (${d})` }, providerId: "discord" });
  const a = crafted("<b>@everyone</b> 見てね https://evil.example/");
  const b = crafted("別の文");
  const state = classifyAuthError("OAUTH_CALLBACK_ERROR", { error: { name: "OAuthCallbackError", message: "State cookie was missing." } });
  const fromClient = classifyAuthError("CLIENT_FETCH_ERROR", { message: "x", client: true });
  const clientOauth = classifyAuthError("OAUTH_CALLBACK_ERROR", { message: "x", client: true });
  check(
    "F291",
    "ログインの失敗の記録は、外から作れる文を英数字だけに削り、まとめるキーは分類だけで作る（ブラウザからの報告は記録しない）",
    !!a && !!b && a.fingerprint === b.fingerprint && !/[<>@\/]/.test(a.message) && !a.message.includes("見てね") &&
      state?.fingerprint === "auth:OAUTH_CALLBACK_ERROR:state-missing" && fromClient === null && clientOauth === null,
    { a, b, state, fromClient, clientOauth }
  );
}

// ── グループ画面の帯とゲーム一覧の時間（docs/play-log.md §13） ──
// 数え方を直接確かめる。画面の表示は flows（F297）とブラウザ（B113）で見る
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true } });
  const group = await db.group.create({ data: { name: `帯の集計テスト-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  try {
    const mkGame = (title: string, steamAppId: number) =>
      db.groupGame.create({ data: { groupId: group.id, title, steamAppId, status: "PLAYING", addedById: owner!.id } });
    const [a, b, c, d] = await Promise.all([mkGame("重なりのあるゲーム", 9100001), mkGame("1回だけのゲーム", 9100002), mkGame("同じ時間のゲーム", 9100003), mkGame("30秒のゲーム", 9100004)]);
    const base = Date.now() - 3 * 86400000;
    const at = (min: number) => new Date(base + min * 60000);
    const mk = (groupGameId: string | null, from: number, to: number, key: string) =>
      db.groupPlaySession.create({
        data: { groupId: group.id, groupGameId, gameKey: key, activityName: key, voiceChannelId: "vc-total", startedAt: at(from), endedAt: at(to) },
      });
    // A: 0〜60分と30〜90分（別々のVC。重なりは1回だけ数えて90分）。B: 45分。未結びつき: 60分（数えない）
    await mk(a.id, 0, 60, "name:a1");
    await mk(a.id, 30, 90, "name:a2");
    await mk(b.id, 200, 245, "name:b");
    await mk(null, 300, 360, "name:unknown");
    await mk(d.id, 400, 400.5, "name:d"); // 30秒（1分未満は数えない）
    const first = await getGroupPlayTotals(group.id);
    const detailA = await getGamePlaySummary(a.id);
    // C: A と同じ90分で、後に遊んだ → いちばん遊んだゲームは C になる
    await mk(c.id, 500, 590, "name:c");
    const second = await getGroupPlayTotals(group.id);
    const empty = await getGroupPlayTotals(randomUUID());
    const min = 60000;
    check(
      "F298",
      "グループの合計は各ゲームの和（同じゲームの重なりは1回・未結びつきと1分未満は数えない）で、ゲーム詳細の合計と一致し、いちばん遊んだゲームは同じ時間なら後に遊んだ方",
      first.byGame[a.id] === 90 * min && first.byGame[b.id] === 45 * min && first.byGame[d.id] === undefined &&
        first.totalMs === 135 * min && first.gameCount === 2 && first.topGameId === a.id &&
        detailA.totalMs === first.byGame[a.id] &&
        second.totalMs === 225 * min && second.gameCount === 3 && second.topGameId === c.id &&
        second.lastPlayedAt === at(590).toISOString() &&
        empty.totalMs === 0 && empty.topGameId === null && empty.lastPlayedAt === null,
      { first, detailA: detailA.totalMs, second: { totalMs: second.totalMs, gameCount: second.gameCount, top: second.topGameId, last: second.lastPlayedAt }, empty }
    );
  } catch (e) {
    check("F298x", "帯の集計の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.group.delete({ where: { id: group.id } }).catch(() => {});
  }
}

// ── 活動カレンダーのプレイ記録（docs/play-log.md §11 の段階1） ──
// 数え方を直接確かめる。画面に出るかは flows（F300）で見る
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true, name: true } });
  const nameless = await db.user.create({ data: { email: `cal-nameless-${randomUUID().slice(0, 6)}@example.com`, name: null } });
  const group = await db.group.create({ data: { name: `カレンダーのプレイ-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  try {
    const game = await db.groupGame.create({ data: { groupId: group.id, title: "夜ふかしのゲーム", steamAppId: 9100011, status: "PLAYING", addedById: owner!.id } });
    // 10日前のJSTの0時。日付はJSTで切る
    const jstMidnight = new Date(`${new Date(Date.now() + 9 * 3600000 - 10 * 86400000).toISOString().slice(0, 10)}T00:00:00.000+09:00`);
    const at = (min: number) => new Date(jstMidnight.getTime() + min * 60000);
    const dayOf = (min: number) => new Date(at(min).getTime() + 9 * 3600000).toISOString().slice(0, 10);
    const mk = (groupGameId: string | null, from: number, to: number, key: string, userIds: string[] = []) =>
      db.groupPlaySession.create({
        data: {
          groupId: group.id, groupGameId, gameKey: key, activityName: key.replace("name:", ""), voiceChannelId: `vc-${key}`,
          startedAt: at(from), endedAt: at(to),
          participants: { create: userIds.map((userId) => ({ userId, joinedAt: at(from), leftAt: at(to) })) },
        },
      });
    // 23:30〜翌1:00（日付をまたぐ。始まった日に90分）と、別のVCで23:45〜翌0:45（重なりは1回だけ数える）
    await mk(game.id, 23 * 60 + 30, 25 * 60, "name:night-a", [owner!.id, nameless.id]);
    await mk(game.id, 23 * 60 + 45, 24 * 60 + 45, "name:night-b");
    // 翌日 20:00〜20:40 の結びついていない回（名前のまま載る）と、21:00〜21:03 の3分（出さない）
    await mk(null, 44 * 60, 44 * 60 + 40, "name:名前だけのゲーム");
    await mk(game.id, 45 * 60, 45 * 60 + 3, "name:short");
    // 前日 23:00 に始まった回（期間の前に始まったので入らない）
    await mk(game.id, -60, 120, "name:before");

    const cal = await getPlayCalendar(group.id, { start: at(0), end: at(48 * 60) });
    const d0 = dayOf(0);
    const d1 = dayOf(24 * 60);
    const night = cal.entries.find((e) => e.participants.length === 2);
    const rows2 = playTimelineEntries(group.id, cal.entries);
    const merged = mergeTimeline(
      [{ id: "ev", kind: "photo.created", emoji: "📷", label: "写真を投稿", occurredAt: at(24 * 60 + 10), createdAt: at(0), actorName: null, targetName: null, note: null, href: null }],
      rows2
    );
    const min = 60000;
    check(
      "F299",
      "カレンダーのプレイ記録は始まった日（JST）にまとめ、同じゲームの重なりを1回だけ数え、5分未満と期間の前に始まった回は出さず、表示名の無い人をメールで出さない",
      Object.keys(cal.days).sort().join(",") === [d0, d1].join(",") &&
        cal.days[d0].totalMs === 90 * min && cal.days[d0].sessionCount === 2 &&
        cal.days[d1].totalMs === 40 * min && cal.days[d1].sessionCount === 1 &&
        cal.entries.length === 3 && cal.entries[0].title === "名前だけのゲーム" && cal.entries[0].groupGameId === null &&
        night?.participants.includes("メンバー") === true && !night.participants.some((p) => p.includes("@")) &&
        rows2.some((r) => r.label === "夜ふかしのゲーム を 1時間30分" && r.href === `/groups/${group.id}/games/${game.id}`) &&
        rows2[0].href === null &&
        merged.map((r) => r.id).join(",") === [rows2[0].id, "ev", rows2[1].id, rows2[2].id].join(","),
      { days: cal.days, entries: cal.entries.map((e) => [e.title, e.durationMs / min, e.participants]), merged: merged.map((r) => r.label) }
    );
  } catch (e) {
    check("F299x", "カレンダーのプレイ記録の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.group.delete({ where: { id: group.id } }).catch(() => {});
    await db.user.delete({ where: { id: nameless.id } }).catch(() => {});
  }
}

// ── グループ画面の「最近の動き」（docs/play-log.md §11 の段階2） ──
// 画面に出るかは flows（F302）とブラウザ（B115）で見る
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true, name: true } });
  const nameless = await db.user.create({ data: { email: `recent-nameless-${randomUUID().slice(0, 6)}@example.com`, name: null } });
  const group = await db.group.create({ data: { name: `最近の動き-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  try {
    const game = await db.groupGame.create({ data: { groupId: group.id, title: "最近のゲーム", steamAppId: 9100021, status: "PLAYING", addedById: owner!.id } });
    // 「今日」のJSTの12:00を now にする（日付の見出しと日またぎを決め打ちで確かめるため）
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const now = new Date(`${today}T12:00:00.000+09:00`);
    const at = (hm: string, dayOffset = 0) => new Date(new Date(`${today}T${hm}:00.000+09:00`).getTime() + dayOffset * 86400000);
    const log = (kind: string, actorId: string, createdAt: Date, targetName: string | null = null, occurredAt = createdAt) =>
      db.activityLog.create({ data: { kind, targetId: randomUUID(), targetName, groupId: group.id, actorId, createdAt, occurredAt } });
    // 新しい順に:
    await log("photo.created", owner!.id, at("11:50"), "G1", new Date(now.getTime() - 365 * 86400000)); // 撮ったのは1年前、上げたのは今日
    await log("photo.created", owner!.id, at("11:49"), "G1");
    await log("photo.created", owner!.id, at("11:48"), "G1"); // ここまで同じ人の続けての投稿 → 「写真を3枚投稿」
    await log("photo.deleted", owner!.id, at("11:46")); // 取り消し系は出さない（まとめも切らない）
    await log("album.deleted", owner!.id, at("11:46"), "消したアルバム"); // 削除系も出さない
    await log("game.removed", owner!.id, at("11:46"), "消したゲーム");
    await log("game.interest_removed", owner!.id, at("11:46"), "外したゲーム");
    await log("game.status_changed", owner!.id, at("11:46"), "最近のゲーム"); // ステータスの変更も出さない（2026-10-21 ユーザー判断）
    await log("photo.created", owner!.id, at("11:45"), "G1"); // → 4枚目としてまとまる
    await log("photo.created", nameless.id, at("11:44"), "G2"); // 別の人 → 別の行。表示名が無いので「メンバー」
    await log("game.added", owner!.id, at("11:30"), "最近のゲーム"); // ➕
    await db.groupPlaySession.create({
      data: {
        groupId: group.id, groupGameId: game.id, gameKey: "name:recent", activityName: "recent", voiceChannelId: "vc-recent",
        startedAt: at("11:00"), endedAt: at("11:30"),
        participants: { create: [owner!.id, nameless.id].map((userId) => ({ userId, joinedAt: at("11:00"), leftAt: at("11:30") })) },
      },
    });
    await log("photo.created", owner!.id, at("10:50"), "G1"); // 間に別の行が挟まった → まとめない
    await log("album.created", nameless.id, at("05:00"), "アルバム");
    await log("photo.created", owner!.id, at("00:01"), "G1");
    await log("photo.created", owner!.id, at("23:59", -1), "G1"); // 日をまたいだ → まとめない（「昨日」の見出しの下）

    const five = await getRecentActivity(group.id, 5, now);
    const all = await getRecentActivity(group.id, 20, now);
    const flat = (days: Awaited<ReturnType<typeof getRecentActivity>>) => days.flatMap((d) => d.entries);
    const f5 = flat(five);
    const fa = flat(all);
    check(
      "F301",
      "最近の動きは記録した時刻の新しい順に5件で、同じ人の続けての写真を1行にまとめ（間に挟まる・日をまたぐと切る）、取り消し・削除系とステータスの変更と表示名の無い人のメールを出さず、ゲームの追加は➕・遊んだ記録は🎮",
      f5.length === 5 &&
        f5[0].label === "写真を4枚投稿" && f5[0].targetName === "G1" &&
        f5[1].label === "写真を投稿" && f5[1].actorName === "メンバー" &&
        f5[2].kind === "game.added" && f5[2].emoji === "➕" &&
        f5[3].kind === "play.session" && f5[3].emoji === "🎮" && f5[3].label === "最近のゲーム を 30分" && f5[3].actorName?.includes("メンバー") === true &&
        f5[4].label === "写真を投稿" &&
        five.length === 1 && five[0].label === "今日" &&
        !fa.some((e) => ["photo.deleted", "album.deleted", "game.removed", "game.interest_removed", "game.status_changed"].includes(e.kind)) &&
        !fa.some((e) => (e.actorName ?? "").includes("@")) &&
        fa.length === 8 && all.map((d) => d.label).join(",") === "今日,昨日" && all[1].entries.length === 1,
      { five: five.map((d) => [d.label, d.entries.map((e) => `${e.emoji}${e.label}/${e.actorName}`)]), all: all.map((d) => [d.label, d.entries.length]) }
    );
  } catch (e) {
    check("F301x", "最近の動きの確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.activityLog.deleteMany({ where: { groupId: group.id } }).catch(() => {});
    await db.group.delete({ where: { id: group.id } }).catch(() => {});
    await db.user.delete({ where: { id: nameless.id } }).catch(() => {});
  }
}

// ── ホームの「みんなの動き」（所属グループすべて。2026-10-21 ユーザー判断） ──
// 渡したグループの動きだけを混ぜて新しい順に並べ、各行にグループ名を添える。同じ人の写真のまとめは**グループをまたがない**
// （別のグループへの投稿を「写真を2枚投稿」とまとめると、どちらのグループか分からなくなる）
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true } });
  const groupA = await db.group.create({ data: { name: `みんなの動きA-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  const groupB = await db.group.create({ data: { name: `みんなの動きB-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  const groupC = await db.group.create({ data: { name: `みんなの動きC-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  try {
    const base = Date.now();
    const log = (groupId: string, kind: string, minutesAgo: number, targetName: string) =>
      db.activityLog.create({
        data: { kind, targetId: randomUUID(), targetName, groupId, actorId: owner!.id, createdAt: new Date(base - minutesAgo * 60000), occurredAt: new Date(base - minutesAgo * 60000) },
      });
    await log(groupA.id, "photo.created", 1, "A1");
    await log(groupB.id, "photo.created", 2, "B1"); // 同じ人・同じ日でもグループが違うのでまとめない
    await log(groupA.id, "album.created", 3, "Aのアルバム");
    await log(groupC.id, "album.created", 0, "渡していないグループ"); // 渡していないグループは出さない
    const days = await getRecentActivityForGroups([{ id: groupA.id, name: groupA.name }, { id: groupB.id, name: groupB.name }], 8);
    const rows = days.flatMap((d) => d.entries);
    check(
      "F309",
      "ホームの「みんなの動き」は渡したグループの動きだけを新しい順に混ぜ、各行にグループ名を添え、写真のまとめはグループをまたがない",
      rows.length === 3 &&
        rows[0].label === "写真を投稿" && rows[0].groupName === groupA.name &&
        rows[1].label === "写真を投稿" && rows[1].groupName === groupB.name &&
        rows[2].kind === "album.created" && rows[2].groupName === groupA.name &&
        !rows.some((r) => r.targetName === "渡していないグループ"),
      rows.map((r) => `${r.label}/${r.groupName}/${r.targetName}`)
    );
  } catch (e) {
    check("F309x", "みんなの動きの確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    for (const g of [groupA, groupB, groupC]) {
      await db.activityLog.deleteMany({ where: { groupId: g.id } }).catch(() => {});
      await db.group.delete({ where: { id: g.id } }).catch(() => {});
    }
  }
}

// ── 「ゲーム提案」→「ウィッシュリスト」の言い方（2026-10-18 ユーザー判断） ──
// グループ画面の「最近の動き」に出る行の文言。投票・採用（「提案に投票」「提案が通った」）は仕組みの言い方なのでそのまま
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true } });
  const group = await db.group.create({ data: { name: `ウィッシュリスト-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  try {
    await db.activityLog.create({ data: { kind: "proposal.created", targetId: randomUUID(), targetName: "候補のゲーム", groupId: group.id, actorId: owner!.id, occurredAt: new Date() } });
    const entry = (await getRecentActivity(group.id)).flatMap((d) => d.entries)[0];
    check("F303", "ウィッシュリストに入れた出来事は「ウィッシュリストに追加」と出る（「ゲームを提案」ではない）", entry?.label === "ウィッシュリストに追加" && entry?.emoji === "💡", { label: entry?.label, emoji: entry?.emoji });
  } catch (e) {
    check("F303x", "ウィッシュリストの言い方の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.activityLog.deleteMany({ where: { groupId: group.id } }).catch(() => {});
    await db.group.delete({ where: { id: group.id } }).catch(() => {});
  }
}

// ── 最安値の通知がウィッシュリスト（提案）も見張る（2026-10-19 ユーザー判断） ──
// cron のハンドラを直接呼び、外部（ITAD・Discord）は fetch を差し替えて決め打ちで返す。
// HTTP 経由だと Discord の失敗を狙って起こせないため。ITAD はこのテストのゲームにだけ値を返す
// （他のグループの記録を書き換えないように。それ以外は 404 で「取れなかった」扱い）
{
  const owner = await db.user.findFirst({ where: { email: "admin@example.com" }, select: { id: true, name: true } });
  const nameless = await db.user.create({ data: { email: `price-nameless-${randomUUID().slice(0, 6)}@example.com`, name: null } });
  const group = await db.group.create({ data: { name: `最安値の通知-${randomUUID().slice(0, 6)}`, ownerId: owner!.id } });
  const APP_BOTH = 9100031; // ゲームリスト（プレイ予定）とウィッシュリストの両方に入っている
  const APP_NEW = 9100032; // ウィッシュリストだけ・前回の記録なし（基準値を記録するだけ）
  const APP_ACCEPTED = 9100033; // 採用済みの提案（見張らない）
  const myApps = new Set([APP_BOTH, APP_NEW, APP_ACCEPTED]);
  const CHANNEL = "900000000000000099";
  const saved = { itad: process.env.ITAD_API_KEY, bot: process.env.DISCORD_BOT_TOKEN, cron: process.env.CRON_SECRET };
  const realFetch = globalThis.fetch;
  let failDiscord = false;
  const posts: string[] = [];
  try {
    process.env.ITAD_API_KEY = "test-itad";
    process.env.DISCORD_BOT_TOKEN = "test-bot";
    process.env.CRON_SECRET = "test-cron";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("isthereanydeal.com/games/lookup")) {
        const appid = Number(new URL(url).searchParams.get("appid"));
        if (!myApps.has(appid)) return new Response("{}", { status: 404 });
        return Response.json({ found: true, game: { id: `itad-${appid}`, slug: `slug-${appid}` } });
      }
      if (url.includes("isthereanydeal.com/games/historylow")) {
        return Response.json([{ low: { price: { amount: 3200 }, shop: { name: "Steam" }, cut: 60 } }]);
      }
      if (url.includes(`discord.com/api/v10/channels/${CHANNEL}/messages`) || (url.includes("discord.com") && url.includes(CHANNEL))) {
        if (failDiscord) return new Response("{}", { status: 500 });
        posts.push(JSON.parse(String(init?.body ?? "{}")).content ?? "");
        return Response.json({ id: "m" });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const run = async () => (await checkWishlistPrices(new Request("http://x/api/cron/check-wishlist-prices", { headers: { authorization: "Bearer test-cron" } }))).json();

    await db.groupNotificationTarget.create({ data: { groupId: group.id, kind: "PRICE_DROP", channelId: CHANNEL } });
    const game = await db.groupGame.create({
      data: { groupId: group.id, title: "両方に入っているゲーム", steamAppId: APP_BOTH, status: "WISHLIST", addedById: owner!.id, lastKnownLowPrice: 6000 },
    });
    const mkProposal = (steamAppId: number, title: string, proposedById: string, lastKnownLowPrice: number | null, status: "PENDING" | "ACCEPTED" = "PENDING") =>
      db.groupGameProposal.create({ data: { groupId: group.id, steamAppId, title, proposedById, lastKnownLowPrice, status } });
    const both = await mkProposal(APP_BOTH, "提案側の名前", owner!.id, 5000);
    const both2 = await mkProposal(APP_BOTH, "提案側の名前", nameless.id, 5500);
    const fresh = await mkProposal(APP_NEW, "初めてのゲーム", owner!.id, null);
    const accepted = await mkProposal(APP_ACCEPTED, "採用済みのゲーム", owner!.id, 9000, "ACCEPTED");
    const lows = async () => {
      const [g, p] = await Promise.all([
        db.groupGame.findUnique({ where: { id: game.id }, select: { lastKnownLowPrice: true } }),
        db.groupGameProposal.findMany({ where: { id: { in: [both.id, both2.id, fresh.id, accepted.id] } }, select: { id: true, lastKnownLowPrice: true } }),
      ]);
      const byId = new Map(p.map((x) => [x.id, x.lastKnownLowPrice]));
      return { game: g?.lastKnownLowPrice, both: byId.get(both.id), both2: byId.get(both2.id), fresh: byId.get(fresh.id), accepted: byId.get(accepted.id) };
    };

    // 1回目：Discordが落ちている → 値下がりは送れず、記録も進めない（次の日に送り直す）。前回の記録が無いものは基準値だけ記録する
    failDiscord = true;
    const failedRun = await run();
    const afterFail = await lows();
    // 2回目：Discordが戻った → 同じゲームは1通だけ（ゲームリストの名前・誰のウィッシュリストか）
    failDiscord = false;
    const okRun = await run();
    const afterOk = await lows();
    const sent = [...posts];
    // 3回目：もう下がっていないので送らない
    const againRun = await run();
    check(
      "F305",
      "最安値の通知はウィッシュリスト（採用前の提案）も見張り、同じゲームは1通にまとめて誰のウィッシュリストかを添える。Steam のストアページ（枠あり）と ITAD（枠なし）のリンクを付ける。送れなかったら記録を進めず次で送り直し、採用済みは見張らない",
      failedRun.failed === 1 && failedRun.notified === 0 &&
        afterFail.game === 6000 && afterFail.both === 5000 && afterFail.both2 === 5500 && afterFail.fresh === 3200 &&
        okRun.notified === 1 && sent.length === 1 &&
        sent[0].includes("**両方に入っているゲーム**") && sent[0].includes("¥3,200") &&
        sent[0].includes(`📝 ${owner!.name ?? "メンバー"}、メンバーのウィッシュリスト`) && !sent[0].includes("@example.com") &&
        // Steam のストアページはプレビューの枠を出し（裸の URL）、ITAD は <> で囲んで枠を出さない（2026-11-29 ユーザー判断）
        sent[0].split("\n").includes(`🛒 Steam: https://store.steampowered.com/app/${APP_BOTH}/`) &&
        sent[0].split("\n").includes(`💰 ITAD: <https://isthereanydeal.com/game/slug-${APP_BOTH}/info/>`) &&
        afterOk.game === 3200 && afterOk.both === 3200 && afterOk.both2 === 3200 && afterOk.accepted === 9000 &&
        againRun.notified === 0 && posts.length === 1,
      { failedRun, afterFail, okRun, afterOk, sent, againRun }
    );

    // 送れた回だけ「最安値を更新」が活動の記録に1行残り、最近の動きに値段つきで出る（2026-10-21 ユーザー判断）
    const priceLogs = await db.activityLog.findMany({ where: { groupId: group.id, kind: "game.price_dropped" } });
    const recentPrice = (await getRecentActivity(group.id, 10)).flatMap((d) => d.entries).filter((e) => e.kind === "game.price_dropped");
    check(
      "F310",
      "最安値の通知を送れたときだけ「最安値を更新」が活動の記録に1行残り（送れなかった回・もう下がっていない回は残らない）、最近の動きに値段とお店つきで出る",
      priceLogs.length === 1 && priceLogs[0].targetId === game.id && priceLogs[0].targetName === "両方に入っているゲーム" && priceLogs[0].actorId === null &&
        recentPrice.length === 1 && recentPrice[0].label === "最安値を更新" && recentPrice[0].note === "¥3,200（Steam）",
      { priceLogs: priceLogs.map((l) => ({ targetId: l.targetId === game.id, targetName: l.targetName, detail: l.detail })), recentPrice: recentPrice.map((e) => [e.label, e.note]) }
    );
  } catch (e) {
    check("F305x", "最安値の通知の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of [["ITAD_API_KEY", saved.itad], ["DISCORD_BOT_TOKEN", saved.bot], ["CRON_SECRET", saved.cron]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await db.activityLog.deleteMany({ where: { groupId: group.id } }).catch(() => {});
    await db.group.delete({ where: { id: group.id } }).catch(() => {});
    await db.user.delete({ where: { id: nameless.id } }).catch(() => {});
  }
}

// F307: ウィッシュリストのカードの価格。割引中・無料・価格なし・「今が最安値」の4通りと、ITAD の応答の取り出し
{
  const sale = toWishlistPrice({ isFree: false, discountPercent: 50, finalAmount: 4990, initialAmount: 9980 }, 4990);
  const above = toWishlistPrice({ isFree: false, discountPercent: 0, finalAmount: 1000 }, 640);
  const free = toWishlistPrice({ isFree: true, discountPercent: 0, finalAmount: 0 }, null);
  const lowOnly = toWishlistPrice(null, 745);
  const none = toWishlistPrice(null, null);
  // 割引前の値段が今と同じ・安い（壊れた応答）なら取り消し線は出さない
  const oddInitial = toWishlistPrice({ isFree: false, discountPercent: 10, finalAmount: 1000, initialAmount: 1000 }, null);
  const ok = [{ id: "g1", deals: [{ shop: { id: 35, name: "GOG" }, storeLow: { amount: 100 } }, { shop: { id: 61, name: "Steam" }, storeLow: { amount: 990 } }] }];
  const parsed = {
    steam: parseSteamStoreLow(ok, "g1"),
    otherId: parseSteamStoreLow(ok, "g2"),
    noSteam: parseSteamStoreLow([{ id: "g1", deals: [{ shop: { id: 35 }, storeLow: { amount: 100 } }] }], "g1"),
    notArray: parseSteamStoreLow({ error: "x" }, "g1"),
  };
  check(
    "F307",
    "ウィッシュリストの価格: 最安値と同じなら印が付き、高ければ付かない。割引中は割引前の値段も持つ（今より高いときだけ）。無料は「無料」で印なし、最安値だけでも出し、どちらも無ければ出さない。ITAD の応答からはSteamの storeLow だけを取る",
    sale?.atLow === true && sale.price === 4990 && sale.discountPercent === 50 && sale.originalPrice === 9980 &&
      above?.atLow === false && above.steamLow === 640 && above.originalPrice === null &&
      oddInitial?.originalPrice === null &&
      free?.isFree === true && free.price === 0 && free.atLow === false &&
      lowOnly?.price === null && lowOnly.steamLow === 745 && lowOnly.atLow === false &&
      none === null &&
      parsed.steam === 990 && parsed.otherId === null && parsed.noSteam === null && parsed.notArray === null,
    { sale, above, free, lowOnly, none, oddInitial, parsed }
  );
}

// ── テーマの色（2026-10-22。設定 → プロフィールで選ぶ） ──
// ログイン情報（JWT）に載せるので、載せる・読み直す回（サインイン・update()・1時間ごとの見直し）を jwt コールバックで直接見る。
// update() にはブラウザが好きな値を載せられるので、渡された値ではなく DB を読んでいることも見る（第3引数の session が偽の値）
{
  const mail = `lib-theme-${randomUUID()}@example.com`;
  try {
    const user = await db.user.create({ data: { email: mail, name: "テーマ", provider: "discord", themeColor: "pink" } });
    await db.allowlistEntry.create({ data: { email: mail, note: "lib-checks: テーマ" } });
    const jwt = authOptions.callbacks!.jwt!;
    const signedIn = await jwt({ token: { email: mail }, user: { id: "x", email: mail }, account: { provider: "credentials", providerAccountId: "x", type: "credentials" } } as never);
    await db.user.update({ where: { id: user.id }, data: { themeColor: "green" } });
    const notYet = await jwt({ token: { ...signedIn } } as never);
    const updated = await jwt({ token: { ...signedIn }, trigger: "update", session: { themeColor: "red" } } as never);
    await db.user.update({ where: { id: user.id }, data: { themeColor: "orange" } });
    const rechecked = await jwt({ token: { ...updated, allowCheckedAt: Date.now() - 2 * 60 * 60 * 1000 } } as never);
    // DB に知らない値が入っていても、ログイン情報には使えるテーマしか載せない
    await db.user.update({ where: { id: user.id }, data: { themeColor: "neon" } });
    const unknown = await jwt({ token: { ...signedIn }, trigger: "update" } as never);
    const sessionOld = await authOptions.callbacks!.session!({ session: { user: { email: mail }, expires: "" }, token: { userId: user.id } } as never);
    const sessionNew = await authOptions.callbacks!.session!({ session: { user: { email: mail }, expires: "" }, token: rechecked } as never);
    const got = {
      signedIn: signedIn.themeColor,
      notYet: notYet.themeColor,
      updated: updated.themeColor,
      rechecked: rechecked.themeColor,
      unknown: unknown.themeColor,
      sessionOld: (sessionOld as { user?: { themeColor?: string } }).user?.themeColor,
      sessionNew: (sessionNew as { user?: { themeColor?: string } }).user?.themeColor,
    };
    check(
      "F313",
      "テーマの色はログインの回にログイン情報へ載り、変えた直後の update() と1時間ごとの見直しで DB から読み直す（update() で送られた値は使わない。それ以外の回は DB を見ない。知らない値・載せる前のトークンはブルー）",
      got.signedIn === "pink" && got.notYet === "pink" && got.updated === "green" && got.rechecked === "orange" &&
        got.unknown === "blue" && got.sessionOld === "blue" && got.sessionNew === "orange",
      got
    );
  } catch (e) {
    check("F313x", "テーマの色のログイン情報の確認が途中で例外になった（以降は未確認）", false, (e as Error)?.stack ?? e);
  } finally {
    await db.allowlistEntry.deleteMany({ where: { email: mail } });
    await db.user.deleteMany({ where: { email: mail } });
  }
}

// テーマの色そのもの: どの色でも、その色の背景の上で文字・補助の文字・色の文字・削除の赤・最安値の緑が読め、
// 色のボタンの上の黒い文字も読める（明るさの差 4.5:1 以上）。背景もテーマで色味が変わる（#144）ので、組み合わせごとに見る。
// ブルーは刷新のときに手で決めた値のまま（ロゴのマーク・帯・背景）。globals.css の既定は themeColors.ts の書き写しなので突き合わせる
{
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const INK = "#0b1218"; // accent.ink
  const DANGER = "#ef6461";
  const POSITIVE = "#7cc96b";
  const WARNING = "#e3a83a";
  const low = THEME_COLORS.flatMap((t) => {
    const b = backgroundShades(t.id);
    const pairs: [string, number][] = [
      ["文字/地", ratio(b.text, b.bg)],
      ["文字/パネル", ratio(b.text, b.panel)],
      ["補助の文字/パネル", ratio(b.muted, b.panel)],
      ["色の文字/地", ratio(t.accent, b.bg)],
      ["色の文字/パネル", ratio(t.accent, b.panel)],
      ["黒い文字/色", ratio(INK, t.accent)],
      ["削除/パネル", ratio(DANGER, b.panel)],
      ["最安値/パネル", ratio(POSITIVE, b.panel)],
      ["注意/パネル", ratio(WARNING, b.panel)],
    ];
    return pairs.filter(([, r]) => r < 4.5).map(([what, r]) => `${t.id}:${what}=${r.toFixed(2)}`);
  });
  const blueBg = backgroundShades("blue");
  const blueBgSame =
    blueBg.bg === "#11161d" && blueBg.surface === "#18202a" && blueBg.panel === "#1d2631" && blueBg.border === "#263241" &&
    blueBg.rail === "#0d1218" && blueBg.text === "#dde5ec" && blueBg.muted === "#a3afba";
  // ほかの色の背景は、明るさが今のネイビーとほぼ同じ（色味だけ変えている）。地の色が明るくなると文字の色の前提が崩れる
  const lightness = (hex: string) => lum(hex);
  const drift = THEME_COLORS.filter((t) => t.id !== "blue").map((t) => Math.abs(lightness(backgroundShades(t.id).bg) - lightness(blueBg.bg)));
  const blue = themeShades("blue");
  const bgDistinct = new Set(THEME_COLORS.map((t) => backgroundShades(t.id).bg)).size;
  const blueSame =
    blue.markHi === "#7cc8f5" && blue.markLo === "#4a9fe0" && blue.markRim === "#c9ecff" && blue.markRim2 === "#e6f6ff" &&
    blue.markBackA === "#4a7fa8" && blue.markBackB === "#2f5674" && blue.bannerFrom === "#10202f";
  // globals.css の :root（既定）の宣言を「名前:値」に直して比べる
  const css = readFileSync(new URL("../../apps/web/src/app/globals.css", import.meta.url), "utf8");
  const rootBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
  const cssDecl = rootBlock
    .split(";")
    .map((d) => d.replace(/\/\*[\s\S]*?\*\//g, "").trim().replace(/\s*:\s*/, ":"))
    .filter(Boolean)
    .join(";");
  const ids = new Set(THEME_COLORS.map((t) => t.id));
  check(
    "F314",
    "テーマの色はどれも、その色の背景の上で文字・補助の文字・色の文字・削除・最安値・注意が 4.5:1 以上で、色のボタンの上の黒い文字も読める。6色とも色も背景も違い、背景の明るさは今のネイビーから動かない。ブルーはロゴのマークも背景も元の色のままで、globals.css の既定と themeColors.ts が一致している",
    low.length === 0 && blueSame && blueBgSame && ids.size === 6 && bgDistinct === 6 && Math.max(...drift) < 0.002 && cssDecl === themeCssDeclarations("blue"),
    { low, blueSame, blueBgSame, bgDistinct, drift, cssDecl, expected: themeCssDeclarations("blue") }
  );
}

// /admin の「サーバーの実行環境」: Node.js の版が、系統ごとの修正版以上かの判定（2026-10-22。lib/nodeRuntime.ts）。
// 同じ系統で patch だけ古い・minor が新しい・別の系統・表に無い系統・壊れた文字列を見る
{
  const cases: [string, string][] = [
    ["v22.22.2", "outdated"],
    ["v22.23.3", "outdated"],
    ["v22.23.4", "patched"],
    ["v22.24.0", "patched"],
    ["v24.22.0", "outdated"],
    ["24.22.1", "patched"],
    ["v26.12.1", "patched"],
    ["v26.11.9", "outdated"],
    ["v20.19.0", "unknown"],
    ["nightly", "unknown"],
  ];
  const wrong = cases.map(([v, want]) => [v, want, nodeVersionStatus(v).state]).filter(([, want, got]) => want !== got);
  check("F316", "Node.js の版の判定: 系統ごとの修正版より古ければ「修正前」、同じか新しければ「修正済み」、表に無い系統や読めない版は「判定できない」", wrong.length === 0, wrong);
}

// ── パッチノート（content/patchNotes.ts）の形と、Discord の埋め込みの上限 ──
// 書き足すのは手作業なので、版の並び・package.json との食い違い・埋め込みの上限超えをここで止める。
// 上限は Discord の資料を開けなかったため（開発環境から繋がらない）、Bot が使っている @discordjs/builders の
// 検査（題名・欄の名前 256・欄の中身 1024・欄 25 個・色 0〜16777215）にそのまま通す。合計 6000 はその embedLength で数える
{
  const semver = (v: string) => v.split(".").map(Number);
  const cmp = (a: string, b: string) => {
    const [x, y] = [semver(a), semver(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  };
  const bad: string[] = [];
  PATCH_NOTES.forEach((n, i) => {
    if (!/^\d+\.\d+\.\d+$/.test(n.version)) bad.push(`${n.version}: 版の書き方`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(n.date)) bad.push(`${n.version}: 日付の書き方`);
    if (n.added.length + n.changed.length + n.fixed.length === 0) bad.push(`${n.version}: 中身が空`);
    const next = PATCH_NOTES[i + 1];
    if (next && cmp(n.version, next.version) <= 0) bad.push(`${n.version} の次が ${next.version}（新しい順になっていない）`);
    if (next && n.date < next.date) bad.push(`${n.version} の日付 ${n.date} が次の ${next.date} より古い`);
  });
  const pkgs = ["package.json", "apps/web/package.json", "apps/bot/package.json", "packages/db/package.json"].map(
    (f) => [f, JSON.parse(readFileSync(f, "utf8")).version] as const
  );
  for (const [f, v] of pkgs) if (v !== CURRENT_VERSION) bad.push(`${f} の version が ${v}（パッチノートの先頭は ${CURRENT_VERSION}）`);
  check(
    "F342",
    "パッチノートが新しい順に並び、版と日付の書き方が揃い、中身が空でなく、package.json（4つ）の version が先頭の版と同じ",
    bad.length === 0,
    bad
  );

  const over: string[] = [];
  for (const n of PATCH_NOTES) {
    const embed = buildReleaseEmbed(n, "https://example.com/");
    try {
      // **検査は設定の関数（setTitle・addFields など）の中で走る。** `new EmbedBuilder(embed)` とまとめて渡すと何も検査されず、
      // 1欄を1100字にしても通った（壊し確認で分かった）ので、1項目ずつ設定し直す
      const b = new EmbedBuilder().setTitle(embed.title).setColor(embed.color ?? null).addFields(...(embed.fields ?? []));
      if (embed.url) b.setURL(embed.url);
      if (embed.footer) b.setFooter(embed.footer);
      const json = b.toJSON();
      if (embedLength(json) > 6000) over.push(`v${n.version}: 合計 ${embedLength(json)} 文字`);
    } catch (e) {
      over.push(`v${n.version}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    if (embed.url !== "https://example.com/updates") over.push(`v${n.version}: リンクが ${embed.url}`);
  }
  check("F343", "どの版のパッチノートも、Discord の埋め込みの上限に収まり、題名が「更新履歴」のページへのリンクになる", over.length === 0, over);
}

// ── 画面の部品のファイルを読み込めなかったときの立て直し（2026-11-26。lib/chunkError.ts） ──
// ChunkLoadError だけを見分け、自動の読み直しは1分に1回まで（ファイルが本当に無いときに止まらなくならない）
{
  const { isChunkLoadError, reloadOnceForChunkError, CHUNK_RELOAD_KEY } = await import("../../apps/web/src/lib/chunkError");
  const chunkErr = Object.assign(new Error("Loading chunk 9008 failed.\n(error: https://example.com/_next/static/chunks/9008-x.js)"), { name: "ChunkLoadError" });
  const recognized = [
    isChunkLoadError(chunkErr),
    isChunkLoadError(new Error("Loading chunk 9008 failed.")),
    isChunkLoadError(new Error("Loading CSS chunk app-layout failed.")),
    // name が失われても、ファイル名に / ( [ が入るメッセージを見分ける
    isChunkLoadError(new Error("Loading chunk app/(main)/groups/[groupId]/page failed.")),
    !isChunkLoadError(new Error("An error occurred in the Server Components render.")),
    !isChunkLoadError(new Error("Load failed")),
    !isChunkLoadError(null),
  ];
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  let reloads = 0;
  const reload = () => void reloads++;
  const t0 = 1_700_000_000_000;
  const first = reloadOnceForChunkError({ storage, reload, now: t0 });
  const again = reloadOnceForChunkError({ storage, reload, now: t0 + 30_000 });
  const later = reloadOnceForChunkError({ storage, reload, now: t0 + 61_000 });
  const noStorage = reloadOnceForChunkError({ storage: null, reload, now: t0 + 200_000 });
  const throwing = reloadOnceForChunkError({
    storage: { getItem: () => { throw new Error("blocked"); }, setItem: () => {} },
    reload,
    now: t0 + 300_000,
  });
  check(
    "F368",
    "画面の部品のファイルを読み込めなかったエラー（ChunkLoadError）だけを見分け、自動の読み直しは1分に1回まで（保存できない環境では自動では読み直さない）",
    recognized.every(Boolean) && first && !again && later && !noStorage && !throwing && reloads === 2 && store.get(CHUNK_RELOAD_KEY) === String(t0 + 61_000),
    { recognized, first, again, later, noStorage, throwing, reloads }
  );
}

// ── 操作に失敗したときに画面へ出す文（2026-12-28。lib/apiError.ts） ──
{
  const { apiErrorMessage, clientErrorMessage } = await import("../../apps/web/src/lib/apiError");
  const F = "追加に失敗しました";
  const got = [
    [apiErrorMessage(409, { error: "このゲームは既にリストに追加されています" }, F), "このゲームは既にリストに追加されています"],
    [apiErrorMessage(403, { error: "他の人の分はグループのオーナーだけが変えられます" }, F), "他の人の分はグループのオーナーだけが変えられます"],
    [apiErrorMessage(403, { error: "forbidden" }, F), "この操作をする権限がありません。グループのオーナーに確認してください。"],
    [apiErrorMessage(401, { error: "unauthorized" }, F), "ログインが切れています。ページを開き直して、もう一度ログインしてください。"],
    [apiErrorMessage(404, { error: "not found" }, F), F],
    [apiErrorMessage(400, { error: { fieldErrors: {} } }, F), F],
    [apiErrorMessage(500, null, F), F],
    [clientErrorMessage(new Error("動画が長すぎます"), F), "動画が長すぎます"],
    ...["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."].map((m) => [
      clientErrorMessage(new TypeError(m), F), "通信できませんでした。電波の良い場所で、もう一度試してください。",
    ]),
    [clientErrorMessage(new TypeError("x is not a function"), F), F],
    [clientErrorMessage("forbidden", F), F],
  ];
  const wrong = got.filter(([a, b]) => a !== b);
  check("F369", "操作に失敗したときの文は、API の日本語の理由はそのまま、英語や検査の中身は出さずに、権限・ログイン切れ・圏外で次の一手が分かる文にする", wrong.length === 0, wrong);
}

// ── ゲームの検索は2つの検索元を合わせる（2027-01-01。lib/steam.ts） ──
// 片方だけが落ちた状態は、ホスト単位で落とす fetch-stub では作れない（どちらも store.steampowered.com）ので、ここで見る
{
  const { mergeSteamResults, parseSteamSuggest, searchSteamGames } = await import("../../apps/web/src/lib/steam");
  const g = (appId: number) => ({ appId, name: `g${appId}`, thumbnail: "https://example.com/t.jpg" });
  const ids = (list: { appId: number }[]) => list.map((r) => r.appId).join(",");
  const merged = {
    // storesearch の先頭は、候補表示の並びが違っても変わらない
    keepsOrder: ids(mergeSteamResults([1, 2, 3].map(g), [3, 1].map(g))),
    // 候補表示にしか無いものは、候補表示で次に並ぶものの直前に入る
    inserts: ids(mergeSteamResults([1, 2].map(g), [8, 9, 1, 7, 2, 6].map(g))),
    onlySuggest: ids(mergeSteamResults([], [5, 4].map(g))),
  };
  check("F381", "検索の2つの結果を合わせるとき、元の検索の並びは変えず、候補表示にしか無いゲームだけを差し込む", merged.keepsOrder === "1,2,3" && merged.inserts === "8,9,1,7,2,6" && merged.onlySuggest === "5,4", merged);

  const row = (key: string, name: string) =>
    `<a class="match" data-ds-appid="1,2" data-ds-itemkey="${key}" href="#"><div class="match_name">${name}</div><div class="match_img"><img src="https://example.com/a.jpg?a=1&amp;b=2"></div></a>`;
  const parsed = parseSteamSuggest(row("App_10", "Tom &amp; Jerry&#039;s &quot;X&quot;") + row("Sub_20", "パッケージ") + row("Bundle_30", "バンドル"));
  check("F382", "候補表示の HTML からゲームだけを取り出し（パッケージ・バンドルは除く）、名前の記号を元に戻す", JSON.stringify(parsed) === JSON.stringify([{ appId: 10, name: `Tom & Jerry's "X"`, thumbnail: "https://example.com/a.jpg?a=1&b=2" }]), parsed);

  const realFetch = globalThis.fetch;
  const realError = console.error;
  const run = async (storeOk: boolean, suggestOk: boolean) => {
    globalThis.fetch = (async (input: string) => {
      const isStore = String(input).includes("/api/storesearch");
      if (isStore ? !storeOk : !suggestOk) throw new TypeError("fetch failed");
      return isStore
        ? new Response(JSON.stringify({ items: [{ id: 1, name: "a", type: "app", tiny_image: "https://example.com/a.jpg" }] }))
        : new Response(row("App_10", "b"));
    }) as typeof fetch;
    return searchSteamGames("x").then(ids, () => "例外");
  };
  let got: string[] = [];
  try {
    console.error = () => {};
    got = [await run(true, true), await run(true, false), await run(false, true), await run(false, false)];
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
  check("F383", "ゲームの検索は、2つの検索元の片方が落ちてももう片方の結果を返し、両方落ちたときだけ失敗になる", JSON.stringify(got) === JSON.stringify(["1,10", "1", "10", "例外"]), got);
}

await db.$disconnect();
console.log(JSON.stringify(rows));
