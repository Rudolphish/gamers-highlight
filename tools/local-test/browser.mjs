// B: 実ブラウザで主要ページを開き、ページ例外・ハイドレーションエラーを拾う。
import { randomUUID } from "node:crypto";
import { encode } from "next-auth/jwt";
import { writeResults } from "./_results.mjs";
import { watchPageErrors, writePageErrors } from "./_pageerrors.mjs";
import { fileURLToPath } from "node:url";
import { FILTERED, SHARD, makeBlockGate } from "./_only.mjs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const SECRET = process.env.NEXTAUTH_SECRET ?? "local-integration-test-secret";
const ids = JSON.parse(process.env.SEED_IDS);
const EXECUTABLE = process.env.CHROMIUM_PATH;

// **playwright-core が無いときに「スキップして exit 0」してはいけない。**
// 以前はそうしていた（依存に入れていなかったため）が、そのせいで run-all.mjs 経由だと
// **1件も流していないのに OK と出る**。CI に載せる以上、いちばん避けたいのがこれなので
// 落とす。いまは root の devDependencies に入っているので、ここに来る＝インストールが
// 壊れている。
let chromium;
try {
  ({ chromium } = await import("playwright-core"));
} catch (e) {
  console.error("playwright-core を読み込めませんでした。`pnpm install` を実行してください。");
  console.error(e.message);
  process.exit(1);
}

// アプリの不具合ではないと分かっている失敗は無視する。
//   - Google Fonts: サンドボックスから外へ出られないので必ず失敗する
//   - _next/image で模擬R2（127.0.0.1:9100）を指すもの: next.config.js の remotePatterns は
//     httpのlocalhostを許可していないため必ず400になる。本番のR2は https の pub-*.r2.dev で
//     許可済みなので、**これはローカル環境の都合であってアプリの問題ではない**。
//     そのぶん「画像が実際に表示されるか」はローカルでは確認できない（README参照）。
//   - 「Failed to fetch RSC payload ... Falling back to browser navigation」:
//     先読みが中断されたときに出る。このハーネスはページを次々に開いて閉じるので、
//     飛ばした先読みが途中で切れる。Next.js側は通常のページ遷移に切り替えて処理を続けるため
//     ユーザーには影響しない（実際に出たり出なかったりで、再実行すると消えた）。
const IGNORED = [
  /fonts\.googleapis\.com/,
  /fonts\.gstatic\.com/,
  /_next\/image\?url=http%3A%2F%2F127\.0\.0\.1%3A9100/,
  /Failed to fetch RSC payload/,
  //   - YouTubeのサムネイル（i.ytimg.com）など: サンドボックスから外へ出られないので必ず失敗する
  //     （埋め込み本体は youtube.com/embed。そこから出るエラーは下の THIRD_PARTY_FRAMES で除く）。**アプリ側は
  //     iframeのsrcを組み立てるだけ**なので、ここで確認できるのはURLが正しいことまで。
  //     実際に再生できるかは本番でしか見られない（README参照）。
  /youtube-nocookie\.com/,
  /i\.ytimg\.com/,
];

// **埋め込んだ YouTube の中から出たコンソールのエラーは数えない。** 関連動画は `youtube.com/embed` の iframe で、
// 手元は外へ出られないので読み込まれないが、**CIは外へ出られるので本物のプレーヤーが動く。**
// そのプレーヤーが iframe で許されていない機能を呼ぶと、Chrome が
// 「Permissions policy violation: compute-pressure is not allowed in this document.」のように出す
// （2026-10-20 に CI の B08 がこれで落ちた。B08 の提案は採用済みで、動画のあるゲーム詳細へ転送される）。
// アプリが直せるものではなく、YouTube 側の更新次第で出たり出なかったりする。判定は**出どころ（location）で**行う
// （文言で消すと、同じ文言をアプリが出したときまで見逃す）
const THIRD_PARTY_FRAMES = [/^https:\/\/(www\.)?youtube(-nocookie)?\.com\//, /^https:\/\/[^/]*\.(ytimg|googlevideo)\.com\//];

/** 数えなくてよいコンソールのエラーか（アプリの不具合ではないと分かっているもの） */
function isIgnoredConsole(m) {
  const text = m.text();
  const from = m.location()?.url ?? "";
  if (IGNORED.some((re) => re.test(text))) return true;
  if (text.includes("Failed to load resource") && IGNORED.some((re) => re.test(from))) return true;
  return THIRD_PARTY_FRAMES.some((re) => re.test(from));
}

const targets = [
  ["B01", "ホーム", "/"],
  ["B02", "アルバム一覧", "/albums"],
  ["B03", "アルバム詳細", `/albums/${ids.albumId}`],
  ["B04", "未分類の投稿", "/albums/unclassified"],
  ["B05", "グループ一覧", "/groups"],
  ["B06", "グループ詳細", `/groups/${ids.groupId}`],
  ["B07", "ゲーム詳細", `/groups/${ids.groupId}/games/${ids.gameId}`],
  ["B08", "提案詳細", `/groups/${ids.groupId}/proposals/${ids.proposalId}`],
  ["B09", "アップロード", "/upload"],
  ["B10", "検索", "/search"],
  ["B11", "マニュアル", "/manual"],
  ["B12", "設定・プロフィール", "/settings/profile"],
  ["B13", "設定・許可リスト", "/settings/allowlist"],
  ["B14", "設定・Discord連携", "/settings/discord"],
  ["B15", "管理・使用量", "/admin"],
  ["B16", "管理・ユーザー", "/admin/users"],
  ["B17", "管理・招待リンク", "/admin/invites"],
  ["B18", "管理・メディア一覧", "/admin/media"],
  ["B19", "管理・エラー", "/admin/errors"],
  ["B19b", "管理・活動カレンダー", "/admin/activity"],
  ["B19c", "更新履歴", "/updates"],
  ["B19d", "管理・更新のお知らせ", "/admin/release-notes"],
];

// ── ページを開いて、操作してよい状態まで待つ（2026-11-03 テストの時間の見直し・段階B） ──
// 以前は goto の `waitUntil: "networkidle"`（通信が 500ms 途切れるまで待つ）で、1ページ平均 0.75 秒かかっていた。
// load で止めると 0.15 秒だが、それだと「画面が React に引き継がれる前（ハイドレーション前）に押してしまう」
// 「部品が後から取りに行くデータ（価格など）が出る前に測ってしまう」ことがある。そこで次の2つを待つ（平均 0.36 秒）:
//   1. main（無ければ body）が React に引き継がれた印（`__reactFiber…` のキー）が付く
//   2. そのページから出た通信が 150ms 途切れる（networkidle と同じ考えで、窓を 500ms → 150ms に縮めた）
// 通信は page ごとに数える（`trackRequests`）。最初に呼んだ goto より前の通信は数えないが、そこで初めて開くので問題ない
const inflightOf = new WeakMap();
function trackRequests(page) {
  let inflight = inflightOf.get(page);
  if (inflight) return inflight;
  inflight = new Set();
  inflightOf.set(page, inflight);
  page.on("request", (r) => inflight.add(r));
  page.on("requestfinished", (r) => inflight.delete(r));
  page.on("requestfailed", (r) => inflight.delete(r));
  // 遷移すると前のページの通信は終わりの知らせが来ないことがあるので、数え直す
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) inflight.clear();
  });
  return inflight;
}
async function settle(page, { quietMs = 150, timeout = 30000 } = {}) {
  const inflight = trackRequests(page);
  const deadline = Date.now() + timeout;
  await page.waitForFunction(
    () => {
      const el = document.querySelector("main") ?? document.body;
      return !!el && Object.keys(el).some((k) => k.startsWith("__reactFiber"));
    },
    null,
    { timeout },
  );
  let quietSince = Date.now();
  while (Date.now() - quietSince < quietMs) {
    if (inflight.size > 0) quietSince = Date.now();
    if (Date.now() > deadline) throw new Error(`settle: ${timeout}ms 待っても通信が途切れない（${[...inflight].map((r) => r.url()).slice(0, 2).join(" ")}）`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** `page.goto(url, { waitUntil: "networkidle" })` の代わり。goto の戻り値（レスポンス）をそのまま返す */
async function gotoSettled(page, url, { timeout = 30000, ...opts } = {}) {
  trackRequests(page);
  const res = await page.goto(url, { ...opts, waitUntil: "load", timeout });
  await settle(page, { timeout });
  return res;
}
/**
 * 画面ごとに独立した確認（文字の濃さ・はみ出し・部品の高さなど、開いて測るだけのもの）を、ページを n 枚使って並べて流す（段階B）。
 * 1画面ずつ順に開くと、14〜24画面で10〜30秒かかっていた。**終わる順番は決まらない**ので、結果を位置で見る確認には使わない。
 * データを書き換える操作・ほかの画面の状態に頼る操作にも使わない
 */
async function forEachPage(ctx, paths, fn, n = 3) {
  const queue = [...paths];
  const pages = await Promise.all(Array.from({ length: Math.min(n, queue.length) }, () => ctx.newPage()));
  try {
    // 1つが落ちても残りの終わりを待ってから閉じる（走っている途中で閉じると、別の例外が後から出て紛れる）
    const results = await Promise.allSettled(
      pages.map(async (p) => {
        for (let path = queue.shift(); path !== undefined; path = queue.shift()) await fn(p, path);
      }),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    await Promise.all(pages.map((p) => p.close().catch(() => {})));
  }
}
/** `page.reload({ waitUntil: "networkidle" })` の代わり */
async function reloadSettled(page) {
  trackRequests(page);
  await page.reload({ waitUntil: "load" });
  await settle(page);
}

// `--no-sandbox` を付けている。開くのは自分のローカルサーバーだけで外部のページは
// 一切踏まないため、サンドボックスで守る対象が無い。逆に付けないと環境側の都合で
// 起動できないことがある（rootで動くコンテナ、Ubuntu 24.04 の
// apparmor による unprivileged userns の制限など）。**確認したいのはアプリの挙動**なので、
// 環境ごとに起動可否が変わる要因は消しておく。
const browser = await chromium.launch({
  args: ["--no-sandbox"],
  ...(EXECUTABLE ? { executablePath: EXECUTABLE } : {}),
});
const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
await context.addCookies([
  {
    name: "next-auth.session-token",
    value: await encode({
      token: { name: "admin", email: "admin@example.com", sub: "admin@example.com" },
      secret: SECRET,
      maxAge: 3600,
    }),
    domain: "127.0.0.1",
    path: "/",
    httpOnly: true,
  },
]);

// 絞り込み（BROWSER_ONLY。_only.mjs）。区画は行頭の `if (block()) {` 〜 行頭の `}`
const block = makeBlockGate(fileURLToPath(import.meta.url), targets.map(([id]) => id));

const rows = [];
for (const [id, label, path] of targets.filter(([id]) => block.outside(id))) {
  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    if (isIgnoredConsole(m)) return;
    problems.push(text.slice(0, 140));
  });

  const res = await gotoSettled(page, BASE + path, { timeout: 30000 })
    .catch((e) => (problems.push(`遷移失敗: ${e.message}`.slice(0, 120)), null));

  // 遅れて出るエラー（ハイドレーション後の例外など）も拾えるよう、判定の前に少し待つ
  await page.waitForTimeout(500);

  rows.push({
    id,
    item: `ブラウザで開いて例外が出ない: ${label}`,
    expected: "200 / 例外なし",
    actual: `${res?.status() ?? "—"} / ${problems.length}件`,
    ok: res?.status() === 200 && problems.length === 0,
    note: problems.join(" | ").slice(0, 200),
  });
  await page.close();
}

// ── ゲーム一覧のフィルタ初期状態 ──
// サーバーは全件を描画し、絞り込みはハイドレーション後にクライアントで効く。
// curlでは確認できないのでここで見る。
if (block()) {
  const page = await context.newPage();
  // **ブロックごと try/catch で包む。** 途中のクリックで止まると、以降のスイートが1件も走らずに落ちる
  // （デザイン刷新の段階5の壊し確認で、ゲームのタブが出ない版を流したら実際にそうなった。docs/lessons.md）
  const BLOCK = {
    B20: "ゲーム一覧の初期フィルタが「プレイ中」「プレイ予定」だけ",
    B21: "初期状態で積みゲー・クリア済みは出ない",
    B22: "「すべて」を押すと積みゲー・クリア済みも出る"
  };
  const before = rows.length;
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=games`);
    await page.waitForTimeout(500);

    const visible = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/games/"]')].map((a) => a.textContent ?? "")
    );
    const text = visible.join(" ");

    const pressed = await page.evaluate(() =>
      [...document.querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent?.trim())
    );

    rows.push({
      id: "B20",
      item: "ゲーム一覧の初期フィルタが「プレイ中」「プレイ予定」だけ",
      expected: "プレイ中・プレイ予定が選択済み",
      actual: pressed.join(",") || "なし",
      ok: pressed.includes("プレイ中") && pressed.includes("プレイ予定") && !pressed.includes("積みゲー"),
      note: "",
    });

    rows.push({
      id: "B21",
      item: "初期状態で積みゲー・クリア済みは出ない",
      expected: "出ない",
      actual: text.includes("積みゲー") || text.includes("クリア済み") ? "出ている" : "出ていない",
      ok: !text.includes("積みゲー") && !text.includes("クリア済み") && text.includes("ウィッチャー3"),
      note: text.slice(0, 120),
    });

    // 「すべて」を押せば戻せること
    await page.getByRole("button", { name: "すべて" }).click();
    await page.waitForTimeout(300);
    const afterAll = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/games/"]')].map((a) => a.textContent ?? "").join(" ")
    );
    rows.push({
      id: "B22",
      item: "「すべて」を押すと積みゲー・クリア済みも出る",
      expected: "出る",
      actual: afterAll.includes("積みゲー") ? "出た" : "出ない",
      ok: afterAll.includes("積みゲー") && afterAll.includes("クリア済み"),
      note: afterAll.slice(0, 120),
    });

  } catch (e) {
    const done = new Set(rows.slice(before).map((r) => r.id));
    for (const [id, item] of Object.entries(BLOCK)) {
      if (!done.has(id)) rows.push({ id, item, expected: "—", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    await page.close();
  }
}

// ── 絞り込みの保存（localStorage） ──
if (block()) {
  const page = await context.newPage();
  // **ブロックごと try/catch で包む。** 途中のクリックで止まると、以降のスイートが1件も走らずに落ちる
  // （デザイン刷新の段階5の壊し確認で、ゲームのタブが出ない版を流したら実際にそうなった。docs/lessons.md）
  const BLOCK = {
    B23: "絞り込みがグループ単位のキーで保存される",
    B24: "リロードしても前回の絞り込みが復元される",
    B25: "保存を消すと既定（プレイ中・プレイ予定）に戻る",
    B26: "復元でハイドレーションのずれが出ない"
  };
  const before = rows.length;
  try {
    const url = `${BASE}/groups/${ids.groupId}?tab=games`;
    const hydrationErrors = [];
    page.on("console", (m) => {
      const t = m.text();
      if (/hydrat|did not match|Text content does not match/i.test(t)) hydrationErrors.push(t.slice(0, 140));
    });

    await gotoSettled(page, url);
    await page.waitForTimeout(500);

    // 「すべて」を押して既定と違う状態にする
    await page.getByRole("button", { name: "すべて" }).click();
    await page.waitForTimeout(400);

    const stored = await page.evaluate((gid) => localStorage.getItem(`gh:game-filter:v1:${gid}`), ids.groupId);
    rows.push({
      id: "B23",
      item: "絞り込みがグループ単位のキーで保存される",
      expected: "保存される",
      actual: stored ?? "なし",
      ok: !!stored && JSON.parse(stored).status.length === 0,
      note: "",
    });

    // リロードしても「すべて」のまま（既定に戻らない）
    await reloadSettled(page);
    await page.waitForTimeout(700);
    const afterReload = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/games/"]')].map((a) => a.textContent ?? "").join(" ")
    );
    rows.push({
      id: "B24",
      item: "リロードしても前回の絞り込みが復元される",
      expected: "積みゲーも出る",
      actual: afterReload.includes("積みゲー") ? "出た" : "既定に戻った",
      ok: afterReload.includes("積みゲー") && afterReload.includes("クリア済み"),
      note: "",
    });

    // 保存を消せば既定に戻る
    await page.evaluate((gid) => localStorage.removeItem(`gh:game-filter:v1:${gid}`), ids.groupId);
    await reloadSettled(page);
    await page.waitForTimeout(700);
    const afterClear = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/games/"]')].map((a) => a.textContent ?? "").join(" ")
    );
    rows.push({
      id: "B25",
      item: "保存を消すと既定（プレイ中・プレイ予定）に戻る",
      expected: "積みゲーは出ない",
      actual: afterClear.includes("積みゲー") ? "出ている" : "出ていない",
      ok: !afterClear.includes("積みゲー") && afterClear.includes("ウィッチャー3"),
      note: "",
    });

    rows.push({
      id: "B26",
      item: "復元でハイドレーションのずれが出ない",
      expected: "0件",
      actual: `${hydrationErrors.length}件`,
      ok: hydrationErrors.length === 0,
      note: hydrationErrors.join(" | ").slice(0, 160),
    });

  } catch (e) {
    const done = new Set(rows.slice(before).map((r) => r.id));
    for (const [id, item] of Object.entries(BLOCK)) {
      if (!done.has(id)) rows.push({ id, item, expected: "—", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    await page.close();
  }
}

// ── アルバムの並び替え ──
// サーバーは「更新が新しい順」で渡すだけで、並び替えはハイドレーション後に
// クライアントで効く。curlでは確認できないのでここで見る。
// seed.mjs が4つの並び順すべてで違う結果になるようデータを仕込んである。
//
// **他のスイートが同じグループにアルバムを足す**（flowsがDiscordタグ経由で
// "eldenring" を作る）ので、**位置で判定してはいけない**。最初これで書いたら
// run-all 経由のときだけ落ちた。seedで仕込んだ3件の**相対順序**だけを見る。
if (block()) {
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=albums`);
  await page.waitForTimeout(500);

  // 既定では4件までしか出ないので、全部出してから並びを見る
  async function expandAll() {
    for (let i = 0; i < 10; i++) {
      const more = page.getByRole("button", { name: /さらに表示/ });
      if ((await more.count()) === 0) break;
      await more.first().click();
      await page.waitForTimeout(150);
    }
  }

  const SEEDED = ["エルデンリング", "ゼルダの伝説", "あつまれ どうぶつの森"];

  // 表示順のタイトル一覧。seedで仕込んだ3件だけに絞る
  async function seededOrder() {
    await expandAll();
    const all = await page.evaluate(() =>
      [...document.querySelectorAll('a[href^="/albums/"]')]
        .map((a) => a.querySelector("p.font-display")?.textContent?.trim() ?? "")
        .filter(Boolean)
    );
    return all.filter((t) => SEEDED.includes(t));
  }

  const pressedSort = () =>
    page.evaluate(() => {
      const labels = ["更新順", "新着順", "名前順", "写真の多い順"];
      return [...document.querySelectorAll('button[aria-pressed="true"]')]
        .map((b) => b.textContent?.trim() ?? "")
        .filter((t) => labels.includes(t));
    });

  const initial = await seededOrder();
  rows.push({
    id: "B27",
    item: "アルバムの初期の並びは更新順",
    expected: "エルデンリング → ゼルダの伝説 → あつまれ どうぶつの森",
    actual: initial.join(" → "),
    ok: initial.join("|") === "エルデンリング|ゼルダの伝説|あつまれ どうぶつの森",
    note: "",
  });

  const pressed = await pressedSort();
  rows.push({
    id: "B28",
    item: "「更新順」が選択済みとして表示される",
    expected: "更新順",
    actual: pressed.join(",") || "なし",
    ok: pressed.includes("更新順"),
    note: "",
  });

  // **新着順は更新順と別の並びになること。** ここが同じだと、createdAt を渡し忘れて
  // updatedAt で並べていても気づけない（seed が別の順序になるよう仕込んである）
  await page.getByRole("button", { name: "新着順" }).click();
  await page.waitForTimeout(300);
  const byCreated = await seededOrder();
  rows.push({
    id: "B29",
    item: "「新着順」は作成日時で並ぶ（更新順とは別の並び）",
    expected: "ゼルダの伝説 → あつまれ どうぶつの森 → エルデンリング",
    actual: byCreated.join(" → "),
    ok: byCreated.join("|") === "ゼルダの伝説|あつまれ どうぶつの森|エルデンリング",
    note: "",
  });

  await page.getByRole("button", { name: "名前順" }).click();
  await page.waitForTimeout(300);
  const byTitle = await seededOrder();
  rows.push({
    id: "B30",
    item: "「名前順」は日本語の読みで並ぶ（あ→エ→ゼ）",
    expected: "あつまれ どうぶつの森 → エルデンリング → ゼルダの伝説",
    actual: byTitle.join(" → "),
    ok: byTitle.join("|") === "あつまれ どうぶつの森|エルデンリング|ゼルダの伝説",
    note: "",
  });

  await page.getByRole("button", { name: "写真の多い順" }).click();
  await page.waitForTimeout(300);
  await expandAll();
  // 枚数バッジは数字だけで、**0枚のアルバムには描画されない**ので、無い＝0とみなす
  const counts = await page.evaluate(() =>
    [...document.querySelectorAll('a[href^="/albums/"]')].map((a) =>
      Number(a.querySelector("div.absolute")?.textContent?.trim() ?? "0")
    )
  );
  rows.push({
    id: "B31",
    item: "「写真の多い順」は枚数が減る順に並ぶ",
    expected: "降順",
    actual: counts.join(" → "),
    ok: counts.length > 1 && counts.every((n, i) => i === 0 || counts[i - 1] >= n),
    note: "",
  });

  // 枚数は他のスイートの写真追加・削除で動くが、**ゼルダ(3枚)があつまれ(0枚)より
  // 前に来る**ことは常に成り立つ（あつまれはどこからも触られない）
  const byPhotos = await seededOrder();
  rows.push({
    id: "B31b",
    item: "「写真の多い順」で0枚のアルバムが3枚のアルバムより後ろに来る",
    expected: "ゼルダの伝説 が あつまれ どうぶつの森 より前",
    actual: byPhotos.join(" → "),
    ok: byPhotos.indexOf("ゼルダの伝説") < byPhotos.indexOf("あつまれ どうぶつの森"),
    note: "",
  });

  // 更新順に戻せること（既定へ復帰できないと、他の並びに固定されて見える）
  await page.getByRole("button", { name: "更新順" }).click();
  await page.waitForTimeout(300);
  const backToUpdated = await seededOrder();
  rows.push({
    id: "B32",
    item: "「更新順」に戻せる",
    expected: initial.join(" → "),
    actual: backToUpdated.join(" → "),
    ok: backToUpdated.join("|") === initial.join("|"),
    note: "",
  });

  await page.close();
}

// ── 写真へのリアクション（❤️） ──
// 押した瞬間の表示更新も、Lightboxを開いたときのボタンも、クライアント側でしか動かない。
if (block()) {
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
  await page.waitForTimeout(500);

  // グリッド上の❤️（サムネイルの左上）。押す前は0件なので数字は出ない
  const gridHearts = page.locator('[aria-label="リアクションする"], [aria-label="リアクションを取り消す"]');

  // **この節は「まだ誰も押していない」状態から始まらないと成立しない**（B34 は押した数を
  // 1と断定する）。以前は押したままで終わっていたため、**同じDBに2回流すと落ちた**
  // （2回目の1押し目が「取り消す」になる）。CIは毎回まっさらなDBなのでCIでは出ない壊れ方。
  // 始める前に全部外し、終わったらまた外して、何度流しても同じ結果になるようにする。
  const clearAllHearts = async () => {
    const pressedBtns = page.locator('[aria-label="リアクションを取り消す"]');
    // 上限を切っているのは、外せない状態に陥ったときに無限に回さないため
    for (let i = 0; i < 10 && (await pressedBtns.count()) > 0; i++) {
      await pressedBtns.first().click();
      await page.waitForTimeout(500);
    }
  };
  await clearAllHearts();

  const heartCount = await gridHearts.count();
  rows.push({
    id: "B33",
    item: "グリッドの各写真に❤️ボタンが出る",
    expected: "1つ以上",
    actual: `${heartCount}個`,
    ok: heartCount > 0,
    note: "",
  });

  // 押すとその場で数が増える（往復を待たずに変わること）
  await gridHearts.first().click();
  await page.waitForTimeout(600);
  const pressed = await page.evaluate(
    () => document.querySelectorAll('[aria-label="リアクションを取り消す"]').length
  );
  const firstText = (await gridHearts.first().textContent())?.trim() ?? "";
  rows.push({
    id: "B34",
    item: "❤️を押すと押した状態になり件数が出る",
    expected: "押した状態 / 1",
    actual: `押した状態=${pressed} / 表示=${firstText}`,
    ok: pressed === 1 && firstText.includes("1"),
    note: "",
  });

  // もう一度押すと取り消せる
  await gridHearts.first().click();
  await page.waitForTimeout(600);
  const afterUndo = await page.evaluate(
    () => document.querySelectorAll('[aria-label="リアクションを取り消す"]').length
  );
  rows.push({
    id: "B35",
    item: "もう一度押すと取り消せる",
    expected: "0",
    actual: `${afterUndo}`,
    ok: afterUndo === 0,
    note: "",
  });

  // Lightbox を開くと大きい❤️と、押した人の名前が出る。
  // **Lightboxの中だけを見ること。** 背後のグリッドはDOMに残ったままなので、
  // document 全体を数えるとグリッドのボタンまで混ざる（最初これで判定を誤った）。
  const LIGHTBOX = "div.fixed.inset-0.z-50";
  await gridHearts.first().click();
  await page.waitForTimeout(600);
  await page.locator("div.aspect-square").first().click();
  await page.waitForTimeout(700);

  const inLightbox = await page.locator(`${LIGHTBOX} [aria-label="リアクションを取り消す"]`).count();
  const lightboxText = (await page.locator(LIGHTBOX).first().textContent()) ?? "";
  // 名前は seed の表示名（ログイン用のメールではなく User.name）。
  // ここを "admin" で書いて落とした——押した本人の表示名が出る仕様なので "管理者ユーザー"
  const REACTOR = "管理者ユーザー";
  rows.push({
    id: "B36",
    item: "Lightboxに❤️と押した人の名前が出る",
    expected: `ボタンあり / ${REACTOR}`,
    actual: `ボタン=${inLightbox}個 / 名前=${lightboxText.includes(REACTOR)}`,
    ok: inLightbox > 0 && lightboxText.includes(REACTOR),
    note: lightboxText.replace(/\s+/g, " ").slice(0, 120),
  });

  // **前へ/次へで写真を切り替えたとき、前の写真の❤️の状態が残らないこと。**
  // PhotoReactionButton に key を付けていないとここが壊れる（切り替えた後だけ壊れる）
  const next = page.getByRole("button", { name: "次の写真" });
  if ((await next.count()) > 0 && (await next.first().isEnabled())) {
    await next.first().click();
    await page.waitForTimeout(600);
    const stillPressed = await page
      .locator(`${LIGHTBOX} [aria-label="リアクションを取り消す"]`)
      .count();
    rows.push({
      id: "B37",
      item: "次の写真へ移ると❤️の状態が引き継がれない",
      expected: "0（この写真にはまだ付いていない）",
      actual: `${stillPressed}`,
      ok: stillPressed === 0,
      note: "",
    });
  }

  // 押した❤️を外して、始める前の状態に戻す（上の clearAllHearts のコメント参照）
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await clearAllHearts();

  await page.close();
}

// ── 写真の説明 ──
// 表示・編集・グリッドの印はすべてクライアント側なのでここでしか見えない。
// **seedのデータには依存しない**（flowsが説明を書いて消すので、通しで流すと状態が変わる）。
// 自分で書いてから確認する形にしてある。
if (block()) {
  const page = await context.newPage();
  const LIGHTBOX = "div.fixed.inset-0.z-50";

  // **この節は「説明が無い」状態から始まらないと成立しない**（B38）。
  // 以前は自分で書いた説明を消さずに終わっていたため、**同じDBに対して2回流すと落ちた**
  // （2回目は「説明を書く」ではなく「編集」になり、locatorが見つからずタイムアウトする）。
  // CIは毎回まっさらなDBなので、この壊れ方はCIでは絶対に出ない。
  // 始める前に消し、終わったらまた消して、何度流しても同じ結果になるようにする。
  // 空文字で保存すると説明は削除される（PhotoDescription.tsx の placeholder のとおり）。
  const clearDescription = async () => {
    const edit = page.locator(`${LIGHTBOX} [aria-label="説明を編集"]`);
    if ((await edit.count()) === 0) return;
    await edit.first().click();
    await page.waitForTimeout(300);
    await page.locator(`${LIGHTBOX} textarea`).fill("");
    await page.locator(`${LIGHTBOX} [aria-label="説明を保存"]`).click();
    await page.waitForTimeout(900);
  };

  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
  await page.waitForTimeout(500);

  await page.locator("div.aspect-square").first().click();
  await page.waitForTimeout(700);
  await clearDescription();

  const emptyText = (await page.locator(LIGHTBOX).first().textContent()) ?? "";
  rows.push({
    id: "B38",
    item: "説明が無い写真は「まだありません」と出て、書くボタンがある",
    expected: "両方あり",
    actual: `文言=${emptyText.includes("説明はまだありません")} / ボタン=${await page
      .locator(`${LIGHTBOX} [aria-label="説明を書く"]`)
      .count()}`,
    ok:
      emptyText.includes("説明はまだありません") &&
      (await page.locator(`${LIGHTBOX} [aria-label="説明を書く"]`).count()) > 0,
    note: "",
  });

  const TEXT = "夜のリムグレイブ。月が写り込んでいる";
  await page.locator(`${LIGHTBOX} [aria-label="説明を書く"]`).first().click();
  await page.waitForTimeout(300);
  await page.locator(`${LIGHTBOX} textarea`).fill(TEXT);
  await page.locator(`${LIGHTBOX} [aria-label="説明を保存"]`).click();
  // **時間ではなく「保存が終わって編集欄が閉じた」ことを待つ。** 編集欄は PATCH の応答を
  // 受けてから閉じるので、固定の900msだとCIで応答が遅い回に編集中のまま読んで落ちた
  // （表の備考に「18/500 保存」＝編集欄の文字数表示が出ていた）
  await page
    .locator(`${LIGHTBOX} textarea`)
    .waitFor({ state: "detached", timeout: 10000 })
    .catch(() => {});

  const savedText = (await page.locator(LIGHTBOX).first().textContent()) ?? "";
  rows.push({
    id: "B39",
    item: "説明を書いて保存すると、本文と書き手が出る",
    expected: `本文 / 管理者ユーザー`,
    actual: `本文=${savedText.includes(TEXT)} / 書き手=${savedText.includes("管理者ユーザー")}`,
    ok: savedText.includes(TEXT) && savedText.includes("管理者ユーザー"),
    note: savedText.replace(/\s+/g, " ").slice(0, 120),
  });

  // Lightboxを閉じるとグリッドに「説明あり」の印が出る（再読み込みなしで反映されること）
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  rows.push({
    id: "B40",
    item: "説明を書くとグリッドに印が出る（再読み込み不要）",
    expected: "1つ以上",
    actual: `${await page.locator('[aria-label="説明あり"]').count()}個`,
    ok: (await page.locator('[aria-label="説明あり"]').count()) > 0,
    note: "",
  });

  // **書き換えたらキャッシュが飛んでいること。**
  // 飛ばし忘れると、再読み込みしたときに書いたはずの説明が消えて見える。
  //
  // 判定は**書いた本文そのもの**で見る。「印が1つ以上あるか」だと、
  // 別の写真に残っている説明で通ってしまい、無効化を外しても落ちなかった（実際に踏んだ）。
  await reloadSettled(page);
  await page.waitForTimeout(600);
  await page.locator("div.aspect-square").first().click();
  await page.waitForTimeout(700);
  const afterReload = (await page.locator(LIGHTBOX).first().textContent()) ?? "";
  rows.push({
    id: "B41",
    item: "再読み込みしても書いた説明が残る（キャッシュが飛んでいる）",
    expected: "本文あり",
    actual: afterReload.includes(TEXT) ? "残っている" : "消えている",
    ok: afterReload.includes(TEXT),
    note: afterReload.replace(/\s+/g, " ").slice(0, 120),
  });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);

  // **前へ/次へで説明が引き継がれないこと。** ❤️と同じくkeyが要る箇所
  await page.locator("div.aspect-square").first().click();
  await page.waitForTimeout(700);
  const next = page.getByRole("button", { name: "次の写真" });
  if ((await next.count()) > 0 && (await next.first().isEnabled())) {
    await next.first().click();
    await page.waitForTimeout(600);
    const nextText = (await page.locator(LIGHTBOX).first().textContent()) ?? "";
    rows.push({
      id: "B42",
      item: "次の写真へ移ると前の写真の説明が残らない",
      expected: "残らない",
      actual: nextText.includes(TEXT) ? "残っている" : "残っていない",
      ok: !nextText.includes(TEXT),
      note: "",
    });
  }

  // 書いた説明を消して、始める前の状態に戻す（上の clearDescription のコメント参照）
  await page.keyboard.press("Escape");
  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
  await page.waitForTimeout(500);
  await page.locator("div.aspect-square").first().click();
  await page.waitForTimeout(700);
  await clearDescription();

  await page.close();
}

// ── 未分類の振り分け：グループ→アルバムの2段階 ──
// **別グループの同名アルバムを取り違える**という報告への対応。
// 「グループを選ぶまでアルバムを選べない」「選んだグループのアルバムだけが出る」を、
// 実際に2つのグループを持つ状態を作って確かめる（seedのadminは1グループなので、
// **1つだけだと自動選択されてしまい、この経路を通らない**）。
if (block()) {
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/albums/unclassified`);

  /** ブラウザのセッションでAPIを叩く（テスト用のデータを作る／片付ける） */
  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b ? { "content-type": "application/json" } : {},
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );

  const SAME_TITLE = "取り違え確認用アルバム";
  const created = await callApi("/api/groups", "POST", { name: "取り違え確認用グループ" });
  const groupB = created.json?.group?.id ?? null;
  const albumA = (await callApi("/api/albums", "POST", { title: SAME_TITLE, groupId: ids.groupId }))
    .json?.album?.id;
  const albumB = groupB
    ? (await callApi("/api/albums", "POST", { title: SAME_TITLE, groupId: groupB })).json?.album?.id
    : null;

  if (groupB && albumA && albumB) {
    await gotoSettled(page, `${BASE}/albums/unclassified`);
    await page.waitForTimeout(300);

    const groupSelect = page.locator("select").first();
    const albumSelect = page.locator("select").nth(1);

    // グループが2つになったので自動選択されない＝アルバムは選べない状態から始まる
    rows.push({
      id: "B45",
      item: "グループを選ぶまでアルバムを選べない",
      expected: "無効",
      actual: (await albumSelect.isDisabled()) ? "無効" : "有効",
      ok: await albumSelect.isDisabled(),
      note: "",
    });

    /** アルバムのプルダウンに出ている選択肢（先頭の案内は除く） */
    const albumOptions = () =>
      albumSelect.evaluate((el) =>
        [...el.querySelectorAll("option")].slice(1).map((o) => o.value)
      );

    await groupSelect.selectOption(ids.groupId);
    await page.waitForTimeout(200);
    const inA = await albumOptions();

    await groupSelect.selectOption(groupB);
    await page.waitForTimeout(200);
    const inB = await albumOptions();

    // **同名のアルバムが両方のグループにある状態で、混ざらないこと**が本題
    rows.push({
      id: "B46",
      item: "選んだグループのアルバムだけが出る（同名でも混ざらない）",
      expected: "Aには片方だけ / Bには片方だけ",
      actual: `A=${inA.includes(albumA) && !inA.includes(albumB)} B=${inB.includes(albumB) && !inB.includes(albumA)}`,
      ok:
        inA.includes(albumA) && !inA.includes(albumB) && inB.includes(albumB) && !inB.includes(albumA),
      note: "",
    });

    // グループを切り替えたら、前のグループのアルバムが選ばれたまま残らないこと
    rows.push({
      id: "B47",
      item: "グループを切り替えるとアルバムの選択が外れる",
      expected: "未選択",
      actual: (await albumSelect.inputValue()) || "未選択",
      ok: (await albumSelect.inputValue()) === "",
      note: "",
    });

    // 新しいグループを作る導線が出ていること（グループが無い人の逃げ道）
    const newGroupLink = page.locator('a[href="/groups/new"]');
    rows.push({
      id: "B48",
      item: "新しいグループを作るリンクが出ている",
      expected: "1件以上",
      actual: String(await newGroupLink.count()),
      ok: (await newGroupLink.count()) > 0,
      note: "",
    });
  } else {
    rows.push({
      id: "B45",
      item: "グループを選ぶまでアルバムを選べない",
      expected: "準備できる",
      actual: "テスト用のグループ／アルバムを作れなかった",
      ok: false,
      note: `group=${groupB} albumA=${albumA} albumB=${albumB}`,
    });
  }

  // 後片付け（API経由。DB直で消すとキャッシュに残る。lessons.md）
  if (albumA) await callApi(`/api/albums/${albumA}`, "DELETE");
  if (albumB) await callApi(`/api/albums/${albumB}`, "DELETE");
  if (groupB) await callApi(`/api/groups/${groupB}`, "DELETE");

  await page.close();
}

// ── マニュアルの節が開けること ──
// 権限の節には表を入れてある。アコーディオンを開くまで描画されないので、
// 開いた状態を実際に見る（描画で落ちると、閉じている限り気づけない）。
if (block()) {
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/manual`);

  await page.getByRole("button", { name: /権限（オーナー／編集者／閲覧者）/ }).click();
  await page.waitForTimeout(200);
  const permissionText = (await page.locator("table").first().textContent()) ?? "";
  rows.push({
    id: "B49",
    item: "マニュアルの権限の節に表が出る",
    expected: "できること／必要な権限の行がある",
    actual: permissionText.includes("必要な権限") ? "出ている" : "出ていない",
    ok: permissionText.includes("必要な権限") && permissionText.includes("閲覧者"),
    note: "",
  });

  await page.getByRole("button", { name: /未分類の投稿を振り分ける/ }).click();
  await page.waitForTimeout(200);
  const unclassifiedShown = await page.getByText("グループを選んでから").count();
  rows.push({
    id: "B50",
    item: "マニュアルの未分類の節が開く",
    expected: "本文が出る",
    actual: unclassifiedShown > 0 ? "出ている" : "出ていない",
    ok: unclassifiedShown > 0,
    note: "",
  });

  await page.close();
}

// ── アルバム名の変更（鉛筆アイコン） ──
// **入口の出し分けまで見る。** サーバー側の権限（F153）は別に確認しているが、
// 「権限が無い人に入口を出さない」はページ側の判断なので、実際に描かせないと分からない。
if (block()) {
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);

  const pencil = page.getByRole("button", { name: "アルバム名を変更" });
  rows.push({
    id: "B51",
    item: "アルバムのオーナーには名前の変更ボタンが出る",
    expected: "出る",
    actual: (await pencil.count()) > 0 ? "出ている" : "出ていない",
    ok: (await pencil.count()) > 0,
    note: "",
  });

  // 実際に書き換えて、見出しが変わるところまで。**元の名前に戻してから終わる**
  // （このスイートを2回流すと2回目が別の状態から始まるため。lessons.md）
  const original = "エルデンリング";
  const renamed = `${original}（改名テスト）`;
  let heading = "";
  if ((await pencil.count()) > 0) {
    await pencil.click();
    const input = page.getByRole("textbox", { name: "アルバム名" });
    await input.fill(renamed);
    await page.getByRole("button", { name: "アルバム名を保存" }).click();
    await page.waitForTimeout(1200);
    heading = (await page.getByRole("heading", { level: 1 }).first().textContent()) ?? "";
  }
  rows.push({
    id: "B52",
    item: "名前を書き換えると見出しが変わる",
    expected: renamed,
    actual: heading,
    ok: heading.trim() === renamed,
    note: "",
  });

  // 空のまま保存しようとしたらその場で止まる（APIまで飛ばさない）
  let emptyBlocked = false;
  if (heading.trim() === renamed) {
    await page.getByRole("button", { name: "アルバム名を変更" }).click();
    const input = page.getByRole("textbox", { name: "アルバム名" });
    await input.fill("   ");
    await page.getByRole("button", { name: "アルバム名を保存" }).click();
    await page.waitForTimeout(400);
    emptyBlocked = (await page.getByText("アルバム名を入力してください").count()) > 0;
    // 元に戻す
    await input.fill(original);
    await page.getByRole("button", { name: "アルバム名を保存" }).click();
    await page.waitForTimeout(1200);
  }
  rows.push({
    id: "B53",
    item: "空のアルバム名は保存できない",
    expected: "その場でエラーが出る",
    actual: emptyBlocked ? "出た" : "出ない",
    ok: emptyBlocked,
    note: "",
  });

  const restored = (await page.getByRole("heading", { level: 1 }).first().textContent()) ?? "";
  rows.push({
    id: "B54",
    item: "テストの後始末で元の名前に戻っている",
    expected: original,
    actual: restored.trim(),
    ok: restored.trim() === original,
    note: "",
  });

  await page.close();

  // グループの編集者でも、そのアルバムに招待されていなければ入口は出ない
  // （グループの権限が配下のアルバムに与えるのは VIEWER まで）
  const memberContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await memberContext.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({
        token: { name: "member", email: "member@example.com", sub: "member@example.com" },
        secret: SECRET,
        maxAge: 3600,
      }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const memberPage = await memberContext.newPage();
  await gotoSettled(memberPage, `${BASE}/albums/${ids.adminOnlyAlbumId}`);
  const memberPencil = await memberPage.getByRole("button", { name: "アルバム名を変更" }).count();
  const memberSeesAlbum = (await memberPage.getByRole("heading", { level: 1 }).count()) > 0;
  rows.push({
    id: "B55",
    item: "アルバムに招待されていない人には変更ボタンが出ない（閲覧はできる）",
    expected: "ボタン無し／中身は見える",
    actual: `ボタン${memberPencil}件 / 見出し${memberSeesAlbum ? "あり" : "なし"}`,
    ok: memberPencil === 0 && memberSeesAlbum,
    note: "",
  });
  await memberPage.close();
  await memberContext.close();
}

// ── YouTube動画の表示 ──
// **iframeのsrcまで見る。** ここが間違っていても画面には枠が出るだけなので、
// 目視では気づけない（サンドボックスからは再生できず、本番でしか動かないぶん余計に）。
if (block()) {
  const page = await context.newPage();
  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b ? { "content-type": "application/json" } : {},
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );

  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
  const created = await callApi("/api/photos", "POST", {
    youtubeUrl: "https://www.youtube.com/watch?v=bbbbbbbbbbb",
    albumId: ids.albumId,
  });
  const youtubePhotoId = created.json?.photo?.id ?? null;

  await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
  await page.waitForTimeout(300);

  const badge = await page.getByText("YouTube", { exact: false }).count();
  rows.push({
    id: "B56",
    item: "YouTubeの投稿がアルバムに並び、種類が分かる印が出る",
    expected: "印が出る",
    actual: badge > 0 ? "出ている" : "出ていない",
    ok: badge > 0,
    note: "",
  });

  // タイルを開くとiframeになる（<video> ではない）
  let iframeSrc = "";
  let videoCount = -1;
  const tiles = page.locator('div[class*="aspect-square"]');
  const count = await tiles.count();
  for (let i = 0; i < count; i++) {
    const tile = tiles.nth(i);
    if ((await tile.getByText("YouTube").count()) === 0) continue;
    await tile.click();
    await page.waitForTimeout(600);
    // **数える範囲をLightboxの中だけに絞る。** 背後のグリッドには別の投稿の
    // <video> が残っているので、document全体を数えると必ず1個以上になる（実際に踏んだ）
    const lightbox = page.locator('div[class*="fixed"][class*="inset-0"]').last();
    iframeSrc = (await lightbox.locator("iframe").first().getAttribute("src").catch(() => "")) ?? "";
    videoCount = await lightbox.locator("video").count();
    break;
  }
  rows.push({
    id: "B57",
    item: "開くとYouTubeの埋め込み（nocookieドメイン）になる",
    expected: "https://www.youtube-nocookie.com/embed/bbbbbbbbbbb",
    actual: iframeSrc,
    ok: iframeSrc === "https://www.youtube-nocookie.com/embed/bbbbbbbbbbb",
    note: "",
  });
  rows.push({
    id: "B58",
    item: "YouTubeの投稿を<video>で再生しようとしない",
    expected: "video要素が無い",
    actual: videoCount === 0 ? "無い" : `${videoCount}個ある`,
    ok: videoCount === 0,
    note: "",
  });

  // 後片付け（API経由。DB直で消すとキャッシュに残る。lessons.md）
  if (youtubePhotoId) await callApi(`/api/photos/${youtubePhotoId}`, "DELETE");
  await page.close();
}

// ── 通知の設定（種類ごとの送り先） ──
// **プルダウンの中身と、保存が残ることまで見る。** 以前は通知先が1つで、
// 選ぶ経路（Discordのチャンネル一覧）はテストを一度も通っていなかった。
if (block()) {
  // 通知の設定はグループの設定画面（歯車の先）にある。最初から開いた形（デザイン刷新の段階5で見出しの下から移した）
  const page = await context.newPage();
  await gotoSettled(page, `${BASE}/groups/${ids.groupId}/settings`);
  await page.waitForTimeout(800);
  const counter = () => page.getByTestId("notification-counter").textContent().then((t) => (t ?? "").trim());

  // 文言の正本は apps/web/src/lib/notificationTargets.ts の NOTIFICATION_KINDS。種類の数（B59 の件数・B61・B62 の「1/5」）もここから取る。
  // ここはブラウザ側のスクリプトでTSを読めないので書き写している
  // （種類を入れ替えたときにここだけ古くなり、実際に1件落ちて気づいた）
  const labels = [
    "ゲームの提案と、全員が買ったとき",
    "ウィッシュリストが最安値を更新したとき",
    "週に一度のまとめ",
    "ゲームに更新が来たとき",
    "プレイ記録の開始と終了",
    "アプリの更新のお知らせ",
  ];
  const shown = [];
  for (const l of labels) shown.push(await page.getByText(l, { exact: true }).count());
  rows.push({
    id: "B59",
    item: `通知の設定に${labels.length}種類が並ぶ`,
    expected: `${labels.length}種類とも出る`,
    actual: `${shown.filter((n) => n > 0).length}/${labels.length}`,
    ok: shown.every((n) => n > 0),
    note: "",
  });

  // Discordのチャンネル一覧がプルダウンに出る（取得できなければIDの直接入力に落ちる）
  const select = page.getByLabel("ゲームの提案と、全員が買ったとき");
  const options = await select.locator("option").allTextContents();
  rows.push({
    id: "B60",
    item: "プルダウンにDiscordのチャンネル一覧が出る（ボイスチャンネルは除く）",
    expected: "#general が出て #voice-chat は出ない",
    actual: options.join(" / "),
    ok: options.some((o) => o.includes("general")) && !options.some((o) => o.includes("voice-chat")),
    note: "",
  });

  // 選んで保存し、開き直しても残っていること
  await select.selectOption("900000000000000012");
  await page.waitForTimeout(1200);
  await reloadSettled(page);
  await page.waitForTimeout(400);
  await page.waitForTimeout(400);
  const counterText = await counter();
  const saved = await page.getByLabel("ゲームの提案と、全員が買ったとき").inputValue();
  rows.push({
    id: "B61",
    item: "選んだ通知先が保存され、再読み込みしても残る",
    expected: "900000000000000012 / 1種類がオン",
    actual: `${saved} / ${counterText.trim()}`,
    ok: saved === "900000000000000012" && counterText.includes(`1/${labels.length}`),
    note: "",
  });

  // 後片付け（送らないに戻す。残すと後続の実行で件数が変わる）
  await page.getByLabel("ゲームの提案と、全員が買ったとき").selectOption("");
  await page.waitForTimeout(1200);
  const cleared = await page.evaluate(async ([gid]) => {
    const res = await fetch(`/api/groups/${gid}`);
    return res.ok;
  }, [ids.groupId]);
  rows.push({
    id: "B62",
    item: "「送らない」に戻せる（後片付け）",
    expected: "0種類がオン",
    actual: await counter(),
    ok: (await counter()).includes(`0/${labels.length}`) && cleared,
    note: "",
  });

  await page.close();
}

// ── 手動アップロードが実際に通ること ──
// **これまで /upload は「開いて例外が出ない」（B09）しか見ていなかった。**
// ファイル選択 → 署名の取得 → R2へPUT → レコード作成、という配線そのものは
// ブラウザから一度も通っていない（API単体は F が見ているが、繋がりは誰も見ていない）。
// この経路のコードをこれから共通化するので、先に落ちる状態を作れるようにしておく。
if (block()) {
  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  // 4xx/5xxを拾う。署名やPUTが失敗しても画面は「失敗しました」としか出ないので、
  // どこで落ちたかはHTTPを見ないと分からない（lessons.md）
  const bad = [];
  page.on("response", (r) => {
    if (r.status() >= 400 && !IGNORED.some((re) => re.test(r.url()))) {
      bad.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 80)}`);
    }
  });

  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b ? { "content-type": "application/json" } : {},
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );

  await gotoSettled(page, `${BASE}/upload`);
  const before = (await callApi(`/api/albums/${ids.albumId}/photos`, "GET")).json?.photos ?? [];

  // 1x1の透過PNG。中身は何でもよいが、実際にバイト列がR2へ飛ぶことに意味がある
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  await page.locator('input[type="file"]').setInputFiles([
    { name: "upload-test-1.png", mimeType: "image/png", buffer: PNG },
    { name: "upload-test-2.png", mimeType: "image/png", buffer: PNG },
  ]);
  await page.waitForTimeout(600);

  await page.getByLabel("グループ").selectOption(ids.groupId);
  await page.getByLabel("追加先アルバム").selectOption(ids.albumId);
  await page.getByRole("button", { name: /件アップロード/ }).click();

  // 完了表示が出るまで待つ（署名 → PUT → レコード作成が2ファイルぶん）
  await page.getByText("すべて完了").waitFor({ timeout: 20000 }).catch(() => {});
  const doneShown = (await page.getByText("すべて完了").count()) > 0;

  const after = (await callApi(`/api/albums/${ids.albumId}/photos`, "GET")).json?.photos ?? [];
  const added = after.filter((p) => !before.some((b) => b.id === p.id));

  // **アップロード中に出た分だけを控える。** この後で実体の有無を確かめるために
  // わざと404を踏みにいくので、それを混ぜるとB65がB64と必ず連動して落ちる
  // （2つのテストが同じことしか言わなくなる）
  const badDuringUpload = [...bad];

  rows.push({
    id: "B63",
    item: "手動アップロードでファイルが実際にアルバムへ入る",
    expected: "2枚増える",
    actual: `${added.length}枚 / 完了表示=${doneShown ? "あり" : "なし"}`,
    ok: added.length === 2 && doneShown,
    note: badDuringUpload.slice(0, 2).join(" / "),
  });

  // **保存されたURLの先に実物があること。**
  // レコードだけ作られてストレージに何も載っていないと、画面には出るのに画像が出ない
  // （404のURLを指したPhotoが残る。CLAUDE.md で「順序を逆にしてはいけない」と書いてある状態）。
  // URLの形だけ見ても、そこを取りに行かないと空振りに気づけない。
  const fetched = await page.evaluate(async (urls) => {
    const out = [];
    for (const u of urls) {
      try {
        const res = await fetch(u, { method: "GET" });
        out.push(`${res.status}:${(await res.arrayBuffer()).byteLength}`);
      } catch (e) {
        out.push(`error:${String(e).slice(0, 40)}`);
      }
    }
    return out;
  }, added.map((p) => p.mediaUrl));

  rows.push({
    id: "B64",
    item: "保存されたURLの先に実物が載っている",
    expected: "どれも 200 で中身が1バイト以上",
    actual: fetched.join(" / ") || "なし",
    ok:
      added.length > 0 &&
      added.every((p) => typeof p.mediaUrl === "string" && p.mediaUrl.includes("/gh-local/")) &&
      fetched.every((f) => f.startsWith("200:") && Number(f.split(":")[1]) > 0),
    note: "",
  });

  rows.push({
    id: "B65",
    item: "アップロード中に4xx/5xxも例外も出ない",
    expected: "無し",
    actual: [...badDuringUpload, ...problems].slice(0, 3).join(" / ") || "無し",
    ok: badDuringUpload.length === 0 && problems.length === 0,
    note: "",
  });

  // 後片付け（作ったときと同じ経路で消す）
  for (const p of added) await callApi(`/api/photos/${p.id}`, "DELETE");
  await page.close();
}

// ── アルバム詳細の「追加」モーダル ──
// **閲覧だけの人で試す。** このアルバムに投稿できる条件は「見られること」（VIEWER）で、
// member はグループの編集者だがこのアルバムには招待されていない（=VIEWER止まり）。
// アルバム名の変更は出ないが追加はできる、という組み合わせをここで踏む。
if (block()) {
  const memberContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await memberContext.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({
        token: { name: "member", email: "member@example.com", sub: "member@example.com" },
        secret: SECRET,
        maxAge: 3600,
      }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const page = await memberContext.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  const bad = [];
  page.on("response", (r) => {
    if (r.status() >= 400 && !IGNORED.some((re) => re.test(r.url()))) {
      bad.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 80)}`);
    }
  });

  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b ? { "content-type": "application/json" } : {},
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );

  const albumId = ids.adminOnlyAlbumId;
  await gotoSettled(page, `${BASE}/albums/${albumId}`);

  const tiles = () => page.locator("div.grid > div.aspect-square").count();
  const tilesBefore = await tiles();
  const before = (await callApi(`/api/albums/${albumId}/photos`, "GET")).json?.photos ?? [];

  const trigger = page.getByRole("button", { name: "写真・動画を追加" });
  const triggerCount = await trigger.count();
  rows.push({
    id: "B66",
    item: "閲覧だけの人にも「追加」が出る（投稿はVIEWERで通るため）",
    expected: "1件",
    actual: `${triggerCount}件`,
    ok: triggerCount === 1,
    note: "",
  });

  // **入口が無いときに落ちて終わらない。** ここから先は全部この入口を押す前提なので、
  // 素直に click すると locator のタイムアウトで**スイート全体が例外で止まり、
  // 70件ぶんの表がまるごと出なくなる**（壊して確認したときに実際にそうなった）。
  // どの項目が確認できていないのかが分かる形で残す。
  if (triggerCount !== 1) {
    for (const [id, item] of [
      ["B67", "モーダルから複数ファイルがこのアルバムへ入る"],
      ["B68", "再読み込みなしでグリッドに出る"],
      ["B69", "同じモーダルからYouTubeのURLも足せる"],
      ["B70", "モーダルからの追加中に4xx/5xxも例外も出ない"],
    ]) {
      rows.push({ id, item, expected: "—", actual: "未確認", ok: false, note: "「追加」が無い" });
    }
    await page.close();
    await memberContext.close();
  } else {
  await trigger.click();

  const PNG2 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  await page.locator('input[type="file"]').setInputFiles([
    { name: "album-modal-1.png", mimeType: "image/png", buffer: PNG2 },
    { name: "album-modal-2.png", mimeType: "image/png", buffer: PNG2 },
  ]);
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: /件アップロード/ }).click();
  await page.getByText("すべて完了").waitFor({ timeout: 20000 }).catch(() => {});
  const doneShown = (await page.getByText("すべて完了").count()) > 0;

  const afterUpload = (await callApi(`/api/albums/${albumId}/photos`, "GET")).json?.photos ?? [];
  const uploaded = afterUpload.filter((p) => !before.some((b) => b.id === p.id));

  rows.push({
    id: "B67",
    item: "モーダルから複数ファイルがこのアルバムへ入る",
    expected: "2枚増える",
    actual: `${uploaded.length}枚 / 完了表示=${doneShown ? "あり" : "なし"}`,
    ok: uploaded.length === 2 && doneShown && uploaded.every((p) => p.mediaType === "IMAGE"),
    note: bad.slice(0, 2).join(" / "),
  });

  // **閉じただけで増えていること。** 無効化はAPI側で済んでいるが、開いているページは
  // 自分では取り直さない（router.refresh() が無いと、閉じても写真が出ない）
  await page.getByRole("button", { name: "閉じる" }).first().click();
  await page.waitForTimeout(1500);
  const tilesAfter = await tiles();
  rows.push({
    id: "B68",
    item: "再読み込みなしでグリッドに出る",
    expected: `${tilesBefore + 2}枚`,
    actual: `${tilesAfter}枚`,
    ok: tilesAfter === tilesBefore + 2,
    note: "",
  });

  // YouTubeは別のタブ。ファイルの経路とは完全に別で、容量も長さも見ない
  await page.getByRole("button", { name: "写真・動画を追加" }).click();
  await page.getByRole("button", { name: "YouTube", exact: true }).click();
  await page.getByLabel("YouTubeのURL").fill("https://youtu.be/ccccccccccc");
  await page.getByRole("button", { name: "この動画を追加" }).click();
  await page.getByText("追加しました").waitFor({ timeout: 15000 }).catch(() => {});

  const afterYoutube = (await callApi(`/api/albums/${albumId}/photos`, "GET")).json?.photos ?? [];
  const added = afterYoutube.filter((p) => !before.some((b) => b.id === p.id));
  const youtube = added.filter((p) => p.mediaType === "YOUTUBE");
  rows.push({
    id: "B69",
    item: "同じモーダルからYouTubeのURLも足せる",
    expected: "1件 / 正規形で保存",
    actual: `${youtube.length}件 / ${youtube[0]?.mediaUrl ?? "なし"}`,
    ok:
      youtube.length === 1 &&
      youtube[0].mediaUrl === "https://www.youtube.com/watch?v=ccccccccccc",
    note: "",
  });

  rows.push({
    id: "B70",
    item: "モーダルからの追加中に4xx/5xxも例外も出ない",
    expected: "無し",
    actual: [...bad, ...problems].slice(0, 3).join(" / ") || "無し",
    ok: bad.length === 0 && problems.length === 0,
    note: "",
  });

  // 後片付け（作ったときと同じ経路で消す。DB直で消すとキャッシュに残る）
  for (const p of added) await callApi(`/api/photos/${p.id}`, "DELETE");
  await page.close();
  await memberContext.close();
  }
}

// ── 提案の区画分けと順位 ──
// **件数が増えたときに読めること**がこの機能の目的なので、
// 「区画が人ごとに分かれる」「1区画は5件まで」「6件目は展開で出る」を画面から見る。
if (block()) {
  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);

  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b ? { "content-type": "application/json" } : {},
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );

  await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=wishlist`);

  // **他人の提案も自分で用意する。** seedの提案（member の GTA V）は、通しで流すと
  // flows が過半数まで投票して昇格させるのでPENDINGから外れ、区画が1つになる。
  // 他スイートが動かす値を前提にしてはいけない（docs/lessons.md）
  const memberCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await memberCtx.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({
        token: { name: "member", email: "member@example.com", sub: "member@example.com" },
        secret: SECRET,
        maxAge: 3600,
      }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const memberPage = await memberCtx.newPage();
  await memberPage.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
  const OTHERS_TITLE = "区画テスト（他人）";
  const othersProposal = await memberPage.evaluate(
    async ([gid, title]) => {
      const res = await fetch(`/api/groups/${gid}/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steamAppId: 7700100, title }),
      });
      return (await res.json().catch(() => null))?.proposal?.id ?? null;
    },
    [ids.groupId, OTHERS_TITLE]
  );

  // admin の提案を6件作る（5件の上限と「他N件」を踏むのに6件必要）。
  // **seedのゲームリストと被らないapp IDを使う**（既にリストにあるものは409で作れない）
  const titles = [
    "区画テスト1",
    "区画テスト2",
    "区画テスト3",
    "区画テスト4",
    "区画テスト5",
    "区画テスト6",
  ];
  const created = [];
  for (let i = 0; i < titles.length; i++) {
    const res = await callApi(`/api/groups/${ids.groupId}/proposals`, "POST", {
      steamAppId: 7700001 + i,
      title: titles[i],
    });
    if (res.json?.proposal?.id) created.push({ id: res.json.proposal.id, title: titles[i] });
  }

  await reloadSettled(page);

  /** 自分の区画に出ている順位の選択欄のラベル（＝可視カードのタイトル順） */
  const myVisibleTitles = () =>
    page.locator('select[aria-label$="の順位"]').evaluateAll((els) =>
      els.map((e) => (e.getAttribute("aria-label") ?? "").replace(/の順位$/, ""))
    );

  // 区画の見出しは「名前・N件」（2026-10-18 に「ゲーム提案」を「ウィッシュリスト」へ改名し、「・提案N件」から変えた）
  const sectionCount = await page.getByText(/^.+・\d+件$/).count();
  const mineHeading = await page.getByText(/（あなた）・\d+件$/).count();
  rows.push({
    id: "B71",
    item: "提案が提案者ごとの区画に分かれる",
    expected: "区画2つ以上 / 自分の区画に（あなた）",
    actual: `区画${sectionCount}個 / 自分の見出し${mineHeading}個`,
    ok: created.length === 6 && !!othersProposal && sectionCount >= 2 && mineHeading === 1,
    note:
      created.length === 6 && othersProposal
        ? ""
        : `提案の用意に失敗（自分${created.length}件 / 他人=${othersProposal ? "あり" : "なし"}）`,
  });

  const visibleBefore = await myVisibleTitles();
  const moreButton = page.getByRole("button", { name: /他\d+件を表示/ });
  const hasMore = (await moreButton.count()) > 0;
  rows.push({
    id: "B72",
    item: "1区画は既定5件で、残りは「他N件を表示」に隠れる",
    expected: "5件 / ボタンあり",
    actual: `${visibleBefore.length}件 / ボタン=${hasMore ? "あり" : "なし"}`,
    ok: visibleBefore.length === 5 && hasMore,
    note: visibleBefore.join(","),
  });

  if (hasMore) await moreButton.first().click();
  await page.waitForTimeout(300);
  const visibleAfter = await myVisibleTitles();
  rows.push({
    id: "B73",
    item: "展開すると隠れていた分が出る",
    expected: "6件",
    actual: `${visibleAfter.length}件`,
    ok: visibleAfter.length === 6,
    note: "",
  });

  // **他人のカードには順位の選択欄を出さない**（上で member として作った提案で見る）
  rows.push({
    id: "B74",
    item: "他人の提案には順位の選択欄が出ない",
    expected: "含まれない",
    actual: visibleAfter.includes(OTHERS_TITLE) ? "含まれている" : "含まれない",
    ok: !visibleAfter.includes(OTHERS_TITLE),
    note: "",
  });

  // いちばん古い「区画テスト1」に1位を付けると、自分の区画の先頭に来る
  // （順位が無いうちは新しい順なので、本来は最後に近い位置にいる）
  await page.getByLabel("区画テスト1の順位").selectOption("1");
  await page.waitForTimeout(1500);
  const reordered = await myVisibleTitles();
  rows.push({
    id: "B75",
    item: "順位を付けると自分の区画の先頭に来る",
    expected: "区画テスト1",
    actual: reordered[0] ?? "（空）",
    ok: reordered[0] === "区画テスト1",
    note: reordered.join(","),
  });

  rows.push({
    id: "B76",
    item: "区画分けと順位変更で例外が出ない",
    expected: "無し",
    actual: problems.slice(0, 3).join(" / ") || "無し",
    ok: problems.length === 0,
    note: "",
  });

  // 後片付け（作ったときと同じ経路で消す）
  for (const c of created) {
    await callApi(`/api/groups/${ids.groupId}/proposals/${c.id}`, "DELETE");
  }
  if (othersProposal) {
    // 他人の提案は admin（グループのオーナー）からでも取り下げられる
    await callApi(`/api/groups/${ids.groupId}/proposals/${othersProposal}`, "DELETE");
  }
  await memberPage.close();
  await memberCtx.close();
  await page.close();
}

// ── Steam連携のモーダル（現在のゲームの表示・付け替え・解除） ──
// **アイコンだけで何をするボタンか分からなかった**のと、**間違えた連携を直せなかった**のが
// 直したかったところ。画面から「いまどのゲームと連携しているか」が読めることまで見る。
//
// **全体を try/catch で包んでいる。** この手の「クリックの連鎖」は、どこか1つの入口が
// 出ない壊れ方をすると locator が30秒待って例外になり、**スイート全体が止まって
// 結果表がまるごと消える**（docs/lessons.md）。壊して確認するたびにそれを踏んだので、
// 残りの項目を「未確認」として埋める形にした。
if (block()) {
  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);

  const EXPECTED = [
    ["B77", "いま連携しているゲームが名前で出る"],
    ["B78", "連携中のゲームの行にだけ印が出る"],
    ["B79", "付け替えは確認を挟む（押しただけでは変わらない）"],
    ["B80", "確認してから付け替えると連携先が変わる"],
    ["B81", "付け替えても元のゲームはリストに残る"],
    ["B82", "連携を解除すると「ゲーム詳細を見る」が消える"],
    ["B83", "連携の付け替え・解除で例外が出ない"],
  ];

  // 連携中のゲーム名は**グループのゲームリストから引く**。
  // `GET /api/albums/:id` は groupGame を含まないため（members だけ）
  const linkedTitle = () =>
    page.evaluate(
      async ([gid, aid]) => {
        const res = await fetch(`/api/groups/${gid}/games`);
        const data = await res.json().catch(() => null);
        return (data?.games ?? []).find((g) => g.albumId === aid)?.title ?? null;
      },
      [ids.groupId, ids.albumId]
    );

  try {
    // seedの「エルデンリング」アルバムは ELDEN RING（1245620）と連携済み
    await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
    await page.getByRole("button", { name: "Steam連携" }).click();
    await page.waitForTimeout(300);

    const currentShown = await page.getByText("現在のゲーム: ELDEN RING").count();
    rows.push({
      id: "B77",
      item: "いま連携しているゲームが名前で出る",
      expected: "1件",
      actual: `${currentShown}件`,
      ok: currentShown === 1,
      note: "",
    });

    // 連携中のゲームを検索すると、その行だけに印が出る
    await page.getByLabel("ゲーム名で検索").fill("ELDEN RING");
    await page.getByRole("button", { name: "検索", exact: true }).click();
    await page.waitForTimeout(800);
    const badgeOnLinked = await page.getByText("これと連携中", { exact: true }).count();

    // 別のゲームを検索して付け替える。**確認を挟む**ので、押しただけでは変わらない
    await page.getByLabel("ゲーム名で検索").fill("ウィッチャー");
    await page.getByRole("button", { name: "検索", exact: true }).click();
    await page.waitForTimeout(800);

    // **連携していない行には印を出さない。** 以前は連携済みのとき全行が同じ印に変わり、
    // どのゲームと連携しているのか画面から読めなかった（「アイコンが分かりづらい」の正体）。
    // 連携中の行で1件・連携していない行で0件の**両方**を見ないと、
    // 「全行に印を出す」壊れ方を検出できない。
    // 数えるのは**バッジの文言だけ**。ボタンのラベルは「連携中」で別の文字にしてある
    // （同じ文字だと両方に当たって件数の意味が無くなる——最初これで判定を間違えた）
    const badgeOnOther = await page.getByText("これと連携中", { exact: true }).count();
    rows.push({
      id: "B78",
      item: "連携中のゲームの行にだけ印が出る",
      expected: "連携中=1件 / 他=0件",
      actual: `連携中=${badgeOnLinked}件 / 他=${badgeOnOther}件`,
      ok: badgeOnLinked === 1 && badgeOnOther === 0,
      note: "",
    });

    await page.getByRole("button", { name: /このゲームに付け替え/ }).first().click();
    await page.waitForTimeout(300);

    const confirmShown = await page
      .getByText(/「ELDEN RING」から「ウィッチャー3」に付け替えます/)
      .count();
    const linkedBeforeConfirm = await linkedTitle();
    rows.push({
      id: "B79",
      item: "付け替えは確認を挟む（押しただけでは変わらない）",
      expected: "確認あり / まだELDEN RING",
      actual: `確認${confirmShown}件 / ${linkedBeforeConfirm ?? "（連携なし）"}`,
      ok: confirmShown === 1 && linkedBeforeConfirm === "ELDEN RING",
      note: "",
    });

    // 「付け替える」で反映される
    await page.getByRole("button", { name: "付け替える" }).click();
    await page.waitForTimeout(1800);
    const afterRelink = await linkedTitle();
    rows.push({
      id: "B80",
      item: "確認してから付け替えると連携先が変わる",
      expected: "ウィッチャー3",
      actual: afterRelink ?? "（連携なし）",
      ok: afterRelink === "ウィッチャー3",
      note: "",
    });

    // 元のゲーム（ELDEN RING）はリストに残っている
    const eldenStillListed = await page.evaluate(async (gid) => {
      const res = await fetch(`/api/groups/${gid}/games`);
      const data = await res.json().catch(() => null);
      return (data?.games ?? []).some((g) => g.steamAppId === 1245620);
    }, ids.groupId);
    rows.push({
      id: "B81",
      item: "付け替えても元のゲームはリストに残る",
      expected: "残る",
      actual: eldenStillListed ? "残る" : "消えた",
      ok: eldenStillListed,
      note: "",
    });

    // 解除すると「ゲーム詳細を見る」が消える
    await reloadSettled(page);
    await page.getByRole("button", { name: "Steam連携" }).click();
    await page.waitForTimeout(300);
    await page.getByRole("button", { name: /ゲームとの連携を解除する/ }).click();
    await page.waitForTimeout(1800);
    const detailLink = await page.getByRole("link", { name: /ゲーム詳細を見る/ }).count();
    rows.push({
      id: "B82",
      item: "連携を解除すると「ゲーム詳細を見る」が消える",
      expected: "0件",
      actual: `${detailLink}件`,
      ok: detailLink === 0,
      note: "",
    });

    rows.push({
      id: "B83",
      item: "連携の付け替え・解除で例外が出ない",
      expected: "無し",
      actual: problems.slice(0, 3).join(" / ") || "無し",
      ok: problems.length === 0,
      note: "",
    });
  } catch (e) {
    // 途中で止まったぶんは「未確認」として残す（表を消さない）
    for (const [id, item] of EXPECTED) {
      if (rows.some((r) => r.id === id)) continue;
      rows.push({
        id,
        item,
        expected: "—",
        actual: "未確認",
        ok: false,
        note: `途中で止まった: ${String(e?.message ?? e).slice(0, 80)}`,
      });
    }
  } finally {
    // 後片付け：seedの状態（ELDEN RINGと連携）に戻す。
    // **戻さないと同じDBに2回流したときの2回目が変わる**（docs/lessons.md）。
    // 壊れて途中で止まった場合も戻すので finally に置く
    await page
      .evaluate(
        async ([aid]) => {
          await fetch(`/api/albums/${aid}/game`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ steamAppId: 1245620, title: "ELDEN RING" }),
          });
        },
        [ids.albumId]
      )
      .catch(() => {});
    await page.close();
  }
}

// ───────────────────────────────────────────────────────────────
// スマホのナビゲーションとスクロール（B84〜B93）
//
// 2026-10 のデザイン刷新で、ハンバーガーとドロワーをやめて下のタブ（BottomTabs）にした。
// **このスイートは最初から 390×844（スマホ相当）で走っている**ので、ここで見るのはタブ側。
// PC幅（1280px）は下で別の context を作って骨組みだけ見る——
// 768px以上を壊しても、390pxだけ見ていると誰も気づけない。
//
// ブロックごと try/catch で包んである。**入口ごとにガードを置くのでは足りない**
// （クリックの連鎖はどこで止まっても以降が全部消える。docs/lessons.md）
if (block()) {
  // 項目名はIDで引く（添字で引くと、順番を入れ替えた瞬間に別の項目名が入る）
  const EXPECTED = {
    B84: "スマホ幅では左のメニューが出ない",
    B85: "スマホ幅では下のタブ5つ（ホーム・グループ・投稿・アルバム・自分）が文字つきで画面の下端に出る（ハンバーガーは無い）",
    B86: "タブで遷移し、今いるタブにだけ印が付く",
    B87: "「自分」タブから自分のページが開き、ログアウトと管理（管理者だけ）が出る",
    B88: "ページのいちばん下（フッター）がタブの裏に隠れない",
    B89: "「自分」から開く画面（設定・使い方）にいる間も「自分」のタブに印が付く",
    B90: "下のタブと本文の下の余白が iPhone のホームバーの高さ（safe-area-inset-bottom）を足す指定になっている",
    B91: "横スクロールが出ない（スマホ幅・表のあるページ）",
    B92: "本文は window がスクロールする（高さを固定したスクローラを作っていない）",
    B93: "ナビの操作で例外が出ない",
  };
  const recorded = new Set();
  // **記録した順ではなくID順で表に入れる。** 確認の都合で順番が前後するため、
  // そのまま push すると表の行がID順にならず読みにくい（レビューで指摘された）
  const localRows = [];
  const rec = (id, expected, actual, ok, note = "") => {
    recorded.add(id);
    localRows.push({ id, item: EXPECTED[id], expected, actual, ok, note });
  };
  const flushRows = () => {
    localRows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    rows.push(...localRows);
    localRows.length = 0;
  };
  const TAB_LABELS = ["ホーム", "グループ", "投稿", "アルバム", "自分"];
  // 今いるタブ（aria-current="page"）の名前の一覧
  const currentTabs = (p) =>
    p.evaluate(() =>
      [...document.querySelectorAll('[data-testid="bottom-tabs"] a[aria-current="page"]')].map((a) => a.textContent.trim())
    );

  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    if (isIgnoredConsole(m)) return;
    problems.push(text.slice(0, 140));
  });

  try {
    await gotoSettled(page, `${BASE}/`);

    const rail = page.locator("aside");
    const railVisible = (await rail.count()) > 0 && (await rail.first().isVisible());
    rec("B84", "出ていない", railVisible ? "出ている" : "出ていない", !railVisible);

    // **画面の下端に付いていることまで見る。** ヘッダーのように `backdrop-filter` を持つ箱の中に置くと、
    // `fixed` が画面ではなくその箱に対して効き、文字もリンクも揃っているのに変な場所に出る（ドロワーで一度やらかした）
    const tabs = page.locator('[data-testid="bottom-tabs"]');
    const tabTexts = (await tabs.count()) > 0 ? (await tabs.getByRole("link").allInnerTexts()).map((t) => t.trim()) : [];
    const tabsBox = (await tabs.count()) > 0 ? await tabs.boundingBox() : null;
    const viewportHeight = page.viewportSize().height;
    const atBottom = tabsBox !== null && Math.abs(tabsBox.y + tabsBox.height - viewportHeight) <= 1;
    const hamburgerCount = await page.getByRole("button", { name: "メニューを開く" }).count();
    rec(
      "B85",
      `${TAB_LABELS.join("・")} / 下端 / ハンバーガー無し`,
      `${tabTexts.join("・") || "タブ無し"} / 下端=${tabsBox ? Math.round(tabsBox.y + tabsBox.height) : "-"}（画面${viewportHeight}） / ハンバーガー${hamburgerCount}件`,
      JSON.stringify(tabTexts) === JSON.stringify(TAB_LABELS) && atBottom && hamburgerCount === 0
    );

    await tabs.getByRole("link", { name: "アルバム" }).click();
    await page.waitForURL("**/albums", { timeout: 15000 });
    await page.waitForTimeout(300);
    const afterAlbums = await currentTabs(page);
    rec(
      "B86",
      "/albums / 印はアルバムだけ",
      `${new URL(page.url()).pathname} / 印: ${afterAlbums.join("・") || "なし"}`,
      new URL(page.url()).pathname === "/albums" && JSON.stringify(afterAlbums) === JSON.stringify(["アルバム"])
    );

    await tabs.getByRole("link", { name: "自分" }).click();
    await page.waitForURL("**/me", { timeout: 15000 });
    await page.waitForTimeout(300);
    const afterMe = await currentTabs(page);
    const signOut = await page.getByRole("button", { name: "ログアウト" }).count();
    const adminLink = await page.locator('main a[href="/admin"]').count();
    rec(
      "B87",
      "/me / 印は自分だけ / ログアウトあり / 管理あり（admin で見ている）",
      `${new URL(page.url()).pathname} / 印: ${afterMe.join("・") || "なし"} / ログアウト${signOut}件 / 管理${adminLink}件`,
      new URL(page.url()).pathname === "/me" && JSON.stringify(afterMe) === JSON.stringify(["自分"]) && signOut === 1 && adminLink === 1
    );

    // 「自分」から開いた先でもタブの印が消えないこと（どこにも印が無いと、今どこにいるのか分からない）
    const subCurrent = [];
    for (const path of ["/settings/discord", "/manual"]) {
      await gotoSettled(page, BASE + path);
      subCurrent.push(`${path}=${(await currentTabs(page)).join("・") || "なし"}`);
    }
    rec("B89", "どちらも 自分", subCurrent.join(" / "), subCurrent.every((s) => s.endsWith("=自分")));

    // **いちばん下まで送ったとき、フッターがタブの裏に隠れていないこと。** 本文の下を空けていないと、
    // ページの最後のボタンが押せなくなる。矩形の比較に加え、その位置で実際に一番上にいるのがフッターかを見る
    await gotoSettled(page, `${BASE}/manual`);
    const footerState = await page.evaluate(async () => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise((r) => setTimeout(r, 300));
      const footer = document.querySelector("footer");
      const tabsEl = document.querySelector('[data-testid="bottom-tabs"]');
      if (!footer || !tabsEl) return { ok: false, detail: "フッターかタブが無い" };
      const f = footer.getBoundingClientRect();
      // **タブの上端は、帯ではなく一番上に出ている部品で測る。** 真ん中の「投稿」の丸は帯から20px上に出ていて、
      // 帯の上端だけで比べていたときは、丸がフッターの文字に重なっているのに通っていた（段階5の画面写真で見つかった）
      const tabsTop = Math.min(...[tabsEl, ...tabsEl.querySelectorAll("*")].map((el) => el.getBoundingClientRect().top));
      const at = document.elementFromPoint(f.left + f.width / 2, f.top + f.height / 2);
      return {
        ok: f.bottom <= tabsTop + 1 && (at === footer || footer.contains(at)),
        detail: `フッター下端=${Math.round(f.bottom)} / タブ（出っぱりを含む）上端=${Math.round(tabsTop)} / その位置=${at?.tagName.toLowerCase() ?? "なし"}`,
      };
    });
    rec("B88", "フッター下端 ≤ タブ（出っぱりを含む）上端 / その位置にフッター", footerState.detail, footerState.ok);

    // **env(safe-area-inset-bottom) は Chromium では0なので、効いた結果は測れない。** 指定そのものを見る。
    // `viewport-fit=cover` が無いと iPhone でもこの値は0のままなので、viewport の指定も合わせて見る
    const safeArea = await page.evaluate(() => {
      const meta = document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
      const tabsEl = document.querySelector('[data-testid="bottom-tabs"]');
      const column = document.querySelector("footer")?.parentElement;
      const uses = (el) => {
        if (!el) return false;
        for (const sheet of document.styleSheets) {
          let rules;
          try {
            rules = sheet.cssRules;
          } catch {
            continue;
          }
          for (const rule of rules) {
            // メディアクエリの中（md:pb-0 など）は数えない。外側の規則だけを見る
            if (!rule.selectorText || !rule.style) continue;
            if (rule.style.paddingBottom.includes("safe-area-inset-bottom") && el.matches(rule.selectorText)) return true;
          }
        }
        return false;
      };
      return { cover: /viewport-fit=cover/.test(meta), tabs: uses(tabsEl), column: uses(column) };
    });
    rec(
      "B90",
      "viewport-fit=cover / タブ・本文の下の余白とも指定あり",
      `cover=${safeArea.cover} / タブ=${safeArea.tabs} / 本文=${safeArea.column}`,
      safeArea.cover && safeArea.tabs && safeArea.column
    );

    // **横スクロールが出ないこと。** `/admin/users` は中に min-w-[820px] の表がある。
    // 抑えているのは `app/(main)/layout.tsx` の内側 div（`overflow-y-auto` が
    // `overflow-x` も `auto` にする）。そこを外すとページ全体が横に流れる
    const widths = [];
    for (const path of ["/", "/admin/users", "/me"]) {
      await gotoSettled(page, BASE + path);
      widths.push(
        await page.evaluate((p) => {
          const el = document.documentElement;
          return { path: p, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
        }, path)
      );
    }
    const overflowing = widths.filter((w) => w.scrollWidth > w.clientWidth + 1);
    rec(
      "B91",
      "どのページも横に溢れない",
      overflowing.length === 0
        ? "溢れなし"
        : overflowing.map((w) => `${w.path}: ${w.scrollWidth}>${w.clientWidth}`).join(" / "),
      overflowing.length === 0,
      widths.map((w) => `${w.path}=${w.scrollWidth}/${w.clientWidth}`).join(" ")
    );

    // **本文は window がスクロールする。** レイアウトの内側 div に高さ（`h-screen` など）を
    // 入れると本物のスクローラになり、`window.scrollY` が動かなくなる——スマホでURLバーが
    // 引っ込まず、縦を常時損する。`min-h` だけなら中身に合わせて伸びるので起きない
    // （この項目は `h-screen overflow-y-auto` に変えると実際に落ちることを確認済み）
    await gotoSettled(page, `${BASE}/manual`);
    const scrollState = await page.evaluate(async () => {
      window.scrollTo(0, 0);
      const el = document.documentElement;
      const scrollable = el.scrollHeight > el.clientHeight + 1;
      window.scrollBy(0, 300);
      await new Promise((r) => setTimeout(r, 200));
      return { scrollable, scrollY: Math.round(window.scrollY) };
    });
    rec(
      "B92",
      "ページが伸びていて window がスクロールする",
      `伸びている=${scrollState.scrollable} / scrollY=${scrollState.scrollY}`,
      scrollState.scrollable && scrollState.scrollY > 0
    );

    rec("B93", "無し", problems.slice(0, 3).join(" / ") || "無し", problems.length === 0);
  } catch (e) {
    for (const [id, item] of Object.entries(EXPECTED)) {
      if (recorded.has(id)) continue;
      localRows.push({
        id,
        item,
        expected: "—",
        actual: "未確認",
        ok: false,
        note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}`,
      });
    }
  } finally {
    flushRows();
    await page.close();
  }
}

// PC幅（1280px）の骨組み。**390pxだけ見ていると768px以上を壊しても気づけない。**
if (block()) {
  // 他の2ブロックと同じ形に揃える。**項目名を記録側と catch 側の2箇所に書いていたのが
  // 欠陥の温床だった**（`localRows` に移したのに catch の判定は `rows` のままで、
  // 途中で落ちると記録済みの行まで「未確認」で二重に積まれる形になっていた）
  const EXPECTED = {
    B94: "PC幅では左のメニューが出ていて、全部の項目に名前が文字で出ている",
    B95: "PC幅では下のタブも上のヘッダーも出ない",
    B96: "PC幅で横スクロールが出ない",
    B97: "PC幅で長いページをスクロールしてもメニューが残る",
    B98: "PC幅ではアカウントが左下に1つ出ていて、押すと自分のページが開く",
    B128: "PCの左メニューにある行き先は、スマホでもタブか「自分」ページから全部行ける",
    B129: "プロフィールで表示名を変えると、ログインし直さなくても左下の名前が変わる（ブラウザから送った名前は使われない）",
    B130: "「たたむ」でアイコンだけの細い列になり、アイコンに乗せると名前が実際に読める",
    B131: "畳んだ状態は再読み込みしても残り、サーバーの最初の描画から畳んだ形で出る（画面の食い違いが出ない）",
    B132: "「広げる」で名前付きに戻り、再読み込みしても広がったまま",
  };
  const recorded = new Set();
  // 確認の都合で順番が前後するので、ID順に並べ直してから表へ入れる
  const localRows = [];
  const rec = (id, expected, actual, ok, note = "") => {
    recorded.add(id);
    localRows.push({ id, item: EXPECTED[id], expected, actual, ok, note });
  };
  const flushRows = () => {
    localRows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    rows.push(...localRows);
    localRows.length = 0;
  };
  const pcContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await pcContext.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({
        token: { name: "admin", email: "admin@example.com", sub: "admin@example.com" },
        secret: SECRET,
        maxAge: 3600,
      }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const pcPage = await pcContext.newPage();
  const phonePage = await context.newPage();
  try {
    await gotoSettled(pcPage, `${BASE}/`);

    // **名前が「文字として読める」ことまで見る。** 以前はアイコンだけのレールで、名前はホバーのツールチップにしか無かった。
    // リンクの数だけを見ると、アイコンだけに戻っても通ってしまう。admin なので 5 + 2 + 管理 = 8項目（navItems.ts）
    const rail = pcPage.locator("aside");
    const railVisible = (await rail.count()) > 0 && (await rail.first().isVisible());
    const items = railVisible
      ? await pcPage.evaluate(() =>
          [...document.querySelectorAll('aside nav a')].map((a) => {
            const label = [...a.querySelectorAll("span")].find((s) => s.textContent.trim());
            const r = label?.getBoundingClientRect();
            return { text: label?.textContent.trim() ?? "", visible: !!r && r.width > 0 && r.right <= window.innerWidth && getComputedStyle(label).opacity === "1" };
          })
        )
      : [];
    const readable = items.filter((i) => i.text && i.visible);
    rec(
      "B94",
      "出ている / 8項目すべてに名前",
      `${railVisible ? "出ている" : "出ていない"} / ${items.length}項目・名前あり${readable.length}`,
      railVisible && items.length === 8 && readable.length === 8,
      readable.map((i) => i.text).join(",")
    );

    const tabsVisible = await pcPage.locator('[data-testid="bottom-tabs"]').isVisible().catch(() => false);
    const headerCount = await pcPage.locator("header").count();
    rec(
      "B95",
      "タブ無し / ヘッダー無し",
      `タブ${tabsVisible ? "出ている" : "無し"} / ヘッダー${headerCount}件`,
      !tabsVisible && headerCount === 0
    );

    // アカウントは左下。押すと「自分」ページ（設定・使い方・ログアウト）へ行く
    const account = pcPage.locator('[data-testid="sidebar-account"]');
    const accountCount = await account.count();
    const accountBox = accountCount > 0 ? await account.boundingBox() : null;
    const vh = pcPage.viewportSize().height;
    const bottomLeft = accountBox !== null && accountBox.x < 240 && accountBox.y + accountBox.height >= vh - 40;
    let landed = "";
    if (accountCount === 1) {
      await account.click();
      await pcPage.waitForURL("**/me", { timeout: 15000 }).catch(() => {});
      landed = new URL(pcPage.url()).pathname;
    }
    rec(
      "B98",
      "1つ / 左下 / /me へ",
      `${accountCount}つ / ${accountBox ? `x=${Math.round(accountBox.x)} 下端=${Math.round(accountBox.y + accountBox.height)}（画面${vh}）` : "-"} / ${landed || "-"}`,
      accountCount === 1 && bottomLeft && landed === "/me"
    );

    // **左下の名前は DB の表示名。** 以前はログイン時の Discord の名前のままで、プロフィールで変えても
    // 「自分」ページ（DBの表示名）と食い違っていた。保存すると画面がセッションの更新を呼び、サーバーが DB から読み直す。
    // 更新の要求にはブラウザが好きな名前を載せられるので、それが左下に出ないことも見る。作業後は元の名前に戻す
    {
      const NEW_NAME = "左下確認テスト";
      const FORGED = "偽の名前テスト";
      const accountText = async () => (await pcPage.locator('[data-testid="sidebar-account"]').innerText()).replace(/\s+/g, " ");
      const original = await pcPage.evaluate(async () => (await (await fetch("/api/users/me")).json())?.user?.name ?? null);
      try {
        await gotoSettled(pcPage, `${BASE}/settings/profile`);
        await pcPage.getByPlaceholder("表示名を入力").fill(NEW_NAME);
        await pcPage.getByRole("button", { name: "変更を保存" }).click();
        await pcPage.getByText("プロフィールを更新しました").waitFor({ timeout: 10000 });
        await pcPage.waitForTimeout(800);
        const afterSave = await accountText();
        // 偽の更新: NextAuth の update() と同じ要求を、名前を載せて直接送る
        await pcPage.evaluate(async (forged) => {
          const { csrfToken } = await (await fetch("/api/auth/csrf")).json();
          await fetch("/api/auth/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ csrfToken, data: { name: forged } }),
          });
        }, FORGED);
        await reloadSettled(pcPage);
        const afterForged = await accountText();
        rec(
          "B129",
          `保存後に「${NEW_NAME}」/ 偽の更新のあとも「${FORGED}」は出ない`,
          `保存後: ${afterSave} / 偽の更新後: ${afterForged}`,
          afterSave.includes(NEW_NAME) && !afterForged.includes(FORGED) && afterForged.includes(NEW_NAME)
        );
      } finally {
        if (original) {
          await pcPage
            .evaluate(async (name) => {
              await fetch("/api/users/me", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
              const { csrfToken } = await (await fetch("/api/auth/csrf")).json();
              await fetch("/api/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ csrfToken, data: {} }) });
            }, original)
            .catch(() => {});
        }
      }
    }

    // **PCで行ける場所はスマホでも全部行けること。** タブは5つしか無いので、残りは「自分」ページが拾う。
    // 片方だけに項目を足すと、画面幅で行ける場所が変わる（CLAUDE.md「ナビの項目は navItems.ts が正本」）
    await gotoSettled(pcPage, `${BASE}/`);
    const pcHrefs = await pcPage.evaluate(() => [...new Set([...document.querySelectorAll("aside a")].map((a) => a.getAttribute("href")))]);
    await gotoSettled(phonePage, `${BASE}/me`);
    const phoneHrefs = await phonePage.evaluate(() => [
      ...new Set(
        [...document.querySelectorAll('[data-testid="bottom-tabs"] a, main a')]
          .filter((a) => a.getBoundingClientRect().width > 0)
          .map((a) => a.getAttribute("href"))
      ),
    ]);
    // ロゴ（/）はタブの「ホーム」と同じ行き先なので、別扱いしなくても突き合わせに入る
    const unreachable = pcHrefs.filter((h) => !phoneHrefs.includes(h));
    rec(
      "B128",
      "行けない行き先 0件",
      unreachable.length === 0 ? `0件（PC ${pcHrefs.length}か所）` : `${unreachable.length}件: ${unreachable.join(", ")}`,
      pcHrefs.length >= 8 && unreachable.length === 0,
      `スマホ: ${phoneHrefs.join(" ")}`.slice(0, 200)
    );

    // **長いページでメニューが流れていかないこと。** `sticky top-0 h-[100dvh]` で画面に残す。
    // これが無いと親のフレックスに引き伸ばされ、スクロールすると上に抜けていく（PCでだけ起きる）
    await gotoSettled(pcPage, `${BASE}/manual`);
    await pcPage.evaluate(() => window.scrollTo(0, 900));
    await pcPage.waitForTimeout(300);
    // **`isVisible()` では測れない。** Playwright の可視判定はビューポート内かを見ないので、
    // 上に抜けていったリンクも「見えている」と返る（これで一度誤判定した）。
    // 画面内に居るかは bounding box の y で見る
    const navAfterScroll = pcPage.locator("aside").getByRole("link", { name: "ShareStaq ホーム" });
    const box = (await navAfterScroll.count()) > 0 ? await navAfterScroll.boundingBox() : null;
    const scrolled = await pcPage.evaluate(() => Math.round(window.scrollY));
    const navStays = box !== null && box.y >= 0 && box.y < vh;
    rec(
      "B97",
      "画面内に居る",
      box === null ? "リンクが無い" : `y=${Math.round(box.y)}（scrollY=${scrolled} / 画面高=${vh}）`,
      navStays && scrolled > 0
    );

    await gotoSettled(pcPage, `${BASE}/`);
    const pcWidth = await pcPage.evaluate(() => {
      const el = document.documentElement;
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    rec(
      "B96",
      "溢れなし",
      `${pcWidth.scrollWidth}/${pcWidth.clientWidth}`,
      pcWidth.scrollWidth <= pcWidth.clientWidth + 1
    );

    // ── 左メニューの折りたたみ（2026-10-21 ユーザー判断: ボタンで開閉・初めては開いた形） ──
    // 畳んだときの名前は、メニューの外に出す吹き出しだけが頼り。**`opacity` と矩形は「出ている」と答えるのに
    // 画面には無い**、という壊れ方をする（`<nav>` の `overflow-y-auto` が吹き出しを切る。以前のレールで実際に起きた）
    // ので、その位置に本当に居るかを `elementFromPoint` で見る。最後は必ず広げた形に戻す
    {
      const hydration = [];
      pcPage.on("console", (m) => {
        if (m.type() === "error" && /#418|#422|#423|#425|hydrat/i.test(m.text())) hydration.push(m.text().slice(0, 120));
      });
      const asideWidth = () => pcPage.locator("aside").evaluate((el) => Math.round(el.getBoundingClientRect().width));
      try {
        await gotoSettled(pcPage, `${BASE}/groups/${ids.groupId}`);
        await pcPage.getByRole("button", { name: "メニューをたたむ" }).click();
        await pcPage.waitForTimeout(400);
        const collapsedWidth = await asideWidth();
        await pcPage.locator("aside nav").getByRole("link", { name: "アルバム" }).hover();
        await pcPage.waitForTimeout(400);
        const tooltip = await pcPage.evaluate(() => {
          const tip = [...document.querySelectorAll("aside nav span")].find((e) => e.textContent === "アルバム");
          if (!tip) return { found: false, opacity: null, hit: false };
          const r = tip.getBoundingClientRect();
          // 吹き出しには `pointer-events-none` が付いている。**`elementFromPoint` はそれを飛ばして下の要素を返す**ので、
          // 測る間だけ戻す（以前、直っているのに落ち続けた）
          const previous = tip.style.pointerEvents;
          tip.style.pointerEvents = "auto";
          const at = document.elementFromPoint(r.x + 5, r.y + r.height / 2);
          tip.style.pointerEvents = previous;
          return { found: true, opacity: getComputedStyle(tip).opacity, hit: at === tip || tip.contains(at) };
        });
        rec(
          "B130",
          "幅80px以下 / 吹き出しがその位置に居る",
          `幅${collapsedWidth}px / ${tooltip.found ? `opacity=${tooltip.opacity} その位置に居る=${tooltip.hit}` : "吹き出しが無い"}`,
          collapsedWidth <= 80 && tooltip.found && tooltip.opacity === "1" && tooltip.hit
        );

        // サーバーが返すHTMLの時点で畳んだ形か（ブラウザで描き直して畳むのでは、開いた瞬間に一度広がる）
        const html = await (await pcContext.request.get(`${BASE}/groups/${ids.groupId}`)).text();
        const ssrCollapsed = /<aside[^>]*data-collapsed="true"/.test(html);
        hydration.length = 0;
        await reloadSettled(pcPage);
        await pcPage.waitForTimeout(300);
        const afterReload = await asideWidth();
        rec(
          "B131",
          "サーバーのHTMLで畳んだ形 / 再読み込み後も80px以下 / 食い違い0件",
          `HTML=${ssrCollapsed ? "畳んだ形" : "開いた形"} / 幅${afterReload}px / 食い違い${hydration.length}件`,
          ssrCollapsed && afterReload <= 80 && hydration.length === 0,
          hydration.slice(0, 2).join(" | ")
        );

        await pcPage.getByRole("button", { name: "メニューを広げる" }).click();
        await pcPage.waitForTimeout(400);
        const expandedWidth = await asideWidth();
        await reloadSettled(pcPage);
        await pcPage.waitForTimeout(300);
        const expandedAfterReload = await asideWidth();
        const labelVisible = await pcPage.locator("aside nav").getByText("アルバム", { exact: true }).isVisible();
        rec(
          "B132",
          "広げた直後も再読み込み後も200px以上 / 名前が出ている",
          `直後${expandedWidth}px / 再読み込み後${expandedAfterReload}px / 名前${labelVisible ? "あり" : "なし"}`,
          expandedWidth >= 200 && expandedAfterReload >= 200 && labelVisible
        );
      } finally {
        await pcPage.evaluate(() => (document.cookie = "ss-sidebar=; path=/; max-age=0")).catch(() => {});
      }
    }
  } catch (e) {
    for (const [id, item] of Object.entries(EXPECTED)) {
      if (recorded.has(id)) continue;
      localRows.push({
        id,
        item,
        expected: "—",
        actual: "未確認",
        ok: false,
        note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}`,
      });
    }
  } finally {
    flushRows();
    await phonePage.close();
    await pcPage.close();
    await pcContext.close();
  }
}

// ───────────────────────────────────────────────────────────────
// Lightbox のスワイプ送り（B99〜B107）
//
// **専用の context を作る。** 既存の390pxの context に `hasTouch` を足すと
// 83件すべての環境が変わる（タッチ端末扱いになると hover の挙動が変わるものがある）。
//
// スワイプは `page.touchscreen` では出せない（tap しか無い）ので、CDP の
// `Input.dispatchTouchEvent` でブラウザ層の本物のタッチを送る。**自分で
// `dispatchEvent` した合成イベントでは、自分のハンドラを呼んだだけになり
// 「ジェスチャが効く」ことの確認にならない。**
if (block()) {
  // **項目名は配列の添字で引かない。** 以前そうしていて、途中で項目を1つ挟んだときに
  // B106 に B108 の名前が入った（表に同じ名前の行が2つ並ぶ）。IDで引けばずれない
  const EXPECTED = {
    B99: "スワイプ用のデータが用意できる（アルバムと写真3枚）",
    B100: "払っている最中はメディアが指に追従する",
    B101: "左へ払うと次のメディアになる",
    B102: "右へ払うと前のメディアに戻る",
    B103: "閾値に届かない払いでは切り替わらない",
    B104: "縦に払っても切り替わらない",
    B105: "最後のメディアで左へ払っても変わらない",
    B106: "矢印ボタンは従来どおり動く",
    B107: "スワイプ操作で例外が出ない",
    B108: "背景を払っても閉じない・ページを離れない（タップでは閉じる）",
  };
  const recorded = new Set();
  // **記録した順ではなくID順で表に入れる。** 確認の都合で順番が前後するため、
  // そのまま push すると表の行がID順にならず読みにくい（レビューで指摘された）
  const localRows = [];
  const rec = (id, expected, actual, ok, note = "") => {
    recorded.add(id);
    localRows.push({ id, item: EXPECTED[id], expected, actual, ok, note });
  };
  const flushRows = () => {
    localRows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    rows.push(...localRows);
    localRows.length = 0;
  };

  const touchContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await touchContext.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({
        token: { name: "admin", email: "admin@example.com", sub: "admin@example.com" },
        secret: SECRET,
        maxAge: 3600,
      }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const page = await touchContext.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    if (isIgnoredConsole(m)) return;
    problems.push(text.slice(0, 140));
  });

  let swipeAlbumId = null;
  const createdPhotoIds = [];

  try {
    const callApi = (path, method, body) =>
      page.evaluate(
        async ([p, m, b]) => {
          const res = await fetch(p, {
            method: m,
            headers: b ? { "content-type": "application/json" } : {},
            body: b ? JSON.stringify(b) : undefined,
          });
          return { status: res.status, json: await res.json().catch(() => null) };
        },
        [path, method, body ?? null]
      );

    await gotoSettled(page, `${BASE}/`);

    // **要るデータは自分で作る。** seedのアルバムは前のスイートが写真を足したり消したり
    // するので、枚数も並びも当てにできない（docs/lessons.md）
    swipeAlbumId = (
      await callApi("/api/albums", "POST", { title: "スワイプ確認用アルバム", groupId: ids.groupId })
    ).json?.album?.id;

    for (let i = 1; i <= 3; i += 1) {
      const bytes = Buffer.from(`swipe-png-${i}-0123456789`);
      const signed = await callApi("/api/photos/upload-url", "POST", {
        contentType: "image/png",
        mediaType: "IMAGE",
        sizeBytes: bytes.length,
      });
      const uploadUrl = signed.json?.upload?.url;
      if (!uploadUrl) break;
      // ストレージへのPUTはブラウザからだと別オリジンになるので Node 側から送る
      await fetch(uploadUrl, {
        method: "PUT",
        headers: { "content-type": "image/png", "content-length": String(bytes.length) },
        body: bytes,
      });
      const made = await callApi("/api/photos", "POST", {
        contentType: "image/png",
        mediaUrl: signed.json.publicUrl,
        sizeBytes: bytes.length,
        albumId: swipeAlbumId,
        gameTitle: `スワイプ${i}`,
      });
      if (made.json?.photo?.id) createdPhotoIds.push(made.json.photo.id);
    }

    rec(
      "B99",
      "アルバム1件 / 写真3枚",
      `アルバム=${swipeAlbumId ? "作れた" : "作れない"} / 写真${createdPhotoIds.length}枚`,
      Boolean(swipeAlbumId) && createdPhotoIds.length === 3
    );

    await gotoSettled(page, `${BASE}/albums/${swipeAlbumId}`);
    await page.locator("main img").first().click();
    await page.waitForSelector("div.fixed.inset-0.z-50", { timeout: 10000 });

    // メディアの箱（払うと指に付いて動く部分）。2026-10-22 に見出しとシートを足してから外枠の直下ではなくなったので、目印で探す
    const mediaBox = '[data-testid="lightbox-media"]';
    const shownUrl = () =>
      page.evaluate((sel) => document.querySelector(`${sel} img`)?.getAttribute("src") ?? null, mediaBox);
    const transform = () =>
      page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).transform : "要素なし";
      }, mediaBox);

    // **払う座標はメディアの箱の中から取る。** 外側（背景）で払うと、確認したいのが
    // 送りなのか背景タップなのか混ざる（最初はそれで B102 以降が全部崩れた）。
    // 箱は写真の場所いっぱいに広がっている（テスト用の画像は中身がPNGではないので読み込みに失敗し、
    // 真ん中に読み込み中の表示が出たまま）。その中の左右15%を払う
    const box = await page.locator(mediaBox).boundingBox();
    const midY = box ? Math.round(box.y + box.height / 2) : 420;
    const leftX = box ? Math.round(box.x + box.width * 0.15) : 110;
    const rightX = box ? Math.round(box.x + box.width * 0.85) : 280;

    const cdp = await touchContext.newCDPSession(page);
    /** 指1本で (fromX,fromY) から (toX,toY) へ払う。離すまでの途中で onMid を呼ぶ */
    async function swipe(fromX, fromY, toX, toY, onMid) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: fromX, y: fromY }],
      });
      const steps = 4;
      for (let i = 1; i <= steps; i += 1) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            {
              x: fromX + ((toX - fromX) * i) / steps,
              y: fromY + ((toY - fromY) * i) / steps,
            },
          ],
        });
      }
      if (onMid) await onMid();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(400);
    }

    const first = await shownUrl();

    // 払っている最中の追従。閾値（画面幅の15%＝約59px）を十分に超える量で動かす
    let midTransform = "未取得";
    await swipe(rightX, midY, leftX, midY, async () => {
      midTransform = await transform();
    });
    rec(
      "B100",
      "translateX が付いている",
      midTransform,
      midTransform.startsWith("matrix(") && !midTransform.startsWith("matrix(1, 0, 0, 1, 0, 0)")
    );

    const second = await shownUrl();
    rec(
      "B101",
      "別のメディアになる",
      first === second ? "変わらない" : "変わった",
      Boolean(first) && Boolean(second) && first !== second
    );

    await swipe(leftX, midY, rightX, midY);
    const backToFirst = await shownUrl();
    rec(
      "B102",
      "1枚目に戻る",
      backToFirst === first ? "戻った" : "戻らない",
      backToFirst === first
    );

    // 閾値（約59px）に届かない払い
    await swipe(rightX, midY, rightX - 30, midY);
    const afterSmall = await shownUrl();
    const restedTransform = await transform();
    rec(
      "B103",
      "変わらない / 位置も戻る",
      `${afterSmall === first ? "変わらない" : "変わった"} / transform=${restedTransform}`,
      afterSmall === first && (restedTransform === "none" || restedTransform === "matrix(1, 0, 0, 1, 0, 0)")
    );

    // 縦の払い（説明パネルを縦に動かしたいときに送られては困る）
    await swipe(Math.round((leftX + rightX) / 2), midY + 150, Math.round((leftX + rightX) / 2), midY - 150);
    const afterVertical = await shownUrl();
    rec(
      "B104",
      "変わらない",
      afterVertical === first ? "変わらない" : "変わった",
      afterVertical === first
    );

    // 最後まで送ってから、さらに左へ払う
    await swipe(rightX, midY, leftX, midY);
    await swipe(rightX, midY, leftX, midY);
    const last = await shownUrl();
    await swipe(rightX, midY, leftX, midY);
    const afterEdge = await shownUrl();
    rec(
      "B105",
      "変わらない",
      afterEdge === last ? "変わらない" : "変わった",
      Boolean(last) && afterEdge === last
    );

    // **背景を払っても、閉じない・ページを離れないこと。** 落とし穴が2つある:
    //   1. タッチ操作の最後にブラウザが click を合成するので、何もしないと
    //      「背景タップ＝閉じる」が走る
    //   2. Chromium は横のオーバースクロールを「スワイプで戻る」として扱うので、
    //      `touch-action: pan-y` が無いと**前のページへ遷移する**（実測で空のページに飛んだ）
    // どちらも「Lightboxが消える」という同じ見え方になるので、URLまで見て区別する。
    // **座標を決め打ちにしない。** 下部の❤️と説明のパネルは中身で高さが変わるので、
    // 「メディアの箱の下＋40px」のような固定値だとパネルの上を叩くことがある
    // （2回目の通しだけ「タップしても閉じない」で落ちた）。
    // 「背景」（写真の周りの余白。data-lightbox-backdrop）がその点に居ることを `elementFromPoint` で確かめてから使う。
    // 見出しの帯や下のシートの上では閉じない・送らない作りなので、そこに当たったら使えない
    const backdrop = await page.evaluate((sel) => {
      const media = document.querySelector('[data-testid="lightbox-media"]')?.getBoundingClientRect();
      const isBackdrop = (x, y) => Boolean(document.elementFromPoint(x, y)?.hasAttribute("data-lightbox-backdrop"));
      const cx = Math.round(window.innerWidth / 2);
      const rows = [];
      if (media) {
        rows.push(Math.round(media.y + media.height * 0.15)); // 写真の場所の上のほう（読み込み中の表示より上）
        rows.push(Math.round(media.y + media.height * 0.85)); // 下のほう
      }
      rows.push(Math.round(window.innerHeight / 2));
      for (const y of rows) {
        // 払う始点・終点・タップ点のどれも背景でなければ使えない
        const xs = [70, cx, 340];
        if (xs.every((x) => isBackdrop(x, y))) {
          return { y, at: "backdrop" };
        }
      }
      // 見つからなければ、何に当たっているかを返して原因が分かるようにする
      const y = rows[0] ?? 100;
      const hit = document.elementFromPoint(70, y);
      return { y, at: `${hit?.tagName}.${(hit?.className ?? "").toString().split(" ")[0]}` };
    }, "div.fixed.inset-0.z-50");

    const backdropY = backdrop.y;
    const urlBeforeBackdrop = new URL(page.url()).pathname;
    const beforeBackdrop = await shownUrl();
    await swipe(70, backdropY, 340, backdropY);
    const openAfterBackdropSwipe = (await page.locator("div.fixed.inset-0.z-50").count()) > 0;
    const urlAfterBackdrop = new URL(page.url()).pathname;
    const movedByBackdrop = openAfterBackdropSwipe ? await shownUrl() : null;
    // 背景をタップしたら閉じる（こちらは従来どおり壊していないこと）。
    //
    // **払った直後にタップしてはいけない。** ブラウザはダブルタップかどうかを待つため、
    // 直前のジェスチャから間を置かないと **click を一切合成しない**（手元の Chromium では
    // 0ms・400msで click 0件、800msで1件）。アプリ側の問題ではない。
    //
    // **待ち時間で解決しようとして2回失敗した。** 900msに延ばしても、CIの Chrome 154 では
    // まだ落ちた（手元は Playwright の Chromium で版が違う）。**時間に頼らず、前の
    // ジェスチャが残っていない状態を作り直してから**タップする
    await reloadSettled(page);
    await page.locator("main img").first().click();
    await page.waitForSelector("div.fixed.inset-0.z-50", { timeout: 10000 });
    const tapY = await page.evaluate(() => {
      const media = document.querySelector('[data-testid="lightbox-media"]')?.getBoundingClientRect();
      const y = media ? Math.round(media.y + media.height * 0.15) : 200;
      return document.elementFromPoint(70, y)?.hasAttribute("data-lightbox-backdrop") ? y : Math.round(window.innerHeight / 2);
    });
    await page.touchscreen.tap(70, tapY);
    await page.waitForTimeout(500);
    const closedByTap = (await page.locator("div.fixed.inset-0.z-50").count()) === 0;
    rec(
      "B108",
      "開いたまま / 同じURL / 前のメディアへ / タップで閉じる",
      `払った後=${openAfterBackdropSwipe ? "開いている" : "閉じた"} / URL=${
        urlBeforeBackdrop === urlAfterBackdrop ? "同じ" : `${urlBeforeBackdrop}→${urlAfterBackdrop}`
      } / 送り=${beforeBackdrop === movedByBackdrop ? "変わらず" : "変わった"} / タップ後=${
        closedByTap ? "閉じた" : "開いている"
      }`,
      openAfterBackdropSwipe &&
        urlBeforeBackdrop === urlAfterBackdrop &&
        Boolean(movedByBackdrop) &&
        movedByBackdrop !== beforeBackdrop &&
        closedByTap,
      `払った位置 y=${backdropY}（${backdrop.at}） / タップ位置 y=${tapY}`
    );

    // 矢印ボタン（スワイプを足したことで壊していないか）。タップで閉じたので開き直す。
    // **閉じ切れていなければ先にEscで閉じる**——開いたままだとサムネイルのクリックが
    // オーバーレイに遮られ、ここから先が全部「未確認」になる
    if ((await page.locator("div.fixed.inset-0.z-50").count()) > 0) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    }
    await page.locator("main img").first().click();
    await page.waitForSelector("div.fixed.inset-0.z-50", { timeout: 10000 });
    const beforeArrow = await shownUrl();
    await page.getByRole("button", { name: "次の写真" }).click();
    await page.waitForTimeout(300);
    const afterArrow = await shownUrl();
    rec(
      "B106",
      "次のメディアになる",
      afterArrow === beforeArrow ? "変わらない" : "変わった",
      Boolean(beforeArrow) && Boolean(afterArrow) && afterArrow !== beforeArrow
    );

    rec("B107", "無し", problems.slice(0, 3).join(" / ") || "無し", problems.length === 0);
  } catch (e) {
    for (const [id, item] of Object.entries(EXPECTED)) {
      if (recorded.has(id)) continue;
      localRows.push({
        id,
        item,
        expected: "—",
        actual: "未確認",
        ok: false,
        note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}`,
      });
    }
  } finally {
    flushRows();
    // 後片付けは作ったときと同じ経路（API）で。DB直で消すとキャッシュが飛ばず、
    // 次に走るスイートが消えた写真をクリックして落ちる（docs/lessons.md）
    try {
      for (const id of createdPhotoIds) {
        await page.evaluate((pid) => fetch(`/api/photos/${pid}`, { method: "DELETE" }), id);
      }
      if (swipeAlbumId) {
        await page.evaluate((aid) => fetch(`/api/albums/${aid}`, { method: "DELETE" }), swipeAlbumId);
      }
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
    await touchContext.close();
  }
}

// ── 管理者のメディア一覧から未分類を振り分ける（チェック → まとめて振り分け → モーダル） ──
// 他の人の投稿を移せる権限は flows（F277・F278）で見ている。ここは画面の配線
// （チェック・下の操作バー・モーダル・移した後に一覧から消える）を見る
if (block()) {
  const page = await context.newPage();
  const problems = [];
  watchPageErrors(page, problems);
  const made = [];
  let albumId = null;
  const callApi = (path, method, body) =>
    page.evaluate(
      async ([p, m, b]) => {
        const res = await fetch(p, { method: m, headers: { "Content-Type": "application/json" }, body: b ? JSON.stringify(b) : undefined });
        return { status: res.status, json: await res.json().catch(() => null) };
      },
      [path, method, body ?? null]
    );
  try {
    await gotoSettled(page, `${BASE}/`);
    albumId = (await callApi("/api/albums", "POST", { title: "振り分け確認用アルバム", groupId: ids.groupId })).json?.album?.id;
    for (const label of ["甲", "乙"]) {
      const bytes = Buffer.from(`assign-browser-${label}-0123456789`);
      const signed = await callApi("/api/photos/upload-url", "POST", { contentType: "image/png", mediaType: "IMAGE", sizeBytes: bytes.length });
      await fetch(signed.json.upload.url, {
        method: "PUT",
        headers: { "content-type": "image/png", "content-length": String(bytes.length) },
        body: bytes,
      });
      const p = await callApi("/api/photos", "POST", { contentType: "image/png", mediaUrl: signed.json.publicUrl, sizeBytes: bytes.length, gameTitle: `画面振り分け${label}` });
      if (p.json?.photo?.id) made.push(p.json.photo.id);
    }

    await gotoSettled(page, `${BASE}/admin/media?album=none`);
    const rowOf = (label) => page.locator("tr", { hasText: `画面振り分け${label}` });

    // 1件だけの「振り分け」はモーダルを開き、Escで閉じる（ページは離れない）
    await rowOf("甲").getByRole("button", { name: "アルバムに振り分け" }).click();
    const singleTitle = (await page.getByRole("dialog").textContent()) ?? "";
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const closed = (await page.getByRole("dialog").count()) === 0 && page.url().includes("/admin/media");
    rows.push({
      id: "B109",
      item: "メディア一覧の未分類の「振り分け」でモーダルが開き（1件）、Escで閉じる",
      expected: "（1件）が出て、閉じてもページに留まる",
      actual: `${singleTitle.includes("（1件）") ? "1件" : singleTitle.slice(0, 40)} / 閉じた=${closed}`,
      ok: singleTitle.includes("（1件）") && closed,
      note: "",
    });

    // 2件をチェック → 下の操作バー → モーダルでグループとアルバムを選んで移す → 一覧から消える
    await rowOf("甲").getByRole("checkbox").check();
    await rowOf("乙").getByRole("checkbox").check();
    const bar = (await page.getByText("未分類 2件を選択中").count()) > 0;
    await page.getByRole("button", { name: /まとめて振り分け/ }).click();
    const dialog = page.getByRole("dialog");
    const bulkTitle = (await dialog.textContent()) ?? "";
    await dialog.locator("#admin-assign-group").selectOption(ids.groupId);
    await dialog.locator("#admin-assign-album").selectOption(albumId);
    await dialog.getByRole("button", { name: "振り分ける" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    await rowOf("甲").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    const gone = (await rowOf("甲").count()) === 0 && (await rowOf("乙").count()) === 0;

    await gotoSettled(page, `${BASE}/admin/media`);
    const inAlbum = ((await rowOf("甲").textContent()) ?? "").includes("振り分け確認用アルバム");
    rows.push({
      id: "B110",
      item: "未分類を2件チェックして「まとめて振り分け」→ モーダルで選んで移すと、未分類の一覧から消えてアルバムに入る",
      expected: "操作バー・（2件）・移した後に消える・アルバム名が付く",
      actual: `バー=${bar} / ${bulkTitle.includes("（2件）") ? "2件" : "件数なし"} / 消えた=${gone} / アルバム=${inAlbum}`,
      ok: bar && bulkTitle.includes("（2件）") && gone && inAlbum,
      note: problems.slice(0, 2).join(" / "),
    });
  } catch (e) {
    for (const id of ["B109", "B110"]) {
      if (rows.some((r) => r.id === id)) continue;
      rows.push({ id, item: "未分類の振り分け（メディア一覧）", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    // 作ったものは同じ経路（API）で消す（docs/lessons.md）
    try {
      for (const id of made) await callApi(`/api/photos/${id}`, "DELETE");
      if (albumId) await callApi(`/api/albums/${albumId}`, "DELETE");
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── ログイン画面のエラーメッセージ（本人向けの文言か） ──
// 以前は環境変数名や設定手順（`NEXTAUTH_URL` を設定し…）を、ログインしようとしている友人に出していた。
// signIn が例外を投げると NextAuth はその例外メッセージを `?error=` に入れてくるので、
// 知らないコードの中身を画面に出さないことも見る。ログイン画面は描画がクライアント側なので実ブラウザで見る
if (block()) {
  const anon = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await anon.newPage();
  const DEV_WORDS = /NEXTAUTH|DISCORD_CLIENT|Vercel|環境変数|YOUR_DOMAIN|リダイレクト URI|prisma|invocation/i;
  const alertText = async (code) => {
    await gotoSettled(page, `${BASE}/login?error=${encodeURIComponent(code)}`);
    const alert = page.getByRole("alert");
    return (await alert.count()) > 0 ? ((await alert.first().textContent()) ?? "") : "";
  };
  try {
    const cases = {
      OAuthCallback: await alertText("OAuthCallback"),
      Configuration: await alertText("Configuration"),
      AccessDenied: await alertText("AccessDenied"),
      junk: await alertText("\nInvalid `prisma.user.update()` invocation: Unique constraint failed"),
    };
    const leaked = Object.entries(cases).filter(([, t]) => DEV_WORDS.test(t)).map(([k]) => k);
    const ok =
      leaked.length === 0 &&
      cases.OAuthCallback.includes("もう一度") && cases.OAuthCallback.includes("エラーコード: OAuthCallback") &&
      cases.Configuration.includes("管理者に連絡") &&
      cases.AccessDenied.includes("招待されていません") &&
      cases.junk.includes("ログインに失敗しました") && !cases.junk.includes("エラーコード");
    rows.push({
      id: "B111",
      item: "ログイン失敗の表示が本人向けの文言で、環境変数名や例外メッセージを出さない（切り分け用のコードだけ小さく添える）",
      expected: "開発者向けの語なし・コードごとの案内・知らないコードは中身を出さない",
      actual: leaked.length ? `開発者向けの語が出た: ${leaked.join(", ")}` : Object.entries(cases).map(([k, t]) => `${k}=${t.slice(0, 18)}`).join(" / "),
      ok,
      note: ok ? "" : JSON.stringify(cases).slice(0, 300),
    });
  } catch (e) {
    rows.push({ id: "B111", item: "ログイン失敗の表示（本人向けの文言）", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await anon.close();
  }
}

// ── 管理者のプレイ記録の画面：追加 → 修正 → 削除がモーダルから通る ──
// API の中身は flows の F293〜F296 で見ている。ここは画面の配線（モーダルの入力が API に渡り、一覧に反映されるか）だけ
if (block()) {
  const page = await context.newPage();
  // 3日前の 20:00〜21:30（JST）。他の記録と取り違えないよう日時で行を探す
  const day = new Date(Date.now() + 9 * 3600000 - 3 * 86400000).toISOString().slice(0, 10);
  const [, mm, dd] = day.split("-").map(Number);
  const rowOf = () => page.locator("li[data-play-session]", { hasText: `${mm}/${dd}(` }).filter({ hasText: "20:00" });
  let stage = "開く";
  try {
    await gotoSettled(page, `${BASE}/admin/play-log?group=${ids.groupId}`);
    stage = "追加";
    await page.getByRole("button", { name: "記録を追加" }).click();
    const dialog = page.getByRole("dialog");
    const gameOptions = await dialog.locator("#play-game option").evaluateAll((os) => os.map((o) => o.value).filter(Boolean));
    await dialog.locator("#play-game").selectOption(gameOptions[0]);
    await dialog.locator("#play-start").fill(`${day}T20:00`);
    await dialog.locator("#play-end").fill(`${day}T21:30`);
    await dialog.locator('input[type="checkbox"]').first().check();
    await dialog.getByRole("button", { name: "追加する" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10000 });
    await rowOf().first().waitFor({ timeout: 10000 });
    const addedText = (await rowOf().first().textContent()) ?? "";

    stage = "修正";
    await rowOf().first().getByRole("button", { name: /記録を修正/ }).click();
    const edit = page.getByRole("dialog");
    await edit.locator("#play-end").fill(`${day}T22:00`);
    await edit.getByRole("button", { name: "保存する" }).click();
    await edit.waitFor({ state: "detached", timeout: 10000 });
    await page.waitForFunction(() => document.body.innerText.includes("2時間"), null, { timeout: 10000 }).catch(() => {});
    const editedText = (await rowOf().first().textContent()) ?? "";

    stage = "削除";
    page.once("dialog", (d) => d.accept());
    await rowOf().first().getByRole("button", { name: /記録を削除/ }).click();
    await rowOf().first().waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    const left = await rowOf().count();

    const ok = addedText.includes("1時間30分") && addedText.includes("手動で追加") && editedText.includes("2時間") && !editedText.includes("2時間30分") && left === 0;
    rows.push({
      id: "B112",
      item: "管理者のプレイ記録の画面で、モーダルから記録を追加・修正・削除でき、一覧に反映される",
      expected: "追加=1時間30分（手動で追加）→ 修正=2時間 → 削除で消える",
      actual: `追加=${addedText.includes("1時間30分")} / 修正=${editedText.includes("2時間")} / 残り=${left}`,
      ok,
      note: ok ? "" : `${addedText.slice(0, 80)} || ${editedText.slice(0, 80)}`,
    });
  } catch (e) {
    rows.push({ id: "B112", item: "管理者のプレイ記録の画面（追加・修正・削除）", expected: "-", actual: "未確認", ok: false, note: `「${stage}」で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    // 残っていたら画面の削除ボタンで消す（作ったのと同じ経路。docs/lessons.md）
    try {
      await gotoSettled(page, `${BASE}/admin/play-log?group=${ids.groupId}`);
      for (let i = 0; i < 5 && (await rowOf().count()) > 0; i++) {
        page.once("dialog", (d) => d.accept());
        await rowOf().first().getByRole("button", { name: /記録を削除/ }).click();
        await page.waitForTimeout(1500);
        await reloadSettled(page);
      }
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── グループ画面の帯（合計プレイ時間）とゲーム一覧の時間（docs/play-log.md §13） ──
// 数え方は lib-checks の F298、HTMLの値は flows の F297。ここは実際の描画：帯がアルバムより上に出て、
// いちばん遊んだゲームへのリンクがあり、ゲーム一覧のカードに時間が出ること
if (block()) {
  const page = await context.newPage();
  let sessionId = null;
  let visibleCards = [];
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}`);
    // **一覧に今見えているカードから選ぶ。** 特定のゲーム（seed の ELDEN RING）を決め打ちにすると、
    // それまでのスイートがステータスを変えた・キャッシュに古いステータスが残った、で一覧の初期の絞り込みから外れ、
    // カードが見つからずに落ちる（CIで1回そうなった。手元では再現しなかった）
    visibleCards = await page.evaluate((gid) =>
      [...document.querySelectorAll(`a[href^="/groups/${gid}/games/"]`)]
        .filter((a) => (a.textContent ?? "").includes("が追加"))
        .map((a) => ({ id: a.getAttribute("href").split("/").pop(), text: (a.textContent ?? "").slice(0, 30) })),
    ids.groupId);
    const gameId = visibleCards[0]?.id;
    if (!gameId) throw new Error("一覧にカードが1枚も見えていない");
    // 管理者のAPIで記録を足す（作ったのと同じ経路で消す。docs/lessons.md）
    const start = new Date(Date.now() - 4 * 86400000);
    const created = await page.evaluate(async ([groupId, gameId, adminId, startIso, endIso]) => {
      const res = await fetch("/api/admin/play-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId, groupGameId: gameId, startedAt: startIso, endedAt: endIso, participantIds: [adminId] }),
      });
      return res.ok ? (await res.json()).id : null;
    }, [ids.groupId, gameId, ids.adminId, start.toISOString(), new Date(start.getTime() + 100 * 60000).toISOString()]);
    sessionId = created;
    await reloadSettled(page);
    const banner = page.getByTestId("play-total-banner");
    const bannerText = (await banner.count()) > 0 ? ((await banner.textContent()) ?? "") : "";
    const bannerBox = (await banner.count()) > 0 ? await banner.boundingBox() : null;
    // 帯は「ようす」の区画の先頭に置く（デザイン刷新の段階5。スマホはタブ、PCは右の列の先頭）。
    // 以前は「アルバムより上」を見ていたが、スマホではアルバムは別のタブなので比べられない
    const bannerFirst = (await banner.count()) > 0
      // 2026-12-19 から「ようす」の先頭は「メモ」（付箋）。帯はその次（メモの区画を除いた先頭）
      ? await banner.evaluate((el) => {
          if (!el.closest('[data-tab="overview"]')) return false;
          const first = [...(el.parentElement?.children ?? [])].find((c) => c.getAttribute("data-testid") !== "group-notes");
          return first === el;
        })
      : false;
    const topLink = await banner.getByRole("link").count();
    // 同じゲーム詳細へのリンクは帯にもあるので、一覧のカード（「〇〇が追加」がある方）に絞る
    const card = page.locator(`a[href="/groups/${ids.groupId}/games/${gameId}"]`).filter({ hasText: "が追加" }).first();
    const cardText = (await card.count()) > 0 ? ((await card.textContent()) ?? "") : "";
    // カードの時間は遊んだアイコン（以前は🎮の絵文字。デザイン刷新の段階2でアイコンにした）＋時間
    const cardPlay = (await card.count()) > 0 && (await card.locator('[data-play-ms] [data-kind="play.session"]').count()) > 0;
    const ok =
      !!created && bannerText.includes("グループで遊んだ時間") && bannerText.includes("時間") &&
      !!bannerBox && bannerFirst && topLink === 1 && cardPlay;
    rows.push({
      id: "B113",
      item: "グループ画面の「ようす」の先頭に「グループで遊んだ時間」の帯が出て、いちばん遊んだゲームへのリンクがあり、ゲーム一覧のカードに時間が出る",
      expected: "帯あり・「ようす」の先頭・リンク1つ・カードに遊んだ時間",
      actual: `記録=${!!created} / 帯=${bannerText.slice(0, 40)} / 先頭=${bannerFirst} / リンク=${topLink} / カード=${cardPlay}`,
      ok,
      // 落ちたときの手掛かり：見えていたカード（ゲームID末尾と文字）
      note: ok ? "" : `カード=${cardText.slice(0, 60)} / 見えていた=${visibleCards.map((c) => `${c.id.slice(-4)}:${c.text}`).join(", ").slice(0, 160)}`,
    });
  } catch (e) {
    rows.push({ id: "B113", item: "グループ画面の帯とゲーム一覧の時間", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)} / 見えていた=${visibleCards.length}枚` });
  } finally {
    try {
      if (sessionId) await page.evaluate((id) => fetch(`/api/admin/play-sessions/${id}`, { method: "DELETE" }), sessionId);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── 活動カレンダーのプレイ記録（docs/play-log.md §11 の段階1） ──
// 中身は lib-checks の F299・flows の F300。ここは実際の描画：スマホ幅（このコンテキストは390px）で
// 日のマスの「🎮2h44m」が切れずに読めること。1行に入らず「🎮2h44…」になっていた（2026-10-18）
if (block()) {
  const page = await context.newPage();
  let sessionId = null;
  try {
    const startJstDay = new Date(Date.now() + 9 * 3600000 - 4 * 86400000).toISOString().slice(0, 10);
    const start = new Date(`${startJstDay}T21:00:00.000+09:00`);
    await gotoSettled(page, `${BASE}/admin/activity?group=${ids.groupId}&month=${startJstDay.slice(0, 7)}`);
    // 管理者のAPIで記録を足す（作ったのと同じ経路で消す。docs/lessons.md）
    sessionId = await page.evaluate(async ([groupId, gameId, adminId, startIso, endIso]) => {
      const res = await fetch("/api/admin/play-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId, groupGameId: gameId, startedAt: startIso, endedAt: endIso, participantIds: [adminId] }),
      });
      return res.ok ? (await res.json()).id : null;
    }, [ids.groupId, ids.gameId, ids.adminId, start.toISOString(), new Date(start.getTime() + 164 * 60000).toISOString()]);
    await reloadSettled(page);
    const fit = await page.evaluate((day) => {
      const cell = [...document.querySelectorAll("a")].find((a) => (a.getAttribute("href") ?? "").endsWith(`date=${day}`));
      const play = cell?.querySelector("[data-play-ms]");
      if (!cell || !play) return null;
      // **マスの外枠ではなく、余白と枠線を除いた内側と比べる。** 外枠と比べていたら、1行に詰めた「🎮2h44m」（38px）が
      // 内側（34px）からはみ出して枠線に食い込んでいるのに通った（折り返しを止めたビルドで確かめた）
      const c = cell.getBoundingClientRect();
      const st = getComputedStyle(cell);
      const left = c.left + parseFloat(st.borderLeftWidth) + parseFloat(st.paddingLeft);
      const right = c.right - parseFloat(st.borderRightWidth) - parseFloat(st.paddingRight);
      const parts = [...play.children].map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent, inside: r.left >= left - 0.5 && r.right <= right + 0.5, clipped: el.scrollWidth > el.clientWidth + 0.5 };
      });
      return { text: play.textContent, icon: !!play.querySelector('[data-kind="play.session"]'), cellWidth: Math.round(right - left), parts };
    }, startJstDay);
    // 部品は🎮・時間・分の3つ（文字を12pxに上げたとき「2h44m」だけで36pxになり、時間と分も折り返せるように分けた。
    // 数は決め打ちせず、つなげると「🎮2h44m」になること・1つも外に出ず切れていないことを見る）
    // 🎮は絵文字ではなくアイコンになった（デザイン刷新の段階2）ので、文字は「2h44m」、アイコンは印（data-kind）で見る
    const ok = !!sessionId && !!fit && fit.icon && fit.parts.map((p) => p.text).join("") === "2h44m" && fit.parts.length >= 2 && fit.parts.every((p) => p.inside && !p.clipped);
    rows.push({
      id: "B114",
      item: "活動カレンダーの日のマスに遊んだアイコンと時間が出て、スマホ幅でも時間が切れずにマスの中に収まる",
      expected: "遊んだアイコンと 2h44m がマスの中・切れない",
      actual: fit ? `アイコン=${fit.icon} ${fit.text} / マスの内側=${fit.cellWidth}px / ${fit.parts.map((p) => `${p.text}:${p.inside ? "中" : "はみ出し"}${p.clipped ? "・切れ" : ""}`).join(" ")}` : `記録=${!!sessionId} / マスが見つからない`,
      ok,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B114", item: "活動カレンダーの日のマスのプレイ時間", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    try {
      if (sessionId) await page.evaluate((id) => fetch(`/api/admin/play-sessions/${id}`, { method: "DELETE" }), sessionId);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── グループ画面の「最近の動き」（docs/play-log.md §11 の段階2） ──
// 中身は lib-checks の F301・flows の F302。ここは実際の描画：スマホ幅（390px）で欄がアルバムより上に出て、
// 横にはみ出さず、「カレンダーで見る」でグループの活動カレンダーに移れること
if (block()) {
  const page = await context.newPage();
  let sessionId = null;
  try {
    // 前のスイートが出来事を残している前提にしない。遊んだ記録を1件、管理者のAPIで足す（同じ経路で消す。docs/lessons.md）
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}`);
    const start = new Date(Date.now() - 2 * 3600000);
    sessionId = await page.evaluate(async ([groupId, gameId, adminId, startIso, endIso]) => {
      const res = await fetch("/api/admin/play-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId, groupGameId: gameId, startedAt: startIso, endedAt: endIso, participantIds: [adminId] }),
      });
      return res.ok ? (await res.json()).id : null;
    }, [ids.groupId, ids.gameId, ids.adminId, start.toISOString(), new Date(start.getTime() + 40 * 60000).toISOString()]);
    await reloadSettled(page);
    const section = page.getByTestId("recent-activity");
    const present = (await section.count()) > 0;
    const box = present ? await section.boundingBox() : null;
    // 「最近の動き」は「ようす」の区画に置く（デザイン刷新の段階5）。以前は「アルバムより上」を見ていた
    const inOverview = present ? await section.evaluate((el) => !!el.closest('[data-tab="overview"]')) : false;
    const count = present ? await section.locator("li[data-kind]").count() : 0;
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    let moved = "";
    let heading = "";
    if (present) {
      await section.getByRole("link", { name: /カレンダーで見る/ }).click();
      await page.waitForURL(/\/activity/, { timeout: 10000 }).catch(() => {});
      await page.waitForLoadState("networkidle");
      moved = new URL(page.url()).pathname;
      heading = ((await page.locator("main h1").first().textContent()) ?? "").trim();
    }
    const ok = !!box && inOverview && count >= 1 && count <= 5 && !overflow &&
      moved === `/groups/${ids.groupId}/activity` && heading.includes("活動カレンダー");
    rows.push({
      id: "B115",
      item: "グループ画面の「最近の動き」が「ようす」に1〜5件出て、スマホ幅で横にはみ出さず、「カレンダーで見る」でグループの活動カレンダーに移れる",
      expected: "「ようす」の中・1〜5件・はみ出しなし・/activity へ移る",
      actual: `欄=${present} / ようす=${inOverview} / 件数=${count} / はみ出し=${overflow} / 移動先=${moved} / 見出し=${heading}`,
      ok,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B115", item: "グループ画面の「最近の動き」", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    try {
      if (sessionId) await page.evaluate((id) => fetch(`/api/admin/play-sessions/${id}`, { method: "DELETE" }), sessionId);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── グループ画面の見出しの大きさを「最近の動き」に揃える／「ゲーム提案」→「ウィッシュリスト」（2026-10-18 ユーザー判断） ──
if (block()) {
  const page = await context.newPage();
  let sessionId = null;
  try {
    // 「最近の動き」が必ず出るように、遊んだ記録を1件足す（作ったのと同じ経路で消す。docs/lessons.md）
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}`);
    const start = new Date(Date.now() - 2 * 3600000);
    sessionId = await page.evaluate(async ([groupId, gameId, adminId, startIso, endIso]) => {
      const res = await fetch("/api/admin/play-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId, groupGameId: gameId, startedAt: startIso, endedAt: endIso, participantIds: [adminId] }),
      });
      return res.ok ? (await res.json()).id : null;
    }, [ids.groupId, ids.gameId, ids.adminId, start.toISOString(), new Date(start.getTime() + 40 * 60000).toISOString()]);
    await reloadSettled(page);
    const sizes = await page.evaluate(() => {
      const size = (el) => (el ? getComputedStyle(el).fontSize : null);
      const heads = [...document.querySelectorAll("main h2")];
      const byText = (t) => heads.find((h) => (h.textContent ?? "").trim() === t);
      return {
        recent: size(byText("最近の動き")),
        album: size(byText("アルバム")),
        games: size(byText("みんなのゲーム")),
        wishlist: size(byText("ウィッシュリスト")),
        oldName: heads.some((h) => (h.textContent ?? "").includes("ゲーム提案")),
      };
    });
    const ok = !!sizes.recent && sizes.album === sizes.recent && sizes.games === sizes.recent && sizes.wishlist === sizes.recent && !sizes.oldName;
    rows.push({
      id: "B116",
      item: "グループ画面の「アルバム」「みんなのゲーム」「ウィッシュリスト」の見出しが「最近の動き」と同じ大きさで、「ゲーム提案」の見出しは残っていない",
      expected: "4つとも同じ文字の大きさ・旧名なし",
      actual: `最近の動き=${sizes.recent} / アルバム=${sizes.album} / みんなのゲーム=${sizes.games} / ウィッシュリスト=${sizes.wishlist} / 旧名=${sizes.oldName}`,
      ok,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B116", item: "グループ画面の見出しの大きさ", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    try {
      if (sessionId) await page.evaluate((id) => fetch(`/api/admin/play-sessions/${id}`, { method: "DELETE" }), sessionId);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── ゲーム詳細のプレイ履歴は枠の中でスクロールする（2026-10-18 ユーザー判断） ──
// 記録を8回ぶん足して、一覧が縦に伸びず（枠の高さで止まり）、中身は枠の中でスクロールできること
if (block()) {
  const page = await context.newPage();
  const made = [];
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}/games/${ids.gameId}`);
    for (let i = 0; i < 8; i++) {
      const start = new Date(Date.now() - (30 + i) * 86400000);
      const id = await page.evaluate(async ([groupId, gameId, adminId, startIso, endIso]) => {
        const res = await fetch("/api/admin/play-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ groupId, groupGameId: gameId, startedAt: startIso, endedAt: endIso, participantIds: [adminId] }),
        });
        return res.ok ? (await res.json()).id : null;
      }, [ids.groupId, ids.gameId, ids.adminId, start.toISOString(), new Date(start.getTime() + 60 * 60000).toISOString()]);
      if (id) made.push(id);
    }
    await reloadSettled(page);
    const list = page.getByTestId("group-play-sessions");
    const m = (await list.count()) > 0
      ? await list.evaluate((el) => {
          const before = el.scrollTop;
          el.scrollTop = el.scrollHeight;
          return { rows: el.children.length, client: el.clientHeight, scroll: el.scrollHeight, moved: el.scrollTop > before, overflowY: getComputedStyle(el).overflowY };
        })
      : null;
    const ok = made.length === 8 && !!m && m.rows >= 8 && m.scroll > m.client && m.moved && m.overflowY === "auto";
    rows.push({
      id: "B117",
      item: "ゲーム詳細のプレイ履歴が縦に伸びず、枠の中でスクロールして見られる",
      expected: "8回ぶん並び・枠より中身が高く・枠の中でスクロールできる",
      actual: m ? `記録=${made.length} / 行=${m.rows} / 枠=${m.client}px 中身=${m.scroll}px / スクロール=${m.moved} / overflow-y=${m.overflowY}` : `記録=${made.length} / 一覧が無い`,
      ok,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B117", item: "ゲーム詳細のプレイ履歴のスクロール", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    try {
      for (const id of made) await page.evaluate((x) => fetch(`/api/admin/play-sessions/${x}`, { method: "DELETE" }), id);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── 「ゲームを追加」を「みんなのゲーム」の見出しの横に置く（2026-10-18 ユーザー判断） ──
// アルバムの「新規アルバム」と同じ並び（見出しと同じ行）にあり、区画を畳んでいても押せば開いて検索モーダルが出ること
if (block()) {
  const page = await context.newPage();
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=games`);
    const head = page.locator("main h2").filter({ hasText: /^みんなのゲーム$/ }).first();
    const addButton = page.getByRole("button", { name: "ゲームを追加" });
    const count = await addButton.count();
    const headBox = await head.boundingBox();
    const buttonBox = count === 1 ? await addButton.boundingBox() : null;
    // 同じ行＝縦の中心が見出しの高さの中に入っている
    const sameRow = !!headBox && !!buttonBox && Math.abs(headBox.y + headBox.height / 2 - (buttonBox.y + buttonBox.height / 2)) < headBox.height;
    // 畳んでから押す
    await head.getByRole("button").click();
    const collapsed = (await page.getByPlaceholder("ゲーム名で検索").count()) === 0 && (await page.getByText("全ジャンル").count()) === 0;
    if (count === 1) await addButton.click();
    const modal = page.getByRole("heading", { name: "ゲームをリストに追加" });
    await modal.waitFor({ timeout: 5000 }).catch(() => {});
    const modalShown = (await modal.count()) > 0;
    const reopened = (await page.getByText("全ジャンル").count()) > 0;
    if (modalShown) await page.getByRole("button", { name: "閉じる" }).first().click();
    const ok = count === 1 && sameRow && collapsed && modalShown && reopened;
    rows.push({
      id: "B118",
      item: "「ゲームを追加」が「みんなのゲーム」の見出しと同じ行にあり、区画を畳んでいても押すと開いて検索モーダルが出る",
      expected: "ボタン1つ・見出しと同じ行・畳んだ後に押すと区画が開きモーダルが出る",
      actual: `ボタン=${count} / 同じ行=${sameRow} / 畳めた=${collapsed} / モーダル=${modalShown} / 区画が開いた=${reopened}`,
      ok,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B118", item: "「ゲームを追加」の位置", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await page.close();
  }
}

// ── ウィッシュリストのカードに価格を出す（2026-10-19 ユーザー判断: 最安値はSteamだけ） ──
// 2026-10-21 に2行へ変えた（ユーザー判断）:「現在：~~¥8,600~~ ¥4,730 (-45%)」「最安：¥4,730 [最安値]」。
// 価格はカードが出てからあとで読み込む。スマホ幅（390px）と、列がいちばん狭くなる PC 幅（1280px・列300px台）の両方で、
// どの部分も切れず、割引前の値段に取り消し線が付いていること。
// seed の提案は前のスイートで決着しうるので、自分でグループと提案を作る（stub: 定価 ¥8,600・¥4,730・-45%・Steamの最安値 ¥4,730）
if (block()) {
  const page = await context.newPage();
  let priceGroupId = null;
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}`);
    priceGroupId = await page.evaluate(async (name) => {
      const res = await fetch("/api/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      const group = res.ok ? (await res.json()).group : null;
      if (!group) return null;
      await fetch(`/api/groups/${group.id}/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steamAppId: 1245620, title: "ELDEN RING" }),
      });
      return group.id;
    }, `価格の表示テスト-${Date.now()}`);
    const measure = async () => {
      const box = page.getByTestId("wishlist-price").first();
      await box.waitFor({ timeout: 8000 }).catch(() => {});
      if ((await box.count()) === 0) return null;
      return box.evaluate((el) => {
        const lineOf = (id) => {
          const line = el.querySelector(`[data-testid="${id}"]`);
          if (!line) return null;
          return {
            parts: Array.from(line.children).map((c) => ({ t: c.textContent, tag: c.tagName, cut: c.scrollWidth > c.clientWidth })),
            cut: line.scrollWidth > line.clientWidth,
          };
        };
        return {
          now: lineOf("wishlist-price-now"),
          low: lineOf("wishlist-price-low"),
          width: Math.round(el.getBoundingClientRect().width),
          pageWide: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
    };
    const judge = (m) =>
      !!m && !!m.now && !!m.low &&
      m.now.parts.map((x) => x.t).join("|") === "現在：|¥8,600|¥4,730|(-45%)" &&
      m.now.parts[1].tag === "S" &&
      m.low.parts.map((x) => x.t).join("|") === "最安：|¥4,730|最安値" &&
      [...m.now.parts, ...m.low.parts].every((x) => !x.cut) && !m.now.cut && !m.low.cut && !m.pageWide;
    const show = (m) =>
      m
        ? `${m.now?.parts.map((x) => x.t).join("|")} ／ ${m.low?.parts.map((x) => x.t).join("|")}（幅${m.width}px・取り消し線=${m.now?.parts[1]?.tag === "S"}・切れ=${[...(m.now?.parts ?? []), ...(m.low?.parts ?? [])].filter((x) => x.cut).map((x) => x.t).join(",") || "なし"}・横はみ出し=${m.pageWide}）`
        : "価格が出ない";
    await gotoSettled(page, `${BASE}/groups/${priceGroupId}?tab=wishlist`);
    const phone = await measure();
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoSettled(page, `${BASE}/groups/${priceGroupId}`);
    const pc = await measure();
    const ok = !!priceGroupId && judge(phone) && judge(pc);
    rows.push({
      id: "B119",
      item: "ウィッシュリストのカードの価格が2行（現在：割引前に取り消し線・今の値段・割引率 ／ 最安：Steamの最安値・最安値の印）で出て、スマホ幅でもPC幅でも切れない",
      expected: "現在：|¥8,600(取り消し線)|¥4,730|(-45%) ／ 最安：|¥4,730|最安値・390pxと1280pxでどれも切れない",
      actual: `390px: ${show(phone)} / 1280px: ${show(pc)}`,
      ok,
      note: priceGroupId ? "" : "グループを作れなかった",
    });
  } catch (e) {
    rows.push({ id: "B119", item: "ウィッシュリストのカードの価格", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    try {
      if (priceGroupId) await page.evaluate((id) => fetch(`/api/groups/${id}`, { method: "DELETE" }), priceGroupId);
    } catch {
      // 片付けに失敗しても結果の表は残す
    }
    await page.close();
  }
}

// ── 「3時間前」の表示でハイドレーションが食い違わない（B93 が時々落ちていた原因） ──
// アルバムのカードはクライアント部品（AlbumSearch・ExpandableAlbumGrid）の中で描かれる。
// そこで Date.now() から「N分前」を計算していたため、サーバーとブラウザの間で分や時間の境目を
// またいだ回だけ文字が食い違い、React #425/#422 が出ていた（B93 の「ナビの開閉で例外が出ない」で /albums を開いたとき）。
// 境目は偶然にしかまたがないので、**ブラウザの時計だけを40日進めて**必ずまたがせる。直す前のビルドでは毎回落ちる
if (block()) {
  const shifted = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await shifted.addCookies(await context.cookies());
  await shifted.addInitScript(() => {
    const real = Date.now;
    Date.now = () => real() + 40 * 24 * 60 * 60 * 1000;
  });
  const page = await shifted.newPage();
  const problems = [];
  watchPageErrors(page, problems, "B120");
  try {
    const seen = [];
    // グループ画面のアルバムはスマホではタブの中なので、アルバムのタブを開く（デザイン刷新の段階5）
    for (const path of ["/albums", `/groups/${ids.groupId}?tab=albums`]) {
      await gotoSettled(page, BASE + path);
      // カードが出ていないと何も確かめていないことになるので、「〜前」が描かれていることも見る
      const labels = await page.evaluate(() => (document.querySelector("main")?.innerText.match(/(たった今|\d+(分|時間|日|ヶ月|年)前)/g) ?? []).length);
      seen.push(`${path.startsWith("/groups") ? "グループ" : "/albums"}=${labels}件`);
    }
    const allShown = seen.every((x) => !x.endsWith("=0件"));
    rows.push({
      id: "B120",
      item: "ブラウザの時計がずれていても、アルバムのカードの「〜前」の表示で例外が出ない（/albums・グループ画面）",
      expected: "例外なし・どちらのページもカードの「〜前」が出ている",
      actual: `${problems.slice(0, 2).join(" / ") || "例外なし"} / ${seen.join(" ")}`,
      ok: problems.length === 0 && allShown,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B120", item: "アルバムのカードのハイドレーション", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await shifted.close();
  }
}

// ── ゲーム詳細の「情報を更新」がハイドレーションで食い違わない（B08 を追っていて見つけた） ──
// RefreshGameDataButton は (1) 日時をタイムゾーン指定なしで文字にしていたため、サーバー（Vercel は UTC）と
// ブラウザ（日本）で必ず違う文字になり（#425）、(2)「まだ更新できない」をブラウザの時計で判定していたため、
// 時計がずれていると「次に更新できるのは…」の行の有無が食い違っていた（#418）。どちらも #422 を伴う。
// このテスト環境はサーバーもブラウザも UTC なので、**ブラウザだけを日本時間にする／時計だけをずらす**ことで起こす。
// 直前に「情報を更新」を押して、最終更新の時刻がある・まだ更新できない状態を作ってから開く
if (block()) {
  const gamePath = `/groups/${ids.groupId}/games/${ids.gameId}`;
  const prep = await context.newPage();
  let prepared = "未実行";
  try {
    await gotoSettled(prep, BASE + gamePath);
    // 429（直近に更新済み）でも「まだ更新できない」状態になっているので、どちらでもよい
    prepared = String(await prep.evaluate((u) => fetch(u, { method: "POST" }).then((r) => r.status), `/api/groups/${ids.groupId}/games/${ids.gameId}/refresh`));
  } catch (e) {
    prepared = `失敗: ${String(e.message ?? e).slice(0, 60)}`;
  } finally {
    await prep.close();
  }

  const cases = [
    { id: "B121", item: "ブラウザが日本時間でも、ゲーム詳細の「最終更新」の日時で例外が出ない", options: { timezoneId: "Asia/Tokyo" }, shiftMs: 0 },
    { id: "B122", item: "ブラウザの時計がずれていても、ゲーム詳細の「次に更新できるのは…」で例外が出ない", options: {}, shiftMs: 24 * 60 * 60 * 1000 + 60 * 1000 },
  ];
  for (const c of cases) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...c.options });
    await ctx.addCookies(await context.cookies());
    if (c.shiftMs) {
      await ctx.addInitScript((ms) => {
        const real = Date.now;
        Date.now = () => real() + ms;
      }, c.shiftMs);
    }
    const page = await ctx.newPage();
    const problems = [];
    watchPageErrors(page, problems, c.id);
    try {
      // **React 19 はこの食い違いを報告しないことがある。** Next.js 15（React 19）に上げたあと、タイムゾーン指定を外して
      // 壊したところ、loading.tsx を戻したビルドではサーバー「00:25」・ブラウザ「09:25」と食い違ったまま例外もコンソールの
      // エラーも出ず、例外だけを見ていた B121 は通った（loading.tsx の無いビルドでは #418 が出た。条件で変わる）。
      // なのでサーバーが返した HTML の時刻と、ブラウザで描かれた時刻を直接比べる
      const serverHtml = await (await ctx.request.get(BASE + gamePath)).text();
      const serverWhen = (serverHtml.replace(/<!-- -->/g, "").match(/最終更新: ([^<]+)</) ?? [])[1] ?? null;
      await gotoSettled(page, BASE + gamePath);
      await page.waitForTimeout(500);
      // 何も描かれていないのに通る、を防ぐ。ボタンと最終更新の時刻が出ていること
      const shown = await page.evaluate(() => ({
        button: [...document.querySelectorAll("button")].some((b) => b.textContent?.includes("情報を更新")),
        refreshed: document.body.innerText.includes("最終更新:"),
        when: (document.body.innerText.match(/最終更新: ([^\n]+)/) ?? [])[1]?.trim() ?? null,
      }));
      const sameWhen = c.id !== "B121" || (serverWhen !== null && serverWhen.trim() === shown.when);
      rows.push({
        id: c.id,
        item: c.item,
        expected: c.id === "B121" ? "例外なし・最終更新の時刻がサーバーとブラウザで同じ" : "例外なし・「情報を更新」と最終更新の時刻が出ている",
        actual: `${problems.slice(0, 2).join(" / ") || "例外なし"} / ボタン=${shown.button} 最終更新=${shown.refreshed}${c.id === "B121" ? `（サーバー=${serverWhen} ブラウザ=${shown.when}）` : ""}（準備の更新=${prepared}）`,
        ok: problems.length === 0 && shown.button && shown.refreshed && sameWhen,
        note: "",
      });
    } catch (e) {
      rows.push({ id: c.id, item: c.item, expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    } finally {
      await ctx.close();
    }
  }
}

// ── 文字の大きさと濃さ（デザイン刷新の段階1） ──
// 以前は9〜11pxの文字が372か所あり、補助の文字は背景との明るさの差が 3.2:1 しかなかった。
// 決まり（tailwind.config.js）の値を変えただけなので、**決まりを通らない直書きが残っていると、その所だけ古いまま**になる。
// 主な画面で実際に描かれた文字を全部見て、12px未満と、背景との差が 4.5:1 未満のものを数える。
// 除くもの: 写真・グラデーションの上の文字（背景の色を測れない）、押せない状態（半透明）の部品、見えない文字。
// 管理画面（/admin）は刷新の対象外なので見ない
if (block()) {
  const PAGES = ["/", `/groups/${ids.groupId}`, `/groups/${ids.groupId}?tab=albums`, `/groups/${ids.groupId}?tab=games`, `/groups/${ids.groupId}?tab=wishlist`, `/groups/${ids.groupId}/settings`, `/groups/${ids.groupId}/games/${ids.gameId}`, "/albums", `/albums/${ids.albumId}`, `/groups/${ids.groupId}/activity`, "/manual", "/updates", "/upload", "/settings/profile", "/me"];
  const small = [];
  const low = [];
  let checked = 0;
  try {
    await forEachPage(context, PAGES, async (page, path) => {
      await gotoSettled(page, BASE + path);
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const parse = (c) => {
          const m = c && c.match(/rgba?\(([^)]+)\)/);
          if (!m) return null;
          const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
          return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
        };
        const blend = (top, bottom) => ({
          r: top.r * top.a + bottom.r * (1 - top.a),
          g: top.g * top.a + bottom.g * (1 - top.a),
          b: top.b * top.a + bottom.b * (1 - top.a),
          a: 1,
        });
        const lum = ({ r, g, b }) => {
          const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (x, y) => {
          const [a, b] = [lum(x), lum(y)].sort((p, q) => q - p);
          return (a + 0.05) / (b + 0.05);
        };
        const out = { small: [], low: [], checked: 0 };
        for (const el of document.querySelectorAll("body *")) {
          if (!Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
          if (el.closest("[aria-hidden='true'], option, script, style, noscript")) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 3 || rect.height < 3) continue;
          const cs = getComputedStyle(el);
          if (cs.visibility !== "visible" || cs.display === "none") continue;
          let opacity = 1;
          let overImage = false;
          const layers = [];
          let done = false;
          for (let n = el; n; n = n.parentElement) {
            const ns = getComputedStyle(n);
            opacity *= Number(ns.opacity);
            if (done) continue;
            if (ns.backgroundImage !== "none") overImage = true;
            const c = parse(ns.backgroundColor);
            if (c && c.a > 0) {
              layers.push(c);
              if (c.a >= 1) done = true;
            }
          }
          if (opacity < 1 || el.closest("button:disabled, [aria-disabled='true']")) continue;
          // 写真の上の文字（アルバムのカードなど）は、背景が img なので色を測れない
          const parentBox = el.closest("a, div, li, section");
          if (parentBox && parentBox.querySelector("img, video") && getComputedStyle(el).position !== "static") overImage = true;
          const text = el.textContent.trim().slice(0, 30);
          const size = parseFloat(cs.fontSize);
          out.checked++;
          if (size < 11.5) out.small.push(`${text}（${size}px）`);
          if (overImage) continue;
          let bg = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
          let fg = parse(cs.color);
          if (!fg) continue;
          if (fg.a < 1) fg = blend(fg, bg);
          const bold = Number(cs.fontWeight) >= 700;
          const large = size >= 24 || (bold && size >= 18.66);
          const cr = ratio(fg, bg);
          if (cr < (large ? 3 : 4.5)) out.low.push(`${text}（${cr.toFixed(2)}:1）`);
        }
        return out;
      });
      checked += r.checked;
      small.push(...r.small.map((x) => `${path} ${x}`));
      low.push(...r.low.map((x) => `${path} ${x}`));
    });
    rows.push({
      id: "B123",
      item: "主な画面に12px未満の文字が無い（管理画面は除く）",
      expected: "0件",
      actual: `${small.length}件 / 見た文字 ${checked}か所`,
      ok: checked > 100 && small.length === 0,
      note: small.slice(0, 4).join(" | ").slice(0, 200),
    });
    rows.push({
      id: "B124",
      item: "主な画面の文字が背景との明るさの差 4.5:1 以上ある（大きい文字は3:1。写真の上と押せない部品は除く）",
      expected: "0件",
      actual: `${low.length}件 / 見た文字 ${checked}か所`,
      ok: checked > 100 && low.length === 0,
      note: low.slice(0, 4).join(" | ").slice(0, 200),
    });
  } catch (e) {
    for (const id of ["B123", "B124"]) {
      rows.push({ id, item: "文字の大きさと濃さ", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  }
}

// ── 等幅フォントと絵文字（デザイン刷新の段階2） ──
// 以前は font-mono を日本語の文にまで使っていて（572か所）、活動の記録は絵文字（📷📁💡🎮）をそのまま出していた。
// 等幅は数字が並ぶ所（font-num）だけ、種類の印は線のアイコン（ActivityIcon）に揃えた。
// 実際に描かれた文字で、「日本語の文が等幅で描かれている所」と「本文に出ている絵文字」を数える。
// 使い方の説明ページは文章の中で絵文字に触れるので、絵文字の数からは外す（等幅は見る）
if (block()) {
  const PAGES = ["/", `/groups/${ids.groupId}`, `/groups/${ids.groupId}?tab=albums`, `/groups/${ids.groupId}?tab=games`, `/groups/${ids.groupId}?tab=wishlist`, `/groups/${ids.groupId}/settings`, `/groups/${ids.groupId}/games/${ids.gameId}`, "/albums", `/albums/${ids.albumId}`, `/groups/${ids.groupId}/activity`, "/manual", "/updates", "/upload", "/settings/profile", "/me"];
  const monoJa = [];
  const emoji = [];
  let checked = 0;
  try {
    await forEachPage(context, PAGES, async (page, path) => {
      await gotoSettled(page, BASE + path);
      await page.waitForTimeout(300);
      const r = await page.evaluate((skipEmoji) => {
        const ja = /[\u3040-\u30ff\u4e00-\u9fff]/g;
        const em = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
        const out = { monoJa: [], emoji: [], checked: 0 };
        for (const el of document.querySelectorAll("body *")) {
          const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
          if (!own) continue;
          if (el.closest("script, style, noscript, option")) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 3 || rect.height < 3) continue;
          out.checked++;
          const jaCount = (own.match(ja) ?? []).length;
          const family = getComputedStyle(el).fontFamily;
          if (jaCount >= 4 && jaCount / own.length > 0.5 && /^"?JetBrains Mono/.test(family)) out.monoJa.push(own.slice(0, 24));
          if (!skipEmoji && em.test(own)) out.emoji.push(own.slice(0, 24));
        }
        return out;
      }, path === "/manual");
      checked += r.checked;
      monoJa.push(...r.monoJa.map((x) => `${path} ${x}`));
      emoji.push(...r.emoji.map((x) => `${path} ${x}`));
    });
    rows.push({
      id: "B125",
      item: "主な画面で、日本語の文が等幅フォントで描かれておらず、本文に絵文字が出ていない（使い方の説明ページの絵文字は除く）",
      expected: "等幅の日本語 0件・絵文字 0件",
      actual: `等幅の日本語 ${monoJa.length}件・絵文字 ${emoji.length}件 / 見た文字 ${checked}か所`,
      ok: checked > 100 && monoJa.length === 0 && emoji.length === 0,
      note: [...monoJa, ...emoji].slice(0, 4).join(" | ").slice(0, 200),
    });
  } catch (e) {
    rows.push({ id: "B125", item: "等幅フォントと絵文字", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  }
}

// ── 言葉の整理（デザイン刷新の段階3） ──
// 「気になる」が3つの別のものに使われていた: ゲームの状態（WISHLIST）、自分が狙っている印、提案へのリアクション。
// それぞれ「プレイ予定」「ねらってる」「様子見」に分けた（提案の「興味なし」も「パス」に）。
// 画面の文字だけでなく title と aria-label も見る（グループ画面の提案カードはリアクションの名前を title にだけ持っている）。
// **提案は自分で作る。** seed の提案は前のスイートで採用済みになっていて、リアクションの欄が出ない（通しで1回落ちた）。
// 活動の記録は補足にDBの値をそのまま出していた（「WISHLIST → PLAYING」「LIKE」「👍 2」）ので、英字の値も古い呼び方として数える。
// 「様子見」で投票しておくと、活動の画面に投票の記録が必ず1件並ぶ
if (block()) {
  const OLD = /気になる|気になって|興味なし|\b(WISHLIST|PLAYING|BACKLOG|COMPLETED|LIKE|MAYBE|PASS)\b/;
  const NEW = ["プレイ予定", "ねらってる", "様子見", "パス"];
  const page = await context.newPage();
  const old = [];
  let all = "";
  let proposalId = null;
  try {
    await page.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
    proposalId = await page.evaluate(async (gid) => {
      const res = await fetch(`/api/groups/${gid}/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steamAppId: 7700126, title: "言葉の整理テスト" }),
      });
      const id = (await res.json().catch(() => null))?.proposal?.id ?? null;
      if (id) {
        await fetch(`/api/groups/${gid}/proposals/${id}/reactions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "MAYBE" }),
        });
      }
      return id;
    }, ids.groupId);
    if (!proposalId) throw new Error("提案を作れなかった");
    // グループ画面はスマホでは区画がタブに分かれ、隠れた区画の文字は innerText に入らないので、タブごとに開く
    const PAGES = [`/groups/${ids.groupId}`, `/groups/${ids.groupId}?tab=games`, `/groups/${ids.groupId}?tab=wishlist`, `/groups/${ids.groupId}/games/${ids.gameId}`, `/groups/${ids.groupId}/proposals/${proposalId}`, `/groups/${ids.groupId}/activity`];
    for (const path of PAGES) {
      await gotoSettled(page, BASE + path);
      await page.waitForTimeout(300);
      const text = await page.evaluate(() =>
        [
          document.body.innerText,
          ...[...document.querySelectorAll("[title], [aria-label]")].map((el) => `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`),
        ].join("\n")
      );
      for (const line of text.split("\n")) if (OLD.test(line)) old.push(`${path} ${line.trim().slice(0, 30)}`);
      all += text;
    }
    const missing = NEW.filter((w) => !all.includes(w));
    rows.push({
      id: "B126",
      item: "グループ・ゲーム詳細・提案・活動の画面に古い呼び方（気になる・興味なし・DBの英字の値）が無く、新しい呼び方（プレイ予定・ねらってる・様子見・パス）が出ている",
      expected: "古い呼び方 0件・新しい呼び方 4つとも出ている",
      actual: `古い呼び方 ${old.length}件・出ていない新しい呼び方 ${missing.join("、") || "なし"}`,
      ok: old.length === 0 && missing.length === 0,
      note: old.slice(0, 4).join(" | ").slice(0, 200),
    });
  } catch (e) {
    rows.push({ id: "B126", item: "言葉の整理", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    // 作った提案は同じ経路（API）で取り下げる。DB直で消すとキャッシュに残る
    if (proposalId) {
      await page
        .evaluate(([gid, pid]) => fetch(`/api/groups/${gid}/proposals/${pid}`, { method: "DELETE" }), [ids.groupId, proposalId])
        .catch(() => {});
    }
    await page.close();
  }
}

// ── ゲームカードの部品がカードからはみ出さない（デザイン刷新の段階3） ──
// 「ねらってる」のボタンに文字を足したら、スマホの2列のカードで右端が切れ、削除ボタンが見えなくなった。
// カードは overflow-hidden なのでページの横スクロール（B91）には出ない。カードの箱と中の部品の箱を比べる
if (block()) {
  const page = await context.newPage();
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=games`);
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const out = { cards: 0, parts: 0, over: [] };
      for (const card of document.querySelectorAll('[data-testid="game-card"]')) {
        out.cards++;
        const c = card.getBoundingClientRect();
        for (const el of card.querySelectorAll("button, select")) {
          out.parts++;
          const b = el.getBoundingClientRect();
          if (b.right > c.right + 0.5 || b.left < c.left - 0.5) {
            out.over.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 12)}（${Math.round(b.right - c.right)}px）`);
          }
        }
      }
      return out;
    });
    rows.push({
      id: "B127",
      item: "スマホ幅のグループ画面で、ゲームカードのボタンと選択欄がカードの外にはみ出していない",
      expected: "はみ出し 0件",
      actual: `はみ出し ${r.over.length}件 / カード ${r.cards}枚・部品 ${r.parts}個`,
      ok: r.cards > 0 && r.parts > r.cards && r.over.length === 0,
      note: r.over.slice(0, 4).join(" | ").slice(0, 200),
    });
  } catch (e) {
    rows.push({ id: "B127", item: "ゲームカードのはみ出し", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await page.close();
  }
}

// ── グループ画面の作り（デザイン刷新の段階5） ──
// スマホは「ようす・アルバム・ゲーム・ウィッシュ」のタブ（URL の ?tab= に持たせる）、PC（1280px以上）は2列。
// 見出しに「写真を投稿」「メンバー」「歯車（グループの設定）」。ボタンの高さはスマホ44px・PC36px。
// 提案のカードの部品も測るので、未採用の提案を1件作り、最後に同じ経路（API）で取り下げる
if (block()) {
  const EXPECTED = {
    B133: "スマホ幅でタブ4つ（ようす・アルバム・ゲーム・ウィッシュ）が出て、押すとその区画だけが見え、URLに ?tab= が付く",
    B134: "戻るボタンで前のタブに戻り、?tab= 付きのURLを直接開くとサーバーのHTMLの時点でそのタブになっている（画面の食い違いが出ない）",
    B135: "グループ画面のボタンと選択欄が、スマホ幅で44px以上・PC幅で36px以上ある（4つのタブすべて・提案のカードも含む）",
    B136: "PC幅（1440px）では2列（左にアルバムとゲーム、右にようす）でウィッシュリストはその下に幅いっぱい、1024pxでは1列で「ようす」が一番上",
    B137: "見出しの「写真を投稿」はこのグループを選んだ状態で投稿画面を開き、歯車はグループの設定（通知・最少人数・削除）を開く",
    B138: "メンバー（オーナーでも管理者でもない人）にはグループ画面に歯車が出ず、設定画面も開けない",
    B142: "PC幅（1440px）のウィッシュリストは提案者ごとの列が横に並び、2人×5件でも1人ぶんの長さで収まる（以前は右の細い列に縦に積まれて長くなった）",
  };
  const recorded = new Set();
  const localRows = [];
  const rec = (id, expected, actual, ok, note = "") => {
    recorded.add(id);
    localRows.push({ id, item: EXPECTED[id], expected, actual, ok, note });
  };
  const tokenFor = async (who) =>
    encode({ token: { name: who, email: `${who}@example.com`, sub: `${who}@example.com` }, secret: SECRET, maxAge: 3600 });
  const newCtx = async (width, height, who = "admin") => {
    const ctx = await browser.newContext({ viewport: { width, height } });
    await ctx.addCookies([{ name: "next-auth.session-token", value: await tokenFor(who), domain: "127.0.0.1", path: "/", httpOnly: true }]);
    return ctx;
  };
  const GROUP = `${BASE}/groups/${ids.groupId}`;
  // 見えている区画（display: none でないもの）
  const visibleTabs = (p) =>
    p.evaluate(() => [...document.querySelectorAll("section[data-tab]")].filter((s) => s.getBoundingClientRect().height > 0).map((s) => s.dataset.tab));
  // 高さの足りないボタン・選択欄
  const shortControls = (p, min) =>
    p.evaluate((m) =>
      [...document.querySelectorAll("main button, main select")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.height < m - 0.5;
        })
        .map((el) => `${(el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 14)}（${Math.round(el.getBoundingClientRect().height)}px）`),
    min);

  const phone = await newCtx(390, 844);
  const page = await phone.newPage();
  const hydration = [];
  page.on("console", (m) => {
    if (m.type() === "error" && /#418|#422|#423|#425|hydrat/i.test(m.text())) hydration.push(m.text().slice(0, 120));
  });
  let proposalId = null;
  try {
    await gotoSettled(page, GROUP);
    proposalId = await page.evaluate(async (gid) => {
      const res = await fetch(`/api/groups/${gid}/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steamAppId: 7700135, title: "高さ確認の提案" }),
      });
      return (await res.json().catch(() => null))?.proposal?.id ?? null;
    }, ids.groupId);
    await reloadSettled(page);

    // B133: タブ
    const tabLabels = (await page.getByRole("tab").allInnerTexts()).map((t) => t.trim());
    const initial = await visibleTabs(page);
    await page.getByRole("tab", { name: "ゲーム" }).click();
    await page.waitForTimeout(300);
    const afterGames = await visibleTabs(page);
    const urlGames = new URL(page.url()).search;
    rec(
      "B133",
      "ようす・アルバム・ゲーム・ウィッシュ / 最初は overview だけ / ゲームを押すと games だけ・?tab=games",
      `${tabLabels.join("・")} / 最初=${initial.join(",")} / 押した後=${afterGames.join(",")}・${urlGames}`,
      JSON.stringify(tabLabels) === JSON.stringify(["ようす", "アルバム", "ゲーム", "ウィッシュ"]) &&
        JSON.stringify(initial) === JSON.stringify(["overview"]) &&
        JSON.stringify(afterGames) === JSON.stringify(["games"]) &&
        urlGames === "?tab=games"
    );

    // B134: 戻る・直接開く
    await page.getByRole("tab", { name: "ウィッシュ" }).click();
    await page.waitForTimeout(300);
    await page.goBack();
    await page.waitForTimeout(500);
    const afterBack = await visibleTabs(page);
    const backUrl = new URL(page.url()).search;
    const html = await (await phone.request.get(`${GROUP}?tab=albums`)).text();
    // サーバーのHTMLで、アルバムの区画だけが隠されていない（クラスに "hidden" が無い）こと
    const ssr = [...html.matchAll(/<section[^>]*data-tab="(\w+)"[^>]*class="([^"]*)"/g)].map(([, tab, cls]) => [tab, !/(^|\s)hidden(\s|$)/.test(cls)]);
    const ssrShown = ssr.filter(([, shown]) => shown).map(([tab]) => tab);
    hydration.length = 0;
    await gotoSettled(page, `${GROUP}?tab=albums`);
    const direct = await visibleTabs(page);
    rec(
      "B134",
      "戻ると games・?tab=games / HTMLで albums だけ見える / 開いても albums だけ / 食い違い0件",
      `戻った後=${afterBack.join(",")}・${backUrl} / HTML=${ssrShown.join(",") || "なし"} / 開いた後=${direct.join(",")} / 食い違い${hydration.length}件`,
      JSON.stringify(afterBack) === JSON.stringify(["games"]) && backUrl === "?tab=games" &&
        JSON.stringify(ssrShown) === JSON.stringify(["albums"]) && JSON.stringify(direct) === JSON.stringify(["albums"]) &&
        hydration.length === 0,
      hydration.slice(0, 2).join(" | ")
    );

    // B135: 高さ（スマホは4つのタブ、PCは全体）
    const shortPhone = [];
    for (const t of ["", "albums", "games", "wishlist"]) {
      await gotoSettled(page, `${GROUP}${t ? `?tab=${t}` : ""}`);
      shortPhone.push(...(await shortControls(page, 44)).map((x) => `${t || "overview"}:${x}`));
    }
    const pc = await newCtx(1440, 900);
    const pcPage = await pc.newPage();
    let shortPc = [];
    let layout = { wide: null, narrow: null };
    try {
      await gotoSettled(pcPage, GROUP);
      shortPc = await shortControls(pcPage, 36);
      const cardControls = await pcPage.locator('section[data-tab="wishlist"] button, section[data-tab="wishlist"] select').count();
      rec(
        "B135",
        "足りない部品 0件（提案のカードの部品も測っている）",
        `スマホ ${shortPhone.length}件 / PC ${shortPc.length}件 / ウィッシュリストの部品 ${cardControls}個`,
        shortPhone.length === 0 && shortPc.length === 0 && cardControls >= 5,
        [...shortPhone, ...shortPc].slice(0, 5).join(" | ").slice(0, 200)
      );

      // B136: 2列と1列。区画の箱の位置で見る
      const boxes = () =>
        pcPage.evaluate(() =>
          Object.fromEntries(
            [...document.querySelectorAll("section[data-tab]")].map((s) => {
              const r = s.getBoundingClientRect();
              return [s.dataset.tab, { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), bottom: Math.round(r.bottom + window.scrollY) }];
            })
          )
        );
      const w = await boxes();
      // ウィッシュリストは2列の下：左端がアルバムと同じで、幅は左の列より広く、上端はゲームと「ようす」の下端より下
      const wideOk =
        w.albums.x === w.games.x && w.overview.x > w.albums.x + 300 && w.albums.y < w.games.y &&
        w.wishlist.x === w.albums.x && w.wishlist.w > w.albums.w + 300 &&
        w.wishlist.y >= w.games.bottom && w.wishlist.y >= w.overview.bottom;
      await pcPage.setViewportSize({ width: 1024, height: 900 });
      await pcPage.waitForTimeout(400);
      const n = await boxes();
      const order = Object.entries(n).sort((a, b) => a[1].y - b[1].y).map(([k]) => k);
      const narrowOk = new Set(Object.values(n).map((b) => b.x)).size === 1 && JSON.stringify(order) === JSON.stringify(["overview", "albums", "games", "wishlist"]);
      layout = { wideOk, narrowOk, order };
      rec(
        "B136",
        "1440px: 左に albums→games、右に overview、その下に wishlist が幅いっぱい / 1024px: 1列で overview→albums→games→wishlist",
        `1440px=${wideOk ? "2列＋下に幅いっぱい" : JSON.stringify(w)} / 1024px=${order.join("→")}（${narrowOk ? "1列" : "崩れている"}）`,
        wideOk && narrowOk
      );

      // B142: ウィッシュリストの提案者が横に並ぶ。admin と member に5件ずつ提案させ、同じ経路（API）で取り下げる
      await pcPage.setViewportSize({ width: 1440, height: 900 });
      const memberPc = await newCtx(1440, 900, "member");
      const made = [];
      try {
        const memberPcPage = await memberPc.newPage();
        await memberPcPage.goto(GROUP, { waitUntil: "domcontentloaded" });
        const propose = (p, base) =>
          p.evaluate(
            async ([gid, b]) => {
              const ids = [];
              for (let i = 0; i < 5; i++) {
                const res = await fetch(`/api/groups/${gid}/proposals`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ steamAppId: b + i, title: `横並びの確認${b + i}` }),
                });
                const id = (await res.json().catch(() => null))?.proposal?.id;
                if (id) ids.push(id);
              }
              return ids;
            },
            [ids.groupId, base]
          );
        made.push(...(await propose(pcPage, 7700140)).map((id) => ({ id, page: pcPage })));
        made.push(...(await propose(memberPcPage, 7700150)).map((id) => ({ id, page: memberPcPage })));
        await gotoSettled(pcPage, GROUP);
        const cols = await pcPage.evaluate(() =>
          [...document.querySelectorAll('section[data-tab="wishlist"] [data-testid="proposer-section"]')].map((el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
          })
        );
        const tops = new Set(cols.map((c) => c.y));
        const xs = new Set(cols.map((c) => c.x));
        const minW = cols.length ? Math.min(...cols.map((c) => c.w)) : 0;
        rec(
          "B142",
          "作った10件が入っている / 提案者の列が2つ以上・全部同じ高さの段（上端が1つ）・左端がばらばら・列の幅300px以上",
          `作った提案 ${made.length}件 / 列 ${cols.length}個・上端 ${tops.size}種類・左端 ${xs.size}種類・最小の幅 ${minW}px / 高さ ${cols.map((c) => c.h).join(",")}px`,
          made.length === 10 && cols.length >= 2 && tops.size === 1 && xs.size === cols.length && minW >= 300
        );
      } finally {
        for (const m of made) {
          await m.page.evaluate(([gid, pid]) => fetch(`/api/groups/${gid}/proposals/${pid}`, { method: "DELETE" }), [ids.groupId, m.id]).catch(() => {});
        }
        await memberPc.close();
      }

      // B137: 写真を投稿と歯車
      await pcPage.setViewportSize({ width: 1440, height: 900 });
      await gotoSettled(pcPage, GROUP);
      await pcPage.locator("main").getByRole("link", { name: "写真を投稿" }).click();
      await pcPage.waitForURL("**/upload?group=**", { timeout: 15000 });
      await pcPage.waitForTimeout(1200);
      const selectedGroup = await pcPage.locator(`select:has(option[value="${ids.groupId}"])`).inputValue().catch(() => "");
      await gotoSettled(pcPage, GROUP);
      await pcPage.getByRole("link", { name: "グループの設定" }).click();
      await pcPage.waitForURL("**/settings", { timeout: 15000 });
      // 遷移の直後は読み込み中の骨格が出ている。設定画面の見出しが出るまで待ってから読む（待たずに読んで空だった）
      await pcPage.getByRole("heading", { name: "グループの設定" }).waitFor({ timeout: 15000 });
      const settingsText = await pcPage.locator("main").innerText();
      const hasAll = ["Discordへの通知", "プレイ記録", "グループの削除"].every((t) => settingsText.includes(t));
      rec(
        "B137",
        "投稿画面でこのグループが選ばれている / 設定画面に通知・プレイ記録・削除",
        `選ばれているグループ=${selectedGroup === ids.groupId ? "このグループ" : selectedGroup || "なし"} / 設定画面=${hasAll ? "3つともある" : settingsText.slice(0, 60)}`,
        selectedGroup === ids.groupId && hasAll
      );
    } finally {
      await pc.close();
    }

    // B138: メンバーには歯車も設定画面も無い
    const member = await newCtx(390, 844, "member");
    try {
      const mp = await member.newPage();
      await gotoSettled(mp, GROUP);
      const gear = await mp.getByRole("link", { name: "グループの設定" }).count();
      await gotoSettled(mp, `${GROUP}/settings`);
      const body = await mp.locator("body").innerText();
      const blocked = !body.includes("Discordへの通知") && !body.includes("グループの削除");
      rec("B138", "歯車0個 / 設定画面の中身が出ない", `歯車${gear}個 / 設定画面=${blocked ? "出ない" : "出ている"}`, gear === 0 && blocked);
    } finally {
      await member.close();
    }
  } catch (e) {
    for (const [id, item] of Object.entries(EXPECTED)) {
      if (recorded.has(id)) continue;
      localRows.push({ id, item, expected: "—", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    if (proposalId) {
      await page.evaluate(([gid, pid]) => fetch(`/api/groups/${gid}/proposals/${pid}`, { method: "DELETE" }), [ids.groupId, proposalId]).catch(() => {});
    }
    localRows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    rows.push(...localRows);
    await phone.close();
  }
}

// ── グループ画面以外のボタンの高さ（デザイン刷新の段階6） ──
// 段階5でグループ画面に入れた決まり（スマホ44px・PC36px）を他の画面にも広げた。画面を足したらここの一覧にも足す。
// 提案の詳細はリアクションの欄が出るよう提案を自分で作り、写真を開いた表示（ライトボックス）は main の外なので別に開いて測る
if (block()) {
  const PAGES = [
    "/",
    "/albums",
    `/albums/${ids.albumId}`,
    `/groups/${ids.groupId}/games/${ids.gameId}`,
    "{proposal}",
    "/groups",
    // 段階6b
    `/groups/${ids.groupId}/activity`,
    "/upload",
    "/settings/profile",
    "/settings/discord",
    "/settings/channel-mapping",
    "/settings/allowlist",
    "/groups/new",
    "/albums/new",
    `/groups/${ids.groupId}/albums/new`,
    "/albums/unclassified",
    "/search",
    "/updates",
    "/admin/release-notes",
  ];
  // 重ねて出す箱。開くボタンを押してから、箱（div.fixed.inset-0.z-50）の中を測る
  const MODALS = [
    [`/groups/${ids.groupId}`, "メンバー"],
    [`/albums/${ids.albumId}`, "メンバー"],
    [`/albums/${ids.albumId}`, "Steam連携"],
    [`/albums/${ids.albumId}`, "写真・動画を追加"],
    [`/groups/${ids.groupId}?tab=games`, "ゲームを追加"],
    [`/groups/${ids.groupId}?tab=wishlist`, "追加する"],
  ];
  const short = [];
  let proposalId = null;
  let measured = 0;
  const tokenValue = await encode({ token: { name: "admin", email: "admin@example.com", sub: "admin@example.com" }, secret: SECRET, maxAge: 3600 });
  const measure = (p, min, scope) =>
    p.evaluate(([m, sel]) => {
      // 当てはまる最後の要素（重ねて出す箱は後から開いたものが最後に来る）
      const root = [...document.querySelectorAll(sel)].pop() ?? document.body;
      const els = [...root.querySelectorAll("button, select, input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio]), textarea")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      return {
        count: els.length,
        bad: els
          .filter((el) => el.getBoundingClientRect().height < m - 0.5)
          .map((el) => `${(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || el.tagName).trim().slice(0, 14)}（${Math.round(el.getBoundingClientRect().height)}px）`),
      };
    }, [min, scope]);
  try {
    for (const [w, h, min] of [[390, 844, 44], [1280, 800, 36]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addCookies([{ name: "next-auth.session-token", value: tokenValue, domain: "127.0.0.1", path: "/", httpOnly: true }]);
      const p = await ctx.newPage();
      try {
        if (!proposalId) {
          await p.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
          proposalId = await p.evaluate(async (gid) => {
            const res = await fetch(`/api/groups/${gid}/proposals`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ steamAppId: 7700139, title: "高さ確認（段階6）" }),
            });
            return (await res.json().catch(() => null))?.proposal?.id ?? null;
          }, ids.groupId);
        }
        await forEachPage(ctx, PAGES, async (pp, raw) => {
          const path = raw === "{proposal}" ? `/groups/${ids.groupId}/proposals/${proposalId}` : raw;
          await gotoSettled(pp, BASE + path);
          const r = await measure(pp, min, "main");
          measured += r.count;
          short.push(...r.bad.map((x) => `${w}px ${path.replace(/[a-z0-9]{20,}/g, "…")} ${x}`));
        });
        for (const [path, opener] of MODALS) {
          await gotoSettled(p, BASE + path);
          await p.locator("main").getByRole("button", { name: opener }).first().click();
          await p.locator("div.fixed.inset-0.z-50").last().waitFor({ timeout: 10000 });
          await p.waitForTimeout(300);
          const r = await measure(p, min, "div.fixed.inset-0.z-50");
          measured += r.count;
          short.push(...r.bad.map((x) => `${w}px 「${opener}」の箱 ${x}`));
        }
        // 写真を開いた表示（ライトボックス）
        await gotoSettled(p, `${BASE}/albums/${ids.albumId}`);
        // ライトボックスは role を持たないので、ほかのテスト（B36 など）と同じく写真の枠を押して開き、重ねた箱の中を測る
        await p.locator("main div.aspect-square").first().click();
        await p.locator("div.fixed.inset-0.z-50").first().waitFor({ timeout: 10000 });
        await p.waitForTimeout(400);
        const lb = await measure(p, min, "div.fixed.inset-0.z-50");
        measured += lb.count;
        short.push(...lb.bad.map((x) => `${w}px 写真を開いたところ ${x}`));
      } finally {
        await ctx.close();
      }
    }
    rows.push({
      id: "B139",
      item: `グループ画面以外の主な画面（${PAGES.length}画面）と重ねて出す箱（6種類・写真を開いたところ）のボタンと入力欄が、スマホ幅で44px以上・PC幅で36px以上ある`,
      expected: "足りない部品 0件",
      actual: `${short.length}件 / 測った部品 ${measured}個`,
      ok: short.length === 0 && measured > 40,
      note: short.slice(0, 5).join(" | ").slice(0, 200),
    });
  } catch (e) {
    rows.push({ id: "B139", item: "グループ画面以外のボタンの高さ", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    if (proposalId) {
      const ctx = await browser.newContext();
      await ctx.addCookies([{ name: "next-auth.session-token", value: tokenValue, domain: "127.0.0.1", path: "/", httpOnly: true }]);
      await ctx.request.delete(`${BASE}/api/groups/${ids.groupId}/proposals/${proposalId}`).catch(() => {});
      await ctx.close();
    }
  }
}

// ── スマホ幅で、部品が画面の右へはみ出していない（デザイン刷新の段階6） ──
// ボタンを44pxの丸にしたら、アルバム詳細の見出しのボタン4つが1行に収まらず「削除」が画面の外に切れた。
// ページ全体の横スクロール（B91）には出ない——レイアウトの内側の箱が横のはみ出しを抑えているため。
// main の中の要素の右端が画面の幅を超えていないかを見る。横に送る作りの箱（overflow-x が auto など）の中は、意図したものなので除く
if (block()) {
  const PAGES = ["/", "/albums", `/albums/${ids.albumId}`, `/groups/${ids.groupId}`, `/groups/${ids.groupId}?tab=albums`, `/groups/${ids.groupId}?tab=games`, `/groups/${ids.groupId}?tab=wishlist`, `/groups/${ids.groupId}/settings`, `/groups/${ids.groupId}/games/${ids.gameId}`, "/groups", "/me",
    // 段階6b
    `/groups/${ids.groupId}/activity`, "/upload", "/settings/profile", "/settings/allowlist", "/settings/channel-mapping", "/groups/new", "/albums/new", "/albums/unclassified", "/search", "/updates"];
  const over = [];
  try {
    await forEachPage(context, PAGES, async (page, path) => {
      await gotoSettled(page, BASE + path);
      const r = await page.evaluate(() => {
        const main = document.querySelector("main");
        if (!main) return [];
        const vw = document.documentElement.clientWidth;
        const out = [];
        for (const el of main.querySelectorAll("*")) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.right <= vw + 1) continue;
          let scrolled = false;
          for (let n = el.parentElement; n && n !== main.parentElement; n = n.parentElement) {
            if (["auto", "scroll", "hidden"].includes(getComputedStyle(n).overflowX)) {
              scrolled = true;
              break;
            }
          }
          if (!scrolled) out.push(`${(el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 12)}（+${Math.round(rect.right - vw)}px）`);
        }
        return out;
      });
      over.push(...r.slice(0, 3).map((x) => `${path.replace(/[a-z0-9]{20,}/g, "…")} ${x}`));
    });
    rows.push({
      id: "B140",
      item: "スマホ幅の主な画面で、部品が画面の右へはみ出していない（横に送る作りの箱の中は除く）",
      expected: "0件",
      actual: `${over.length}件 / 見た画面 ${PAGES.length}`,
      ok: over.length === 0,
      note: over.slice(0, 4).join(" | ").slice(0, 200),
    });
  } catch (e) {
    rows.push({ id: "B140", item: "スマホ幅のはみ出し", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  }
}

// ── 「まだ何も無い」ときの見せ方（デザイン刷新の段階6） ──
// 以前は画面ごとに1行の灰色の文だけだった。共通の部品（components/ui/EmptyState.tsx）に揃えたので、
// 作ったばかりのグループで、アルバムとウィッシュリストのタブにその部品（見出し付き）が出ることを見る。
// 前のスイートのデータに頼らないよう、グループは自分で作り、最後に同じ経路（API）で消す
if (block()) {
  const page = await context.newPage();
  let groupId = null;
  try {
    await page.goto(`${BASE}/groups`, { waitUntil: "domcontentloaded" });
    groupId = await page.evaluate(async () => {
      const res = await fetch("/api/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "空の状態の確認" }) });
      return (await res.json().catch(() => null))?.group?.id ?? null;
    });
    if (!groupId) throw new Error("グループを作れなかった");
    const seen = [];
    for (const tab of ["albums", "wishlist"]) {
      await gotoSettled(page, `${BASE}/groups/${groupId}?tab=${tab}`);
      const box = page.locator(`section[data-tab="${tab}"] [data-testid="empty-state"]`);
      const visible = (await box.count()) > 0 && (await box.first().isVisible());
      const title = visible ? ((await box.first().locator("p").first().textContent()) ?? "").trim() : "";
      seen.push({ tab, visible, title });
    }
    rows.push({
      id: "B141",
      item: "作ったばかりのグループで、アルバムとウィッシュリストのタブに「まだ何も無い」ときの共通の見せ方（見出し付き）が出る",
      expected: "2つのタブとも見出し付きで出る",
      actual: seen.map((s) => `${s.tab}=${s.visible ? s.title : "出ない"}`).join(" / "),
      ok: seen.every((s) => s.visible && s.title.length > 0),
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B141", item: "空のときの見せ方", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    if (groupId) await page.evaluate((id) => fetch(`/api/groups/${id}`, { method: "DELETE" }), groupId).catch(() => {});
    await page.close();
  }
}

// ── グループ画面の細かな直し（2026-10-21 ユーザーの「気になるポイント」） ──
// B143: 帯の見出しは「グループで遊んだ時間」だけ。合計が3桁時間（100時間以上）でも、スマホ幅とPC幅の右の列（340px）で
//       数字が折り返さず枠からはみ出さない。記録は管理者のAPIで足し、同じ経路で消す（1回は24時間まで → 5回で約120時間）
// B144: 「新規アルバム」「ゲームを追加」「追加する」が同じ見た目（薄い青）で、「写真を投稿」（青の塗り）とも「メンバー」（灰）とも違う
// B145: 「クリア済み」の絞り込みの札が、押す前と押した後で面の色も文字の色も変わる（以前は灰色のまま枠線が少し濃くなるだけだった）
if (block()) {
  const EXPECTED = {
    B143: "グループで遊んだ時間の帯の見出しが「グループで遊んだ時間」だけで、3桁時間でもスマホ幅・PC幅とも数字が1行に収まり枠からはみ出さない",
    B144: "グループ画面の「新規アルバム」「ゲームを追加」「追加する」が同じ薄い青の見た目で、「写真を投稿」とも「メンバー」とも違う",
    B145: "みんなのゲームの「クリア済み」の札を押すと、面の色も文字の色も押す前から変わる",
  };
  const recorded = new Set();
  const localRows = [];
  const rec = (id, expected, actual, ok, note = "") => {
    recorded.add(id);
    localRows.push({ id, item: EXPECTED[id], expected, actual, ok, note });
  };
  const GROUP = `${BASE}/groups/${ids.groupId}`;
  const page = await context.newPage();
  const sessionIds = [];
  try {
    // B143
    await gotoSettled(page, GROUP + "?tab=games");
    const gameId = await page.evaluate((gid) =>
      [...document.querySelectorAll(`a[href^="/groups/${gid}/games/"]`)].find((a) => (a.textContent ?? "").includes("が追加"))?.getAttribute("href")?.split("/").pop() ?? null,
    ids.groupId);
    for (let i = 0; i < 5; i++) {
      const start = new Date(Date.now() - (30 - i * 2) * 86400000);
      const end = new Date(start.getTime() + 24 * 3600000 - 60000);
      const id = await page.evaluate(async ([groupId, groupGameId, adminId, s, e]) => {
        const res = await fetch("/api/admin/play-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ groupId, groupGameId, startedAt: s, endedAt: e, participantIds: [adminId] }),
        });
        return res.ok ? (await res.json()).id : null;
      }, [ids.groupId, gameId, ids.adminId, start.toISOString(), end.toISOString()]);
      if (id) sessionIds.push(id);
    }
    const measureBanner = () =>
      page.evaluate(() => {
        const banner = document.querySelector('[data-testid="play-total-banner"]');
        if (!banner) return null;
        const num = banner.querySelector("p[aria-label]");
        const b = banner.getBoundingClientRect();
        const n = num.getBoundingClientRect();
        // 1行かどうかは段落の高さで見る（line-height は1行の高さ。単位の小さな字は下端の位置が数字と違うので、下端では比べられない）
        const lineHeight = parseFloat(getComputedStyle(num).lineHeight);
        const spans = [...num.querySelectorAll("span")].map((x) => x.getBoundingClientRect());
        return {
          heading: banner.querySelector("p")?.textContent ?? "",
          hours: num.querySelector("span")?.textContent ?? "",
          label: num.getAttribute("aria-label"),
          oneLine: n.height < lineHeight * 1.5,
          inside: Math.max(...spans.map((r) => r.right)) <= b.right - 8 && num.scrollWidth <= num.clientWidth,
          width: Math.round(b.width),
        };
      });
    await gotoSettled(page, GROUP);
    const phone = await measureBanner();
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoSettled(page, GROUP);
    const pc = await measureBanner();
    const bannerOk = (m) => !!m && m.heading === "グループで遊んだ時間" && m.hours.length >= 3 && m.oneLine && m.inside;
    const showBanner = (m) => (m ? `見出し「${m.heading}」・${m.label}・1行=${m.oneLine}・枠内=${m.inside}・帯の幅${m.width}px` : "帯が出ない");
    rec(
      "B143",
      "見出し「グループで遊んだ時間」・時間が3桁・390pxと1440pxで1行・枠内",
      `記録${sessionIds.length}件 / 390px: ${showBanner(phone)} / 1440px: ${showBanner(pc)}`,
      sessionIds.length === 5 && bannerOk(phone) && bannerOk(pc)
    );

    // B144（1440px のまま。4つの区画が全部見えている）
    const styles = await page.evaluate(() => {
      const main = document.querySelector("main");
      const pick = (name) => [...main.querySelectorAll("a, button")].find((el) => (el.textContent ?? "").trim() === name);
      const st = (el) => (el ? { bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color } : null);
      return {
        album: st(pick("新規アルバム")),
        game: st(pick("ゲームを追加")),
        wish: st(pick("追加する")),
        upload: st(pick("写真を投稿")),
        member: st(pick("メンバー")),
      };
    });
    const same = (a, b) => !!a && !!b && a.bg === b.bg && a.color === b.color;
    rec(
      "B144",
      "3つが同じ面の色・文字の色で、写真を投稿・メンバーとは面の色が違う",
      `新規アルバム=${styles.album?.bg}/${styles.album?.color} / ゲームを追加=${styles.game?.bg} / 追加する=${styles.wish?.bg} / 写真を投稿=${styles.upload?.bg} / メンバー=${styles.member?.bg}`,
      same(styles.album, styles.game) && same(styles.album, styles.wish) &&
        styles.album.bg !== styles.upload?.bg && styles.album.bg !== styles.member?.bg && styles.album.color !== styles.member?.color
    );

    // B145（スマホ幅のゲームのタブ）
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoSettled(page, GROUP + "?tab=games");
    const chip = page.locator('section[data-tab="games"] button', { hasText: /^クリア済み$/ }).first();
    const chipStyle = () => chip.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color, pressed: el.getAttribute("aria-pressed") }));
    const before = await chipStyle();
    await chip.click();
    await page.waitForTimeout(300);
    const after = await chipStyle();
    // 絞り込みは覚えられるので、押す前の状態に戻しておく
    await chip.click();
    await page.waitForTimeout(300);
    rec(
      "B145",
      "押した後は aria-pressed=true で、面の色と文字の色の両方が押す前と違う",
      `押す前=${before.bg}/${before.color}(${before.pressed}) / 押した後=${after.bg}/${after.color}(${after.pressed})`,
      before.pressed === "false" && after.pressed === "true" && before.bg !== after.bg && before.color !== after.color
    );
  } catch (e) {
    for (const [id, item] of Object.entries(EXPECTED)) {
      if (recorded.has(id)) continue;
      localRows.push({ id, item, expected: "—", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    for (const id of sessionIds) {
      await page.evaluate((sid) => fetch(`/api/admin/play-sessions/${sid}`, { method: "DELETE" }), id).catch(() => {});
    }
    localRows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    rows.push(...localRows);
    await page.close();
  }
}

// ── ホームの「みんなの動き」の置き場所（2026-10-21 ユーザー判断: 最近の投稿の上、PCは左右に並べる） ──
// 中身（自分のグループだけ・グループ名つき）は flows の F311。ここは並び：1440px で左が「みんなの動き」・右が「最近の投稿」で
// 上端が揃い、390px では「みんなの動き」が上。どちらの幅でも横にはみ出さない
if (block()) {
  const page = await context.newPage();
  try {
    const boxes = () =>
      page.evaluate(() => {
        const act = document.querySelector('[data-testid="home-activity"]');
        const photos = [...document.querySelectorAll("main h2")].find((h) => h.textContent?.trim() === "最近の投稿")?.closest("section");
        const box = (el) => (el ? (({ x, y, width }) => ({ x: Math.round(x), y: Math.round(y + window.scrollY), w: Math.round(width) }))(el.getBoundingClientRect()) : null);
        return { act: box(act), photos: box(photos), wide: document.documentElement.scrollWidth > window.innerWidth };
      });
    await gotoSettled(page, `${BASE}/`);
    const phone = await boxes();
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoSettled(page, `${BASE}/`);
    const pc = await boxes();
    const phoneOk = !!phone.act && !!phone.photos && phone.act.y < phone.photos.y && phone.act.x === phone.photos.x && !phone.wide;
    const pcOk = !!pc.act && !!pc.photos && pc.act.x < pc.photos.x && Math.abs(pc.act.y - pc.photos.y) <= 2 && pc.act.w <= 360 && !pc.wide;
    rows.push({
      id: "B146",
      item: "ホームの「みんなの動き」が、スマホ幅では「最近の投稿」の上に、PC幅では左に並び（上端が揃う）、横にはみ出さない",
      expected: "390px: 上が「みんなの動き」・左端が同じ / 1440px: 左が「みんなの動き」（幅360px以下）・上端が揃う",
      actual: `390px: ${JSON.stringify(phone)} / 1440px: ${JSON.stringify(pc)}`,
      ok: phoneOk && pcOk,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B146", item: "ホームの「みんなの動き」の置き場所", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await page.close();
  }
}

// ── グループの見出しの顔：Discord のアイコンを出し、読めないときは頭文字に戻す（2026-10-21 ユーザー判断） ──
// アイコンのURLはDBにしか入れる口が無い（ログインの時に保存する）ので、ここだけ Prisma で用意して同じ経路で消す。
// 画像は next/image の最適化（/_next/image）を通るので、そこを横取りして「読める」「404」を決め打ちにする
// （手元は外へ出られず、CIは出られる。どちらでも同じ結果になるように）
if (block()) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  const page = await context.newPage();
  const tag = randomUUID().slice(0, 6);
  const okMail = `face-ok-${tag}@example.com`;
  const brokenMail = `face-broken-${tag}@example.com`;
  let groupId = null;
  try {
    await prisma.user.createMany({
      data: [
        { email: okMail, name: "アイコンあり", avatarUrl: `https://cdn.discordapp.com/avatars/9/${tag}-ok.png` },
        { email: brokenMail, name: "アイコン切れ", avatarUrl: `https://cdn.discordapp.com/avatars/9/${tag}-broken.png` },
      ],
    });
    // 1x1 の PNG
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/_next/image?**", (route) => {
      const url = decodeURIComponent(route.request().url());
      if (url.includes(`${tag}-ok.png`)) return route.fulfill({ status: 200, contentType: "image/png", body: png });
      if (url.includes(`${tag}-broken.png`)) return route.fulfill({ status: 404, body: "" });
      return route.continue();
    });
    await page.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
    groupId = await page.evaluate(async ([name, emails]) => {
      const res = await fetch("/api/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      const group = res.ok ? (await res.json()).group : null;
      if (!group) return null;
      for (const email of emails) {
        await fetch(`/api/groups/${group.id}/members`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, role: "VIEWER" }) });
      }
      return group.id;
    }, [`顔の表示-${tag}`, [okMail, brokenMail]]);
    await gotoSettled(page, `${BASE}/groups/${groupId}`);
    await page.waitForTimeout(800);
    const faces = await page.evaluate(() =>
      [...document.querySelectorAll("[data-face]")].map((el) => {
        const img = el.querySelector("img");
        return { who: el.getAttribute("title"), face: el.getAttribute("data-face"), loaded: !!img && img.complete && img.naturalWidth > 0, text: el.textContent?.trim() ?? "" };
      })
    );
    const ok = faces.find((f) => f.who === "アイコンあり");
    const broken = faces.find((f) => f.who === "アイコン切れ");
    rows.push({
      id: "B147",
      item: "グループの見出しで、Discord のアイコンが読める人は画像、読めない人は壊れた画像ではなく頭文字の丸で出る",
      expected: "アイコンあり=画像が読み込まれている / アイコン切れ=頭文字（ア）に戻る",
      actual: faces.map((f) => `${f.who}=${f.face}${f.face === "avatar" ? (f.loaded ? "(読めた)" : "(読めていない)") : `(${f.text})`}`).join(" / "),
      ok: !!ok && ok.face === "avatar" && ok.loaded && !!broken && broken.face === "initial" && broken.text === "ア",
      note: groupId ? "" : "グループを作れなかった",
    });
  } catch (e) {
    rows.push({ id: "B147", item: "グループの見出しの顔", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    if (groupId) await page.evaluate((id) => fetch(`/api/groups/${id}`, { method: "DELETE" }), groupId).catch(() => {});
    await prisma.user.deleteMany({ where: { email: { in: [okMail, brokenMail] } } }).catch(() => {});
    await prisma.$disconnect();
    await page.close();
  }
}

// ── 読み込み中の表示（2026-10-22 ユーザー判断: ロゴのマークを動かす候補 A。docs/design/loading.md） ──
// Next.js 15 に上げたとき、loading.tsx のある画面で router.refresh() が数回に1回反映されなくなった（CLAUDE.md
// 「loading.tsx を置かない」）。loading.tsx を外し、読み込み中の表示はブラウザ側だけで出す形（RouteLoading）にした。
//
// **出入りの時刻はページの中で測る。** 決まった時間だけ待ってから覗くと、CI の遅い Chrome でずれて落ちる
// （lessons.md の B108）。クリックの瞬間を起点に、進行バー・中央の表示・マークの動きが出た／消えた時刻を記録する
const NAV_RECORDER = () => {
  window.__nav = { clickAt: null, events: [] };
  document.addEventListener("click", () => {
    window.__nav.clickAt = performance.now();
    window.__nav.events = [];
  }, true);
  const seen = {};
  const watch = [
    ["progress", '[data-testid="route-progress"]'],
    ["overlay", '[data-testid="route-loading"]'],
    ["mark", 'svg.brand-mark[data-animate="true"]'],
  ];
  new MutationObserver(() => {
    const now = performance.now();
    for (const [key, sel] of watch) {
      const on = !!document.querySelector(sel);
      if (on === !!seen[key]) continue;
      seen[key] = on;
      window.__nav.events.push({ key, on, t: window.__nav.clickAt == null ? null : Math.round(now - window.__nav.clickAt) });
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-animate"] });
};
/** 移り先の RSC（先読みは除く）だけを遅らせる。手元の移動は速すぎて読み込み表示が出ないため */
async function delayNavigations(ctx, ms) {
  await ctx.route("**/*", async (route) => {
    const h = route.request().headers();
    if (h["rsc"] === "1" && !h["next-router-prefetch"]) await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  });
}
const firstOn = (events, key) => events.find((e) => e.key === key && e.on)?.t ?? null;
const navLog = (events) => events.map((e) => `${e.key}${e.on ? "↑" : "↓"}${e.t}`).join(" ");

// B148: refresh が毎回反映される。React の devtools の差し込み口で commit を数え、refresh のあと増えない回を数える。
// 不具合は「数回に1回」なので12回流す（loading.tsx を戻したビルドでは 12回中2〜8回止まった）
if (block()) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addCookies(await context.cookies());
  await ctx.addInitScript(() => {
    window.__commits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      renderers: new Map(),
      inject() { return 1; },
      checkDCE() {},
      onScheduleFiberRoot() {},
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      onCommitFiberRoot() { window.__commits++; },
    };
  });
  const stuck = [];
  let tried = 0;
  try {
    const paths = ["/me", `/groups/${ids.groupId}`, "/albums"];
    for (let i = 0; i < 12; i++) {
      const page = await ctx.newPage();
      try {
        await gotoSettled(page, BASE + paths[i % paths.length]);
        const before = await page.evaluate(() => window.__commits);
        await page.evaluate(() => window.next.router.refresh());
        const moved = await page
          .waitForFunction((b) => window.__commits > b, before, { timeout: 5000 })
          .then(() => true)
          .catch(() => false);
        tried++;
        if (!moved) stuck.push(paths[i % paths.length]);
      } finally {
        await page.close();
      }
    }
    rows.push({
      id: "B148",
      item: "router.refresh() が毎回画面に反映される（Next.js 15 の loading.tsx の不具合で止まらない）",
      expected: "12回とも commit が起きる",
      actual: `${tried - stuck.length}/${tried} 回反映${stuck.length ? `（止まった: ${stuck.join("・")}）` : ""}`,
      ok: tried === 12 && stuck.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B148", item: "router.refresh() の反映", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await ctx.close();
  }
}

// B149・B150: スマホで、待ち時間ごとに出し分ける。0.3秒までは何も出さず、0.3秒を超えたら進行バーとマーク、
// 1秒を超えたら本文の場所に重ねて中央にマーク＋ロゴ。下のタブには重ねない。移り終えたら全部消える
if (block()) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addCookies(await context.cookies());
  await ctx.addInitScript(NAV_RECORDER);
  await delayNavigations(ctx, 2500);
  const page = await ctx.newPage();
  try {
    await gotoSettled(page, `${BASE}/me`);
    await page.locator('[data-testid="bottom-tabs"] a[href="/groups"]').click();
    const overlay = page.locator('[data-testid="route-loading"]');
    await overlay.waitFor({ state: "visible", timeout: 5000 });
    const geo = await page.evaluate(() => {
      const ov = document.querySelector('[data-testid="route-loading"]').getBoundingClientRect();
      const tabs = document.querySelector('[data-testid="bottom-tabs"]').getBoundingClientRect();
      return { ovBottom: Math.round(ov.bottom), tabsTop: Math.round(tabs.top), role: document.querySelector('[data-testid="route-loading"]').getAttribute("role") };
    });
    await page.waitForURL("**/groups", { timeout: 10000 });
    await page.waitForTimeout(1000);
    const events = await page.evaluate(() => window.__nav.events);
    const after = await page.evaluate(() => ({
      progress: document.querySelectorAll('[data-testid="route-progress"]').length,
      overlay: document.querySelectorAll('[data-testid="route-loading"]').length,
      animating: document.querySelectorAll('svg.brand-mark[data-animate="true"]').length,
    }));
    const p = firstOn(events, "progress");
    const m = firstOn(events, "mark");
    const o = firstOn(events, "overlay");
    rows.push({
      id: "B149",
      item: "スマホで待ちが長いとき、0.3秒を超えたら進行バーとロゴのマークが動き、1秒を超えたら本文の場所だけに中央の表示が出る（下のタブには重ならない）。移り終えたら消える",
      expected: "バーとマーク=0.3〜0.9秒 / 中央=0.9〜1.8秒・role=status・下端がタブの上端以下 / 移った後は全部0",
      actual: `${navLog(events)} / 中央の下端=${geo.ovBottom} タブの上端=${geo.tabsTop} role=${geo.role} / 後: バー${after.progress} 中央${after.overlay} 動き${after.animating}`,
      ok:
        p !== null && p >= 250 && p <= 900 &&
        m !== null && m >= 250 && m <= 900 &&
        o !== null && o >= 900 && o <= 1800 &&
        geo.role === "status" && geo.ovBottom <= geo.tabsTop + 1 &&
        after.progress === 0 && after.overlay === 0 && after.animating === 0,
      note: "",
    });
    // B150: 0.3秒より前には何も出さない（ほとんどの移動はここで終わるので、毎回チカチカしないように）。
    // 移動の速さに左右されないよう「出た時刻が0.3秒より後か」で見る
    const early = events.filter((e) => e.on && e.t !== null && e.t < 280);
    rows.push({
      id: "B150",
      item: "クリックから0.3秒より前には、進行バーもマークの動きも中央の表示も出ない",
      expected: "0.28秒より前に出たものが0件",
      actual: early.length ? navLog(early) : "0件",
      ok: early.length === 0 && events.length > 0,
      note: events.length ? "" : "記録が取れていない",
    });
  } catch (e) {
    for (const id of ["B149", "B150"]) {
      rows.push({ id, item: "読み込み中の表示（スマホ）", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
    }
  } finally {
    await ctx.close();
  }
}

// B151: PC では、中央の表示は左メニューの右から始まる（左メニューは押せるまま）。畳んだとき（幅72px）も合わせる
if (block()) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addCookies(await context.cookies());
  await delayNavigations(ctx, 2500);
  const page = await ctx.newPage();
  const measure = async (href) => {
    await page.locator(`aside a[href="${href}"]`).click();
    await page.locator('[data-testid="route-loading"]').waitFor({ state: "visible", timeout: 5000 });
    const g = await page.evaluate(() => {
      const ov = document.querySelector('[data-testid="route-loading"]').getBoundingClientRect();
      const aside = document.querySelector("aside").getBoundingClientRect();
      return { ovLeft: Math.round(ov.left), asideRight: Math.round(aside.right), ovBottom: Math.round(ov.bottom), vh: window.innerHeight };
    });
    await page.waitForURL(`**${href}`, { timeout: 10000 });
    await page.waitForTimeout(700);
    return g;
  };
  try {
    await gotoSettled(page, `${BASE}/`);
    const open = await measure("/groups");
    await page.getByRole("button", { name: "メニューをたたむ" }).click();
    await page.waitForTimeout(400);
    const folded = await measure("/albums");
    await page.getByRole("button", { name: "メニューを広げる" }).click();
    await page.waitForTimeout(300);
    const near = (a, b) => Math.abs(a - b) <= 1;
    rows.push({
      id: "B151",
      item: "PC では、待ちが長いときの中央の表示が左メニューの右から始まる（開いたとき・畳んだとき）",
      expected: "左端=左メニューの右端・下端=画面の下端",
      actual: `開いた: 左端${open.ovLeft}/メニュー${open.asideRight}・下端${open.ovBottom}/${open.vh} / 畳んだ: 左端${folded.ovLeft}/メニュー${folded.asideRight}`,
      ok: near(open.ovLeft, open.asideRight) && near(open.ovBottom, open.vh) && near(folded.ovLeft, folded.asideRight) && folded.asideRight < open.asideRight,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B151", item: "読み込み中の表示（PC）", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await page.evaluate(() => (document.cookie = "ss-sidebar=; path=/; max-age=0")).catch(() => {});
    await ctx.close();
  }
}

// B152: 動きを減らす設定の人には、板を動かさず光の明滅だけにする（候補 C に寄せる）
if (block()) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  await ctx.addCookies(await context.cookies());
  await delayNavigations(ctx, 2500);
  const page = await ctx.newPage();
  try {
    await gotoSettled(page, `${BASE}/me`);
    await page.locator('[data-testid="bottom-tabs"] a[href="/albums"]').click();
    await page.locator('[data-testid="route-loading"]').waitFor({ state: "visible", timeout: 5000 });
    const anim = await page.evaluate(() => {
      const svg = document.querySelector('[data-testid="route-loading"] svg.brand-mark');
      const name = (sel) => getComputedStyle(svg.querySelector(sel)).animationName;
      return { plate: name(".bm-l"), glow: name(".bm-glow") };
    });
    await page.waitForURL("**/albums", { timeout: 10000 });
    rows.push({
      id: "B152",
      item: "動きを減らす設定では、読み込み中のマークの板は動かず、光の明滅だけになる",
      expected: "板=none / 光=bm-breathe",
      actual: `板=${anim.plate} / 光=${anim.glow}`,
      ok: anim.plate === "none" && anim.glow === "bm-breathe",
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B152", item: "動きを減らす設定の読み込み表示", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await ctx.close();
  }
}

// B153: 重ねて出す箱（モーダル）は、パネルが画面より高くても一番上と一番下の部品まで届く。
// 2026-10-22 ユーザー報告「ホーム画面に置いた Safari でメンバー一覧がスクロールしない」。グループの「メンバー」は
// オーナーだと 1054px あり、枠を justify-center で真ん中に寄せていたので上下がはみ出したまま動かせず、
// **上の「閉じる」にも届かなかった**（y=-249）。いまは components/ui/modalStyles.ts の枠ごとスクロールさせる。
//
// 縦の短い画面（390×480）で開き、パネルの上でホイールを回して下端・上端まで送り、そこにある部品が
// **その位置に本当に居るか**（elementFromPoint）で見る。ほかの箱は今は短いが、メンバーや検索結果が増えれば同じことになるので全部見る
if (block()) {
  const MODAL_CASES = [
    [`/groups/${ids.groupId}`, "メンバー"],
    [`/albums/${ids.albumId}`, "メンバー"],
    [`/albums/${ids.albumId}`, "Steam連携"],
    [`/albums/${ids.albumId}`, "写真・動画を追加"],
    [`/groups/${ids.groupId}?tab=games`, "ゲームを追加"],
    [`/groups/${ids.groupId}?tab=wishlist`, "追加する"],
    ["/admin/play-log", "記録を追加"],
  ];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 480 } });
  await ctx.addCookies(await context.cookies());
  const page = await ctx.newPage();
  const reach = (which) =>
    page.evaluate((which) => {
      const ov = [...document.querySelectorAll("div.fixed.inset-0.z-50")].pop();
      const els = [...ov.querySelectorAll("button, select, input:not([type=hidden]):not([type=file]), textarea")].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const el = which === "last" ? els[els.length - 1] : els[0];
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = y >= 0 && y <= innerHeight ? document.elementFromPoint(x, y) : null;
      const panel = ov.querySelector('[role="dialog"]') ?? ov.firstElementChild;
      return {
        label: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 12),
        y: Math.round(y),
        ok: !!hit && (hit === el || el.contains(hit)),
        panelH: Math.round(panel.getBoundingClientRect().height),
      };
    }, which);
  const bad = [];
  const seen = [];
  try {
    for (const [path, opener] of MODAL_CASES) {
      await gotoSettled(page, BASE + path);
      await page.locator("main").getByRole("button", { name: opener }).first().click();
      await page.locator("div.fixed.inset-0.z-50").last().waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      await page.mouse.move(195, 240);
      for (let i = 0; i < 5; i++) {
        await page.mouse.wheel(0, 1500);
        await page.waitForTimeout(80);
      }
      const last = await reach("last");
      for (let i = 0; i < 5; i++) {
        await page.mouse.wheel(0, -1500);
        await page.waitForTimeout(80);
      }
      const first = await reach("first");
      seen.push(`${opener}=${first.panelH}px`);
      if (!first.ok) bad.push(`「${opener}」の上「${first.label}」(y=${first.y})`);
      if (!last.ok) bad.push(`「${opener}」の下「${last.label}」(y=${last.y})`);
    }
    // 画面より高いパネルを1つは含んでいないと、何も確かめていないことになる
    const tallest = Math.max(...seen.map((s) => Number(s.match(/=(\d+)px/)[1])));
    rows.push({
      id: "B153",
      item: "重ねて出す箱（7種類）は、縦の短い画面（390×480）でもスクロールで一番上の部品（閉じる）と一番下の部品まで届く",
      expected: "届かない部品 0件・画面より高いパネルを含む",
      actual: `${bad.length ? bad.join(" / ") : "全部届く"}（${seen.join("・")}）`,
      ok: bad.length === 0 && seen.length === MODAL_CASES.length && tallest > 480,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B153", item: "重ねて出す箱のスクロール", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.length}件まで）: ${String(e.message ?? e).slice(0, 80)}` });
  } finally {
    await ctx.close();
  }
}

// B154: テーマの色（2026-10-22）。設定 → プロフィールで色を選ぶと、ログインし直さなくてもその場で全体の色が変わり、
// 別の画面へ移っても・開き直しても残る。色はログイン情報（JWT）に載っていて、画面が update() を呼ぶとサーバーが DB から
// 読み直す（lib/auth.ts）。**update() にはブラウザが好きな値を載せられる**ので、偽の色を送っても変わらないことも見る（B129 と同じ形）。
// 色は CSS 変数なので、変数の値ではなく**実際に塗られた色**（「Staq」の文字・ロゴの板）で見る。
// 他のテストの色を変えないよう一般メンバーで行い、最後にブルーへ戻す
if (block()) {
  const RED = "rgb(255, 122, 122)";
  const BLUE = "rgb(90, 176, 234)";
  // 背景（地の色）もテーマで色味が変わる（#144）。レッドは明るさそのままの暗い赤茶、ブルーは今のネイビー
  const RED_BG = "rgb(26, 21, 20)";
  const BLUE_BG = "rgb(17, 22, 29)";
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({ token: { name: "member", email: "member@example.com", sub: "member@example.com" }, secret: SECRET, maxAge: 3600 }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const page = await ctx.newPage();
  const problems = [];
  watchPageErrors(page, problems, "B154");
  const paint = () =>
    page.evaluate(() => {
      const staq = document.querySelector('a[aria-label="ShareStaq ホーム"] .text-steam-blue');
      const glow = document.querySelector(".brand-mark .bm-glow");
      return {
        theme: document.querySelector("#theme-color")?.getAttribute("data-theme") ?? null,
        staq: staq ? getComputedStyle(staq).color : null,
        mark: glow ? getComputedStyle(glow).fill : null,
        // 見えている地は (main) の外枠（bg-steam-bg）。body（globals.css）と両方が同じ色のときだけ値を返す
        bg: (() => {
          const frame = document.querySelector("div.bg-steam-bg");
          const a = getComputedStyle(document.body).backgroundColor;
          const b = frame ? getComputedStyle(frame).backgroundColor : null;
          return a === b ? a : `body=${a} 外枠=${b}`;
        })(),
      };
    });
  const setSession = (data) =>
    page.evaluate(async (data) => {
      const { csrfToken } = await (await fetch("/api/auth/csrf")).json();
      await fetch("/api/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ csrfToken, data }) });
    }, data);
  try {
    await gotoSettled(page, `${BASE}/settings/profile`);
    const before = await paint();
    await page.locator('[data-theme-option="red"]').click();
    // レイアウトが描き直されて、サーバーが書き出す色が赤になるまで待つ（画面だけ先に変える仮の色ではなく）
    await page.locator('#theme-color[data-theme="red"]').waitFor({ state: "attached", timeout: 15000 });
    const picked = await paint();
    const checked = await page.locator('[data-theme-option="red"]').getAttribute("aria-checked");
    // 別の画面を開き直す。サーバーが返した HTML の時点で赤になっている（最初の描画から色が合っている）
    const res = await gotoSettled(page, `${BASE}/`);
    const serverTheme = (await res.text()).match(/<style id="theme-color" data-theme="([a-z]+)"/)?.[1] ?? null;
    const home = await paint();
    // 偽の更新: update() と同じ要求に色を載せて直接送る
    await setSession({ themeColor: "green" });
    await reloadSettled(page);
    const forged = await paint();
    rows.push({
      id: "B154",
      item: "プロフィールでテーマの色を選ぶと、ログインし直さなくても全体の色（文字・ロゴの板・背景）が変わり、別の画面を開き直しても残る（ブラウザから送った色は使われない）",
      expected: `最初はブルー（地 ${BLUE_BG}） / 選んだ直後・ホーム・偽の更新のあとも赤（${RED}・地 ${RED_BG}）`,
      actual: `最初: ${before.theme}・${before.staq}・地 ${before.bg} / 選んだ直後: ${picked.theme}・${picked.staq}・板 ${picked.mark}・地 ${picked.bg}・選択=${checked} / ホーム: HTML=${serverTheme}・${home.staq}・地 ${home.bg} / 偽の更新後: ${forged.theme}・${forged.staq}`,
      ok:
        before.theme === "blue" && before.staq === BLUE && before.bg === BLUE_BG &&
        picked.theme === "red" && picked.staq === RED && picked.mark === RED && picked.bg === RED_BG && checked === "true" &&
        serverTheme === "red" && home.staq === RED && home.mark === RED && home.bg === RED_BG &&
        forged.theme === "red" && forged.staq === RED && problems.length === 0,
      note: problems.length ? problems.join(" / ").slice(0, 160) : "",
    });
  } catch (e) {
    rows.push({ id: "B154", item: "テーマの色の切り替え", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    await page
      .evaluate(() => fetch("/api/users/me", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ themeColor: "blue" }) }))
      .catch(() => {});
    await setSession({}).catch(() => {});
    await ctx.close();
  }
}

// B155: 写真を開いた表示（Lightbox）の形（2026-10-22、他の画面のデザインに揃えた）。
// 上に見出し（閉じる・ゲーム名かアルバム名・何枚目か）、❤️・説明・撮影情報はスマホでは写真の下のシート、PC では写真の右の列。
// **重ならないこと**を位置で見る（以前は❤️と説明の箱が写真の下側に重なっていた）。スマホの撮影情報はつまみで広げたときだけ出る。
// PC の右の列は畳めて、畳んだ状態は開き直しても残る（最後に出す側へ戻して、ほかのテストに残さない）
if (block()) {
  const bad = [];
  const seen = [];
  const LB = '[data-testid="lightbox"]';
  const rect = (page, sel) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el || el.getClientRects().length === 0) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
    }, sel);
  const open = async (page) => {
    await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
    await page.locator("main div.aspect-square").first().click();
    await page.locator(LB).waitFor({ timeout: 10000 });
    await page.waitForTimeout(300);
  };
  const ctxs = [];
  try {
    // スマホ
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    ctxs.push(phoneCtx);
    await phoneCtx.addCookies(await context.cookies());
    const phone = await phoneCtx.newPage();
    await open(phone);
    const head = await phone.evaluate((sel) => {
      const lb = document.querySelector(sel);
      return {
        title: lb.querySelector("p.font-bold")?.textContent ?? "",
        position: lb.querySelector('[data-testid="lightbox-position"]')?.textContent?.replace(/\s+/g, " ").trim() ?? "",
      };
    }, LB);
    const close = await rect(phone, `${LB} [aria-label="閉じる"]`);
    const media = await rect(phone, '[data-testid="lightbox-media"]');
    const sheet = await rect(phone, '[data-testid="lightbox-details"]');
    const metaBefore = await rect(phone, '[data-testid="lightbox-meta"]');
    await phone.getByRole("button", { name: "撮影情報を広げる" }).click();
    await phone.waitForTimeout(200);
    const metaAfter = await rect(phone, '[data-testid="lightbox-meta"]');
    seen.push(`スマホ: 見出し「${head.title}」${head.position}・写真 y=${media?.y}〜${media?.b}・シート y=${sheet?.y}〜${sheet?.b}`);
    if (!head.title) bad.push("見出しにゲーム名もアルバム名も無い");
    if (!/^1 \/ \d+$/.test(head.position)) bad.push(`何枚目かが「${head.position}」`);
    if (!close || close.y < 0 || !media || close.b > media.y) bad.push(`閉じるが見出しの帯に無い（${JSON.stringify(close)}）`);
    if (!media || !sheet || sheet.y < media.b || sheet.b > 844) bad.push("シートが写真の下に収まっていない（重なっている）");
    if (metaBefore) bad.push("撮影情報が最初から出ている（シートが写真を隠す）");
    if (!metaAfter) bad.push("つまみで撮影情報が出ない");

    // PC
    const pcCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    ctxs.push(pcCtx);
    await pcCtx.addCookies(await context.cookies());
    const pc = await pcCtx.newPage();
    await open(pc);
    const pcMedia = await rect(pc, '[data-testid="lightbox-media"]');
    const pcPanel = await rect(pc, '[data-testid="lightbox-details"]');
    const pcMeta = await rect(pc, '[data-testid="lightbox-meta"]');
    await pc.getByRole("button", { name: "情報の列を畳む" }).click();
    await pc.waitForTimeout(200);
    const hiddenPanel = await rect(pc, '[data-testid="lightbox-details"]');
    const widened = await rect(pc, '[data-testid="lightbox-media"]');
    await pc.keyboard.press("Escape");
    await open(pc);
    const stillHidden = await rect(pc, '[data-testid="lightbox-details"]');
    // 戻しておく。**畳んだ状態を覚えていなければ「出す」ボタンは無い**ので、無いときは押さずに記録へ回す
    // （押しに行くと30秒待って例外になり、ほかの崩れの記録まで消えた）
    let shownAgain = stillHidden;
    if (!stillHidden) {
      await pc.getByRole("button", { name: "情報の列を出す" }).click();
      await pc.waitForTimeout(200);
      shownAgain = await rect(pc, '[data-testid="lightbox-details"]');
    }
    seen.push(`PC: 写真 x=${pcMedia?.x}〜${pcMedia?.r}・列 x=${pcPanel?.x}〜${pcPanel?.r}・畳むと写真の幅 ${pcMedia?.w}→${widened?.w}`);
    if (!pcMedia || !pcPanel || pcPanel.x < pcMedia.r || pcPanel.r > 1280) bad.push("PC で情報の列が写真の右に無い（重なっている）");
    if (!pcMeta) bad.push("PC で撮影情報が出ていない");
    if (hiddenPanel) bad.push("畳んでも列が残る");
    if (!widened || !pcMedia || widened.w <= pcMedia.w) bad.push("畳んでも写真の場所が広がらない");
    if (stillHidden) bad.push("開き直すと畳んだ状態が戻る");
    if (!shownAgain) bad.push("「情報の列を出す」で戻らない");
    rows.push({
      id: "B155",
      item: "写真を開いた表示: 上に見出し（閉じる・名前・何枚目か）、❤️・説明・撮影情報はスマホでは写真の下のシート・PC では右の列で写真に重ならない。スマホの撮影情報はつまみで広げたときだけ出る。PC の列は畳めて、開き直しても畳んだまま",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0 && seen.length === 2,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B155", item: "写真を開いた表示の形", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    for (const c of ctxs) await c.close();
  }
}

// B156: 「みんなでやりたい」（2026-10-30）。全員が「やりたい」を押したゲームはウィッシュリストのタブの上の「みんなでやりたい」に出て、
// 「買った」を押すと数が進み、オーナーは押し忘れている人の分も付けられる。全員そろうと区画から消えて、ゲームのタブに「プレイ予定」で出る。
// **提案は自分で作る**（seed の提案は flows が先に通している）。「買った」の札はスマホで 44px あるかも見る
if (block()) {
  const bad = [];
  const seen = [];
  const TITLE = `みんなでやりたいテスト${Date.now() % 100000}`;
  let memberCtx2 = null;
  let gameId = null;
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
    const pid = await page.evaluate(
      async ([gid, title]) => {
        const res = await fetch(`/api/groups/${gid}/proposals`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ steamAppId: 7700000 + Math.floor(Math.random() * 90000), title }),
        });
        const id = (await res.json().catch(() => null))?.proposal?.id ?? null;
        if (id) {
          await fetch(`/api/groups/${gid}/proposals/${id}/reactions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ type: "LIKE" }),
          });
        }
        return id;
      },
      [ids.groupId, TITLE]
    );
    if (!pid) throw new Error("提案を作れなかった");

    memberCtx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await memberCtx2.addCookies([
      {
        name: "next-auth.session-token",
        value: await encode({ token: { name: "member", email: "member@example.com", sub: "member@example.com" }, secret: SECRET, maxAge: 3600 }),
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
      },
    ]);
    const memberPage = await memberCtx2.newPage();
    await memberPage.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
    const stage = await memberPage.evaluate(
      async ([gid, id]) => {
        const res = await fetch(`/api/groups/${gid}/proposals/${id}/reactions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "LIKE" }),
        });
        return (await res.json().catch(() => null))?.stage ?? null;
      },
      [ids.groupId, pid]
    );
    seen.push(`2人目の「やりたい」→ ${stage}`);

    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=wishlist`);
    const card = page.locator('[data-testid="agreed-proposal"]', { hasText: TITLE });
    await card.waitFor({ timeout: 10000 });
    const countText = async () => (await card.innerText()).match(/買った (\d+)\/(\d+)人/)?.[0] ?? "";
    const first = await countText();
    seen.push(`最初「${first}」`);
    if (!/^買った 0\/\d+人$/.test(first)) bad.push(`最初の数が「${first}」`);

    const mine = card.getByRole("button", { name: "買った", exact: true });
    const h = (await mine.boundingBox())?.height ?? 0;
    if (h < 44) bad.push(`「買った」の札の高さ ${h}px`);
    await mine.click();
    await page.waitForFunction(
      ([t]) => [...document.querySelectorAll('[data-testid="agreed-proposal"]')].find((c) => c.textContent.includes(t))?.textContent.includes("買った 1/"),
      [TITLE],
      { timeout: 10000 }
    );
    await page.waitForLoadState("networkidle");
    const pressed = await mine.getAttribute("aria-pressed");
    seen.push(`押したあと「${await countText()}」aria-pressed=${pressed}`);
    if (pressed !== "true") bad.push("押しても「買った」が付いた状態にならない");

    // オーナー（admin）が member の分を代わりに付ける → 全員そろって区画から消える
    const proxy = card.locator("button[title*='さんの分を「買った」にする']");
    const proxies = await proxy.count();
    if (proxies === 0) bad.push("オーナーに他の人の札が押せる形で出ていない");
    for (let i = 0; i < proxies; i++) {
      await card.locator("button[title*='さんの分を「買った」にする']").first().click();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(300);
    }
    await page.waitForFunction(
      ([t]) => ![...document.querySelectorAll('[data-testid="agreed-proposal"]')].some((c) => c.textContent.includes(t)),
      [TITLE],
      { timeout: 10000 }
    ).catch(() => bad.push("全員そろっても「みんなでやりたい」から消えない"));

    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=games`);
    const inGames = await page.locator("main").innerText();
    if (!inGames.includes(TITLE)) bad.push("ゲームのタブに出ない（プレイ予定・プレイ中だけの初期表示で）");
    gameId = await page.evaluate(
      async ([gid, t]) => {
        const res = await fetch(`/api/groups/${gid}/games`);
        const data = await res.json().catch(() => null);
        return (data?.games ?? []).find((g) => g.title === t)?.id ?? null;
      },
      [ids.groupId, TITLE]
    );
    rows.push({
      id: "B156",
      item: "「みんなでやりたい」: 全員が「やりたい」のゲームはウィッシュリストのタブの上に出て、「買った」で数が進み（札はスマホで44px以上）、オーナーは他の人の分も付けられる。全員そろうと区画から消えてゲームのタブに出る",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B156", item: "「みんなでやりたい」の流れ", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    // 作ったゲームは同じ経路（API）で消す（2回流したときに残らないように）
    if (gameId) {
      await page.evaluate(([gid, id]) => fetch(`/api/groups/${gid}/games/${id}`, { method: "DELETE" }), [ids.groupId, gameId]).catch(() => {});
    }
    await page.close();
    if (memberCtx2) await memberCtx2.close();
  }
}

// B157: 提案の取り下げ（2026-10-31。同じ色のボタンで押し間違えるという報告から）。ウィッシュリストのカードのゴミ箱は最初から赤で、
// 押すと確認のダイアログが出る（「やめる」・Esc では消えない）。「取り下げる」で消える。提案の詳細ページの「この提案を取り下げる」も同じ。
// ダイアログの2つのボタンはスマホで44px以上。**提案は自分で作り**、残ったものは同じ経路（API）で取り下げる
if (block()) {
  const bad = [];
  const seen = [];
  // **題名はお互いを含まないようにする。** 「…テスト1」と「…テスト1（詳細）」にしていたら、カードを題名で探したときに
  // 詳細ページ用のカードにも当たり、そちらを取り下げていた（hasText は部分一致）
  const stamp = Date.now() % 100000;
  const TITLE = `取り下げ確認カード${stamp}`;
  const PAGE_TITLE = `取り下げ確認詳細${stamp}`;
  const page = await context.newPage();
  const created = [];
  const dialog = () => page.getByRole("alertdialog");
  try {
    await page.goto(`${BASE}/groups/${ids.groupId}`, { waitUntil: "domcontentloaded" });
    const make = (title) =>
      page.evaluate(
        async ([gid, t]) => {
          const res = await fetch(`/api/groups/${gid}/proposals`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ steamAppId: 7800000 + Math.floor(Math.random() * 90000), title: t }),
          });
          return (await res.json().catch(() => null))?.proposal?.id ?? null;
        },
        [ids.groupId, title]
      );
    const listed = (id) =>
      page.evaluate(
        async ([gid, pid]) => ((await (await fetch(`/api/groups/${gid}/proposals`)).json())?.proposals ?? []).some((p) => p.id === pid),
        [ids.groupId, id]
      );
    const cardId = await make(TITLE);
    const pageId = await make(PAGE_TITLE);
    created.push(cardId, pageId);
    if (!cardId || !pageId) throw new Error("提案を作れなかった");

    // カードのゴミ箱
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}?tab=wishlist`);
    const card = page.locator('[data-testid="proposer-section"] .rounded-xl', { hasText: TITLE }).first();
    const trash = card.getByRole("button", { name: "取り下げる" });
    const colors = await trash.evaluate((el) => {
      const probe = document.createElement("span");
      probe.className = "text-danger";
      document.body.appendChild(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return { trash: getComputedStyle(el).color, danger };
    });
    seen.push(`ゴミ箱の色 ${colors.trash}`);
    if (colors.trash !== colors.danger) bad.push(`ゴミ箱が赤くない（${colors.trash} / 赤は ${colors.danger}）`);

    await trash.click();
    await dialog().waitFor({ timeout: 5000 });
    const text = (await dialog().textContent()) ?? "";
    if (!text.includes(TITLE)) bad.push("ダイアログにゲーム名が出ていない");
    for (const name of ["やめる", "取り下げる"]) {
      const h = (await dialog().getByRole("button", { name, exact: true }).boundingBox())?.height ?? 0;
      if (h < 44) bad.push(`ダイアログの「${name}」の高さ ${h}px`);
    }
    await dialog().getByRole("button", { name: "やめる", exact: true }).click();
    await page.waitForTimeout(500);
    if ((await dialog().count()) > 0) bad.push("「やめる」で閉じない");
    if (!(await listed(cardId))) bad.push("「やめる」なのに取り下げられた");

    await trash.click();
    await dialog().waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    if ((await dialog().count()) > 0) bad.push("Esc で閉じない");
    if (!(await listed(cardId))) bad.push("Esc なのに取り下げられた");

    await trash.click();
    await dialog().getByRole("button", { name: "取り下げる", exact: true }).click();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);
    const goneFromCard = !(await listed(cardId));
    seen.push(`カード: 取り下げ後に一覧から ${goneFromCard ? "消えた" : "残った"}`);
    if (!goneFromCard) bad.push("「取り下げる」でも消えない（カード）");

    // 詳細ページの「この提案を取り下げる」
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}/proposals/${pageId}`);
    const pageBtn = page.getByRole("button", { name: "この提案を取り下げる" });
    await pageBtn.click();
    await dialog().waitFor({ timeout: 5000 });
    await dialog().getByRole("button", { name: "やめる", exact: true }).click();
    await page.waitForTimeout(500);
    if (!(await listed(pageId)) || !page.url().includes(`/proposals/${pageId}`)) bad.push("詳細ページで「やめる」なのに取り下げられた・移動した");
    await pageBtn.click();
    await dialog().getByRole("button", { name: "取り下げる", exact: true }).click();
    await page.waitForURL((u) => !u.pathname.includes("/proposals/"), { timeout: 10000 }).catch(() => bad.push("詳細ページで取り下げてもグループ画面へ戻らない"));
    const goneFromPage = !(await listed(pageId));
    seen.push(`詳細: 取り下げ後に一覧から ${goneFromPage ? "消えた" : "残った"}`);
    if (!goneFromPage) bad.push("「取り下げる」でも消えない（詳細ページ）");

    rows.push({
      id: "B157",
      item: "提案の取り下げ: カードのゴミ箱は最初から赤。カードでも詳細ページでも押すと確認のダイアログ（ゲーム名入り・ボタンはスマホで44px以上）が出て、「やめる」・Esc では消えず、「取り下げる」で消える",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B157", item: "提案の取り下げの確認", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    // 残った提案は同じ経路（API）で取り下げる（DB直で消すとキャッシュに残る）
    for (const id of created.filter(Boolean)) {
      await page.evaluate(([gid, pid]) => fetch(`/api/groups/${gid}/proposals/${pid}`, { method: "DELETE" }), [ids.groupId, id]).catch(() => {});
    }
    await page.close();
  }
}

// ── グループ画面の「アプデ情報」は、スマホは「ようす」タブ、PC（1280px以上）は右の列に出る（2026-11-04 ユーザー判断） ──
// パッチノートは毎朝の確認でしか入らないので、ここだけ Prisma でクリア済み以外のゲームの分を1件入れて、終わったら消す
// （GamePatchNote はキャッシュを通らない。ページは毎回読む）
if (block()) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  const tag = randomUUID().slice(0, 6);
  const title = `ブラウザ確認のパッチ ${tag}`;
  let noteId = null;
  const seen = [];
  const bad = [];
  try {
    const game = await prisma.groupGame.findFirst({ where: { groupId: ids.groupId, status: { not: "COMPLETED" } }, select: { steamAppId: true } });
    if (!game) throw new Error("クリア済み以外のゲームがシードに無い");
    noteId = (
      await prisma.gamePatchNote.create({
        data: { steamAppId: game.steamAppId, gid: `b158-${tag}`, title, url: "https://store.steampowered.com/news/app/1/view/b158", publishedAt: new Date() },
      })
    ).id;
    for (const [w, h] of [[390, 844], [1280, 800]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addCookies(await context.cookies());
      const p = await ctx.newPage();
      try {
        await gotoSettled(p, `${BASE}/groups/${ids.groupId}`);
        const feed = p.locator('[data-testid="game-update-feed"]');
        const visible = await feed.isVisible();
        const box = await feed.boundingBox();
        const hasItem = (await feed.getByText(title).count()) === 1;
        seen.push(`${w}px: ${visible ? "見える" : "見えない"} x=${Math.round(box?.x ?? -1)} 項目=${hasItem}`);
        if (!visible || !hasItem) bad.push(`${w}px で出ていない`);
        // PC は右の列（幅340px）。左端が画面の半分より右にあること
        if (w === 1280 && !(box && box.x > w / 2)) bad.push("PC で右の列に無い");
        // スマホは「ようす」タブ。ほかのタブでは隠れる
        if (w === 390) {
          await gotoSettled(p, `${BASE}/groups/${ids.groupId}?tab=games`);
          if (await p.locator('[data-testid="game-update-feed"]').isVisible()) bad.push("スマホのゲームタブでも見えている");
        }
      } finally {
        await ctx.close();
      }
    }
    rows.push({
      id: "B158",
      item: "グループ画面の「アプデ情報」が、スマホは「ようす」タブに、PC（1280px）は右の列に出る",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B158", item: "アプデ情報の置き場所", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    if (noteId) await prisma.gamePatchNote.delete({ where: { id: noteId } }).catch(() => {});
    await prisma.$disconnect();
  }
}

// ── 「最近の動き」の行を押すと詳細のモーダルが開き、中のリンクで移れる（2026-11-13。components/activity/ActivityDetailButton.tsx） ──
// 縦の短い画面（390×480）で開き、パネルを下まで送って「アルバムを開く」が本当にその位置に居るかを見る（B153 と同じ確かめ方）。
// Esc で閉じ、もう一度開いてリンクを押すとアルバムに移る。記録は Prisma で入れて、終わったら消す（キャッシュを通らない）
// B160：同じ人が続けて投稿した写真は1行（「写真を2枚投稿」）にまとまり、押すとまとめた写真が全部出る
// （行がまとめた記録の id を全部渡していないと1枚しか出ない。API だけを見る flows の F361 では捕まらない）
if (block()) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  let logId = null;
  const photoLogIds = [];
  const seen = [];
  const bad = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 480 } });
  await ctx.addCookies(await context.cookies());
  const p = await ctx.newPage();
  try {
    const album = await prisma.album.findFirst({ where: { groupId: ids.groupId }, select: { id: true, title: true } });
    if (!album) throw new Error("シードのグループにアルバムが無い");
    logId = (
      await prisma.activityLog.create({
        data: { groupId: ids.groupId, kind: "album.created", targetId: album.id, targetName: album.title, occurredAt: new Date(), createdAt: new Date() },
      })
    ).id;
    await gotoSettled(p, `${BASE}/groups/${ids.groupId}`);
    const row = p.locator('[data-testid="recent-activity"]').getByRole("button", { name: "アルバムを作成 の詳細を見る" }).first();
    await row.click();
    const dialog = p.getByTestId("activity-detail");
    await dialog.waitFor({ timeout: 10000 });
    const link = dialog.getByRole("link", { name: "アルバムを開く" });
    await link.waitFor({ timeout: 10000 });
    const hasTitle = (await dialog.getByText(album.title, { exact: true }).count()) >= 1;
    seen.push(`開いた・名前=${hasTitle}`);
    if (!hasTitle) bad.push("アルバム名が出ていない");
    // パネルの上でホイールを回して下端まで送り、リンクが画面の中でその位置に居るか
    await p.mouse.move(195, 240);
    for (let i = 0; i < 4; i++) {
      await p.mouse.wheel(0, 1500);
      await p.waitForTimeout(80);
    }
    const reach = await link.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = y >= 0 && y <= innerHeight ? document.elementFromPoint(x, y) : null;
      return { y: Math.round(y), h: Math.round(r.height), ok: !!hit && (hit === el || el.contains(hit)) };
    });
    seen.push(`リンク y=${reach.y} 高さ=${reach.h}`);
    if (!reach.ok) bad.push("下まで送ってもリンクに届かない");
    if (reach.h < 44) bad.push(`リンクの高さが ${reach.h}px（スマホは44px）`);
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 5000 }).catch(() => bad.push("Esc で閉じない"));
    // もう一度開くと、読み直さずにすぐ出る（一度読んだ中身を覚えている）
    await row.click();
    await dialog.getByRole("link", { name: "アルバムを開く" }).click();
    await p.waitForURL(new RegExp(`/albums/${album.id}`), { timeout: 10000 }).catch(() => bad.push("リンクでアルバムに移らない"));
    seen.push(`移動先=${new URL(p.url()).pathname}`);
    // B160：まとめた写真の行。アルバムの記録より新しい時刻に、同じ人の投稿を2件入れる
    const photos = await prisma.photo.findMany({ where: { album: { groupId: ids.groupId } }, orderBy: { createdAt: "desc" }, take: 2, select: { id: true } });
    let b160 = "写真が足りない";
    if (photos.length === 2) {
      for (const [i, ph] of photos.entries()) {
        const at = new Date(Date.now() + 60000 - i * 1000);
        photoLogIds.push((await prisma.activityLog.create({ data: { groupId: ids.groupId, actorId: ids.adminId, kind: "photo.created", targetId: ph.id, occurredAt: at, createdAt: at } })).id);
      }
      await gotoSettled(p, `${BASE}/groups/${ids.groupId}`);
      // 直前にシードの同じ人の写真の記録があると3枚以上にまとまるので、枚数は行の見出しから読む
      const merged = p.locator('[data-testid="recent-activity"]').getByRole("button", { name: /^写真を\d+枚投稿 の詳細を見る$/ }).first();
      const n = Number(((await merged.getAttribute("aria-label")) ?? "").match(/写真を(\d+)枚/)?.[1] ?? 0);
      await merged.click();
      const grid = p.getByTestId("activity-detail-photos");
      await grid.waitFor({ timeout: 10000 });
      const shown = await grid.locator("li").count();
      b160 = n >= 2 && shown === Math.min(n, 6) ? "" : `見出し ${n} 枚・出た写真 ${shown} 枚`;
    }
    rows.push({
      id: "B160",
      item: "同じ人が続けて投稿した写真は「最近の動き」で1行にまとまり、押すとまとめた写真が全部出る",
      expected: "見出しの枚数（6枚まで）",
      actual: b160 || "見出しの枚数どおり",
      ok: b160 === "",
      note: "",
    });
    rows.push({
      id: "B159",
      item: "「最近の動き」の行を押すと詳細のモーダルが開き、縦の短い画面でも中のリンクに届いて、Esc で閉じ、リンクで該当のページに移れる",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B159", item: "最近の動きの詳細のモーダル", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    if (logId) await prisma.activityLog.delete({ where: { id: logId } }).catch(() => {});
    await prisma.activityLog.deleteMany({ where: { id: { in: photoLogIds } } }).catch(() => {});
    await prisma.$disconnect();
    await ctx.close();
  }
}

// ── 画面の部品のファイルを読み込めなかったとき（ChunkLoadError）は、自動で1回だけ読み直し、ボタンも読み直しにする（2026-11-26。lib/chunkError.ts） ──
// 本番で「Loading chunk 9008 failed.」が5秒に3回記録された。エラー画面の「再試行」は描き直すだけで失敗したファイルを取り直さないので、
// 押しても直らなかったと見ている。ここではグループ画面のファイルをわざと止めて、ホームからグループ画面へ移る
if (block()) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addCookies(await context.cookies());
  const p = await ctx.newPage();
  const seen = [];
  const bad = [];
  let loads = 0;
  p.on("load", () => loads++);
  // グループ画面の本体のファイル（app/(main)/groups/[groupId]/page-….js）だけを止める
  const blocked = (url) => decodeURIComponent(url).includes("/app/(main)/groups/[groupId]/page-");
  let blockedCount = 0;
  await p.route(blocked, (route) => {
    blockedCount++;
    return route.abort("failed");
  });
  try {
    await gotoSettled(p, `${BASE}/`);
    const before = loads;
    // ホームの「マイグループ」からグループ画面へ（画面の中の移動。ファイルはここで取りに行く）
    await p.locator(`a[href="/groups/${ids.groupId}"]`).first().click();
    // 自動の読み直しが起きるのを待つ（読み直しは1回まで）
    await p.waitForFunction(() => sessionStorage.getItem("ss-chunk-reload-at") !== null, null, { timeout: 15000 }).catch(() => {});
    await p.waitForLoadState("load");
    await p.waitForTimeout(3000);
    const reloads = loads - before;
    const stamped = await p.evaluate(() => sessionStorage.getItem("ss-chunk-reload-at"));
    seen.push(`止めた=${blockedCount}回 / 読み直し=${reloads}回 / 印=${stamped ? "あり" : "なし"}`);
    if (blockedCount === 0) bad.push("グループ画面のファイルを止められていない（確かめになっていない）");
    if (!stamped) bad.push("自動で読み直していない");
    if (reloads !== 1) bad.push(`自動の読み直しが ${reloads} 回（1回のはず）`);
    // 読み直しのあともファイルは止めたままなので、ページ全体の読み込みで失敗し、エラー画面ではなくサーバーが描いた画面が出る。
    // そこで読み直しが止まらなくならない（1分に1回まで）ことは、上の「読み直し=1回」で見ている。
    // 1分以内にもう一度画面の中の移動で失敗したら、もう自動では読み直さず、エラー画面に「再読み込み」が出る。押すとページごと読み直す
    await gotoSettled(p, `${BASE}/`);
    const beforeSecond = loads;
    await p.locator(`a[href="/groups/${ids.groupId}"]`).first().click();
    const button = p.getByRole("button", { name: "再読み込み" });
    await button.waitFor({ timeout: 15000 }).catch(() => {});
    const shown = await button.isVisible().catch(() => false);
    seen.push(`2回目: 自動の読み直し=${loads - beforeSecond}回 / 再読み込みのボタン=${shown}`);
    if (loads - beforeSecond !== 0) bad.push("1分以内の2回目でも自動で読み直している");
    if (!shown) bad.push("「再読み込み」のボタンが出ていない");
    else {
      // ファイルを通すようにしてから押すと、ページごと読み直してグループ画面が出る
      await p.unroute(blocked);
      const beforeClick = loads;
      await button.click();
      await p.waitForLoadState("load");
      await p.getByTestId("recent-activity").waitFor({ timeout: 15000 }).catch(() => {});
      const recovered = await p.getByTestId("recent-activity").isVisible().catch(() => false);
      seen.push(`押した後の読み込み=${loads - beforeClick}回 / 画面=${recovered}`);
      if (loads - beforeClick < 1) bad.push("「再読み込み」でページを読み直していない");
      if (!recovered) bad.push("読み直したあとにグループ画面が出ない");
    }
    rows.push({
      id: "B161",
      item: "画面の部品のファイルを読み込めなかったときは、自動で1回だけ読み直し、それでもだめなら「再読み込み」のボタンでページごと読み直せる",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B161", item: "部品のファイルを読み込めなかったときの立て直し", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    await ctx.close();
  }
}

// グループ画面の「メモ」（付箋。2026-12-19）。スマホ幅で「@」を打つと候補が出て、選ぶと宛先になる。
// 書き換えでは「@名前」の形で戻り、剥がすは確かめの箱を通す。PC 幅では右の列（ようす）の先頭に出る。
// 宛先の人が開くと枠が出て、「確認した」で消える（B163）。後片付けも画面か API で剥がす
if (block()) {
  const p = await context.newPage();
  const problems = [];
  watchPageErrors(p, problems);
  const bad = [];
  const seen = [];
  const notes = p.getByTestId("group-note");
  try {
    await gotoSettled(p, `${BASE}/groups/${ids.groupId}`);
    const section = p.getByTestId("group-notes");
    await section.getByRole("button", { name: "メモを貼る" }).click();
    const box = p.locator("#note-editor-text");
    await box.click();
    // 「@」だけ: 自分（管理者ユーザー）以外のメンバーが出る
    await box.pressSequentially("@");
    const cand = p.getByTestId("note-mention-candidates").getByRole("button");
    await cand.first().waitFor({ timeout: 5000 }).catch(() => {});
    const allCand = await cand.allInnerTexts().catch(() => []);
    // 「@一」: 名前の頭で絞り込む
    await box.pressSequentially("一");
    await p.waitForTimeout(200);
    const candTexts = await cand.allInnerTexts().catch(() => []);
    seen.push(`候補（@）=${JSON.stringify(allCand)} 候補（@一）=${JSON.stringify(candTexts)}`);
    if (!allCand.includes("@一般メンバー")) bad.push("「@」でメンバーが候補に出ていない");
    if (allCand.includes("@管理者ユーザー")) bad.push("自分が宛先の候補に出ている");
    if (!(candTexts.length === 1 && candTexts[0] === "@一般メンバー")) bad.push("「@一」で一般メンバーだけに絞り込まれていない");
    await cand.first().click();
    await box.pressSequentially("B162の付箋");
    const typed = await box.inputValue();
    seen.push(`入力=${JSON.stringify(typed)}`);
    if (typed !== "@一般メンバー B162の付箋") bad.push("候補を選んだ後の入力欄が「@一般メンバー B162の付箋」になっていない");
    await p.getByTestId("note-editor").getByRole("button", { name: "貼る" }).click();
    const mine = notes.filter({ hasText: "B162の付箋" });
    await mine.first().waitFor({ timeout: 15000 }).catch(() => {});
    const mention = await mine.first().getByTestId("note-mention").innerText().catch(() => "");
    seen.push(`宛先の表示=${mention}`);
    if (mention !== "@一般メンバー") bad.push("貼った付箋に「@一般メンバー」が宛先として出ていない");
    const stored = await p.evaluate(async (g) => (await (await fetch(`/groups/${g}`)).text()).includes("B162の付箋"), ids.groupId);
    if (!stored) bad.push("貼った付箋がサーバーの画面に出ていない");

    // 書き換え: 入力欄には「@名前」の形で戻る
    await mine.first().getByRole("button", { name: "メモを書き換える" }).click();
    const editBox = p.locator("#note-editor-text");
    const before = await editBox.inputValue();
    seen.push(`書き換え前=${JSON.stringify(before)}`);
    if (before !== "@一般メンバー B162の付箋") bad.push("書き換えの入力欄が「@名前」の形で戻っていない");
    await editBox.fill("@一般メンバー B162の付箋（書き換え）");
    await p.getByTestId("note-editor").getByRole("button", { name: "保存" }).click();
    const editedNote = notes.filter({ hasText: "B162の付箋（書き換え）" });
    await editedNote.first().waitFor({ timeout: 15000 }).catch(() => {});
    const meta = await editedNote.first().innerText().catch(() => "");
    if (!meta.includes("（編集済み）")) bad.push("書き換えた付箋に「（編集済み）」が出ていない");
    if ((await editedNote.first().getByTestId("note-mention").count().catch(() => 0)) !== 1) bad.push("書き換えた後に宛先が残っていない");

    // PC 幅: ようす（右の列）の先頭で、最近の動きより上
    await p.setViewportSize({ width: 1280, height: 900 });
    await p.waitForTimeout(300);
    const [nb, ab, rb] = await Promise.all([
      section.boundingBox(),
      p.locator("#group-tab-albums").boundingBox(),
      p.locator("#group-tab-overview").boundingBox(),
    ]);
    seen.push(`PC: メモ x=${Math.round(nb?.x ?? -1)} y=${Math.round(nb?.y ?? -1)} / アルバム x=${Math.round(ab?.x ?? -1)} / ようす y=${Math.round(rb?.y ?? -1)}`);
    if (!nb || !ab || !rb || nb.x <= ab.x + ab.width - 1 || Math.abs(nb.y - rb.y) > 2) bad.push("PC 幅でメモが右の列の先頭に出ていない");
    await p.setViewportSize({ width: 390, height: 844 });
    await p.waitForTimeout(300);

    // 剥がす: 確かめの箱を通す
    await editedNote.first().getByRole("button", { name: "メモを剥がす" }).click();
    const dialog = p.getByRole("alertdialog");
    await dialog.waitFor({ timeout: 5000 }).catch(() => {});
    if (!(await dialog.isVisible().catch(() => false))) bad.push("剥がすときに確かめの箱が出ない");
    await dialog.getByRole("button", { name: "剥がす" }).click();
    await notes.filter({ hasText: "B162の付箋" }).first().waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
    if ((await notes.filter({ hasText: "B162の付箋" }).count()) !== 0) bad.push("剥がした付箋が画面に残っている");
    if (problems.length) bad.push(`ページの例外: ${problems.slice(0, 2).join(" / ")}`);
    rows.push({
      id: "B162",
      item: "グループ画面の「メモ」で、「@」から宛先を選んで貼り、書き換え（@名前の形で戻る）・剥がす（確かめの箱）ができ、PC 幅では右の列の先頭に出る",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B162", item: "グループ画面の「メモ」の貼る・書き換え・剥がす", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    await p.close();
  }
}

if (block()) {
  const memberCtx = await browser.newContext();
  await memberCtx.addCookies([
    {
      name: "next-auth.session-token",
      value: await encode({ token: { name: "member", email: "member@example.com", sub: "member@example.com" }, secret: SECRET, maxAge: 3600 }),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    },
  ]);
  const p = await context.newPage();
  const problems = [];
  watchPageErrors(p, problems);
  const bad = [];
  const seen = [];
  let noteId = null;
  try {
    // 一般メンバーが管理者あての付箋を貼る（宛先は <@ID>）
    const res = await memberCtx.request.post(`${BASE}/api/groups/${ids.groupId}/notes`, {
      data: { body: `<@${ids.adminId}> B163の付箋` },
    });
    noteId = (await res.json().catch(() => null))?.note?.id ?? null;
    seen.push(`貼る=${res.status()}`);
    if (res.status() !== 201) bad.push("付箋を貼れていない（確かめになっていない）");
    await gotoSettled(p, `${BASE}/groups/${ids.groupId}`);
    const note = p.getByTestId("group-note").filter({ hasText: "B163の付箋" }).first();
    const ringBefore = await note.getAttribute("data-for-me").catch(() => null);
    const badge = await p.getByTestId("group-notes-unconfirmed").innerText().catch(() => "");
    seen.push(`枠=${ringBefore} 件数=${badge}`);
    if (ringBefore !== "true") bad.push("宛先の人に付箋が目立って出ていない");
    if (!/あなた宛て \d+/.test(badge)) bad.push("見出しに「あなた宛て」の件数が出ていない");
    await note.getByRole("button", { name: "確認した" }).click();
    await p.waitForFunction(
      () => ![...document.querySelectorAll('[data-testid="group-note"]')].some((el) => el.textContent.includes("B163の付箋") && el.getAttribute("data-for-me") === "true"),
      null,
      { timeout: 15000 }
    ).catch(() => {});
    const after = p.getByTestId("group-note").filter({ hasText: "B163の付箋" }).first();
    const ringAfter = await after.getAttribute("data-for-me").catch(() => "error");
    const text = await after.innerText().catch(() => "");
    seen.push(`確認後: 枠=${ringAfter}`);
    if (ringAfter !== null) bad.push("「確認した」を押しても枠が消えない");
    if (!text.includes("管理者ユーザー 確認済み")) bad.push("「管理者ユーザー 確認済み」が出ていない");
    if (problems.length) bad.push(`ページの例外: ${problems.slice(0, 2).join(" / ")}`);
    rows.push({
      id: "B163",
      item: "宛先に入った人がグループ画面を開くと付箋が枠で目立ち、見出しに件数が出て、「確認した」で枠が消えて「〇〇 確認済み」になる",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B163", item: "宛先の付箋の目立たせ方と「確認した」", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    if (noteId) await memberCtx.request.delete(`${BASE}/api/groups/${ids.groupId}/notes/${noteId}`).catch(() => {});
    await p.close();
    await memberCtx.close();
  }
}

// 付箋のゲームの印（2026-12-20）。「#」を打つとゲーム一覧とウィッシュリストの候補が出て、選ぶと「#タイトル」が入る。
// 貼った付箋ではゲーム詳細（提案は提案の詳細）へのリンクになり、押すとその画面へ移る。後片付けは画面で剥がす
if (block()) {
  const p = await context.newPage();
  const problems = [];
  watchPageErrors(p, problems);
  const bad = [];
  const seen = [];
  const groupUrl = `${BASE}/groups/${ids.groupId}`;
  const mine = () => p.getByTestId("group-note").filter({ hasText: "B164の付箋" });
  // ウィッシュリストの提案はこの確認の中で作る（シードの提案は先の確認で採用され、ゲーム一覧へ移っていることがある）
  let proposalId = null;
  try {
    const made = await context.request.post(`${BASE}/api/groups/${ids.groupId}/proposals`, {
      data: { steamAppId: 3164, title: "B164 Theft Proposal" },
    });
    const madeJson = await made.json().catch(() => null);
    proposalId = madeJson?.proposal?.id ?? madeJson?.id ?? null;
    seen.push(`提案=${made.status()}`);
    if (!proposalId) bad.push("ウィッシュリストの提案を作れていない（確かめになっていない）");
    await gotoSettled(p, groupUrl);
    await p.getByTestId("group-notes").getByRole("button", { name: "メモを貼る" }).click();
    const box = p.locator("#note-editor-text");
    await box.click();
    const cand = p.getByTestId("note-game-candidates").getByRole("button");
    // 「#ウィ」: タイトルの途中でも当たる（ゲーム一覧の「ウィッチャー3」）
    await box.pressSequentially("#ウィ");
    await cand.first().waitFor({ timeout: 5000 }).catch(() => {});
    const c1 = await cand.allInnerTexts().catch(() => []);
    if (!c1.includes("#ウィッチャー3")) bad.push("「#ウィ」でゲーム一覧のゲームが候補に出ていない");
    await cand.filter({ hasText: "ウィッチャー3" }).first().click();
    await box.pressSequentially("B164の付箋 #theft");
    await p.waitForTimeout(200);
    const c2 = await cand.allInnerTexts().catch(() => []);
    seen.push(`候補（#ウィ）=${JSON.stringify(c1)} 候補（#theft）=${JSON.stringify(c2)}`);
    if (!c2.includes("#B164 Theft Proposal（ウィッシュ）")) bad.push("「#theft」でウィッシュリストの提案が候補に出ていない（大文字小文字を区別しない途中一致）");
    await cand.filter({ hasText: "B164 Theft Proposal" }).first().click();
    await box.pressSequentially("も");
    const typed = await box.inputValue();
    seen.push(`入力=${JSON.stringify(typed)}`);
    if (typed !== "#ウィッチャー3 B164の付箋 #B164 Theft Proposal も") bad.push("候補を選んだ後の入力欄が「#タイトル」の形になっていない");
    await p.getByTestId("note-editor").getByRole("button", { name: "貼る" }).click();
    await mine().first().waitFor({ timeout: 15000 }).catch(() => {});
    const links = mine().first().getByTestId("note-game");
    const texts = await links.allInnerTexts().catch(() => []);
    const hrefs = await links.evaluateAll((els) => els.map((e) => e.getAttribute("href"))).catch(() => []);
    seen.push(`リンク=${JSON.stringify(texts)} ${JSON.stringify(hrefs)}`);
    if (JSON.stringify(texts) !== JSON.stringify(["#ウィッチャー3", "#B164 Theft Proposal"])) bad.push("付箋の上にゲームが「#タイトル」のリンクとして出ていない");
    if (!(hrefs[0]?.startsWith(`/groups/${ids.groupId}/games/`) && hrefs[1] === `/groups/${ids.groupId}/proposals/${proposalId}`)) {
      bad.push("リンクの行き先がゲーム詳細・提案の詳細になっていない");
    }

    // 書き換え: 入力欄には「#タイトル」の形で戻る
    await mine().first().getByRole("button", { name: "メモを書き換える" }).click();
    const before = await p.locator("#note-editor-text").inputValue();
    seen.push(`書き換え前=${JSON.stringify(before)}`);
    if (before !== "#ウィッチャー3 B164の付箋 #B164 Theft Proposal も") bad.push("書き換えの入力欄が「#タイトル」の形で戻っていない");
    await p.getByTestId("note-editor").getByRole("button", { name: "やめる" }).click();

    // 押すとゲーム詳細へ移る
    await mine().first().getByTestId("note-game").first().click();
    await p.waitForURL(/\/games\//, { timeout: 15000 }).catch(() => {});
    const heading = await p.locator("h1").first().innerText().catch(() => "");
    seen.push(`移動先=${new URL(p.url()).pathname} 見出し=${heading}`);
    if (!/\/groups\/[^/]+\/games\/[^/]+$/.test(new URL(p.url()).pathname) || !heading.includes("ウィッチャー3")) bad.push("リンクを押してもゲーム詳細へ移らない");

    if (problems.length) bad.push(`ページの例外: ${problems.slice(0, 2).join(" / ")}`);
    rows.push({
      id: "B164",
      item: "付箋で「#」からゲーム一覧・ウィッシュリストのゲームを選べ、付箋の上ではゲーム詳細へのリンクになり、書き換えでは「#タイトル」の形で戻る",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B164", item: "付箋のゲームの印", expected: "-", actual: "未確認", ok: false, note: `途中で中断（${seen.join(" ／ ")}）: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    // 後片付け: 画面で剥がす
    await gotoSettled(p, groupUrl).catch(() => {});
    for (let i = 0; i < 3 && (await mine().count().catch(() => 0)) > 0; i++) {
      await mine().first().getByRole("button", { name: "メモを剥がす" }).click().catch(() => {});
      await p.getByRole("alertdialog").getByRole("button", { name: "剥がす" }).click().catch(() => {});
      await mine().first().waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
    }
    if (proposalId) await context.request.delete(`${BASE}/api/groups/${ids.groupId}/proposals/${proposalId}`).catch(() => {});
    await p.close();
  }
}

// B165: 取り消せない操作は、押しただけでは実行されない（2026-12-28。ゲームのゴミ箱だけでなく、メンバー・招待リンク・許可リスト・
// タグ・チャンネル連携も確認なしだった）。7か所それぞれで「押す → 確認が出る・通信は0回 → やめる → 0回 → もう一度押して確定 → 狙った宛先に1回」。
// **DELETE は手前で止めて偽の応答を返す**（seed のメンバーや許可リストを本当に消すと後のテストが壊れる。消す処理そのものは flows が見ている）
if (block()) {
  const bad = [];
  const seen = [];
  const page = await context.newPage();
  const made = [];
  const deletes = [];
  try {
    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
    const post = async (url, data) => {
      const res = await context.request.post(`${BASE}${url}`, { data });
      if (!res.ok()) throw new Error(`準備の ${url} が ${res.status()}`);
      return res.json();
    };
    const stamp = Date.now() % 1000000;
    const tag = (await post(`/api/albums/${ids.albumId}/tags`, { tag: `b165tag${stamp}`, guildId: "default" })).tag;
    made.push(`/api/albums/${ids.albumId}/tags/${tag.id}`);
    const mapping = (await post("/api/discord/channel-mappings", { guildId: "900000000000000001", channelId: `9000000000${String(stamp).padStart(8, "0")}`, gameTitle: "B165" })).mapping;
    made.push(`/api/discord/channel-mappings/${mapping.id}`);
    const note = `B165-${stamp}`;
    await post("/api/allowlist", { email: `b165-${stamp}@example.com`, note });
    const entry = (await (await context.request.get(`${BASE}/api/allowlist`)).json()).entries.find((e) => e.note === note);
    made.push(`/api/allowlist/${entry.id}`);
    await post(`/api/groups/${ids.groupId}/invites`, { role: "VIEWER", expiresInHours: 24, maxUses: 1 });
    const game = (await (await context.request.get(`${BASE}/api/groups/${ids.groupId}/games`)).json()).games.find((g) => g.id === ids.gameId);

    await page.route("**/api/**", (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      deletes.push(new URL(route.request().url()).pathname);
      return route.fulfill({ json: { ok: true } });
    });
    const group = `/groups/${ids.groupId}`;
    const memberRow = () => page.locator("li", { hasText: "一般メンバー" }).getByRole("button", { name: "削除", exact: true });
    const openMembers = () => page.getByRole("button", { name: "メンバー", exact: true }).click();
    const cases = [
      { name: "ゲーム", url: `${group}?tab=games`, button: () => page.getByTestId("game-card").filter({ has: page.locator(`a[href="${group}/games/${ids.gameId}"]`) }).getByRole("button", { name: "削除", exact: true }),
        prepare: () => page.getByRole("button", { name: "すべて", exact: true }).click(), text: game.title, ok: "リストから外す", target: `/api/groups/${ids.groupId}/games/${ids.gameId}` },
      { name: "グループのメンバー", url: group, prepare: openMembers, button: memberRow, text: "一般メンバー", ok: "外す", target: `/api/groups/${ids.groupId}/members/${ids.memberId}` },
      { name: "アルバムのメンバー", url: `/albums/${ids.albumId}`, prepare: openMembers, button: memberRow, text: "一般メンバー", ok: "外す", target: `/api/albums/${ids.albumId}/members/${ids.memberId}` },
      { name: "招待リンク", url: group, prepare: openMembers, button: () => page.getByRole("button", { name: "このリンクを取り消す" }).first(), text: "元に戻せません", ok: "取り消す", target: `/api/groups/${ids.groupId}/invites/` },
      { name: "許可リスト", url: "/settings/allowlist", button: () => page.locator("li", { hasText: note }).getByRole("button", { name: "許可リストから外す" }), text: note, ok: "外す", target: `/api/allowlist/${entry.id}` },
      { name: "タグ", url: `/albums/${ids.albumId}`, button: () => page.getByRole("button", { name: `${tag.tag}を削除` }), text: `#${tag.tag}`, ok: "外す", target: `/api/albums/${ids.albumId}/tags/${tag.id}` },
      { name: "チャンネル連携", url: "/settings/channel-mapping", button: () => page.locator("li", { hasText: mapping.channelId }).getByRole("button", { name: "削除", exact: true }), text: mapping.channelId, ok: "外す", target: `/api/discord/channel-mappings/${mapping.id}` },
    ];
    for (const c of cases) {
      deletes.length = 0;
      const dialog = page.getByRole("alertdialog");
      try {
        await gotoSettled(page, `${BASE}${c.url}`);
        await c.prepare?.();
        await c.button().click({ timeout: 10000 });
        await dialog.waitFor({ timeout: 5000 });
        if (!((await dialog.textContent()) ?? "").includes(c.text)) bad.push(`${c.name}: 確認に「${c.text}」が出ていない`);
        await dialog.getByRole("button", { name: "やめる", exact: true }).click();
        await dialog.waitFor({ state: "detached", timeout: 5000 });
        await page.waitForTimeout(200);
        if (deletes.length) bad.push(`${c.name}: 確定する前に送っている`);
        await c.button().click();
        await dialog.getByRole("button", { name: c.ok, exact: true }).click();
        await dialog.waitFor({ state: "detached", timeout: 5000 });
        await page.waitForTimeout(200);
        if (deletes.length !== 1 || !deletes[0].startsWith(c.target)) bad.push(`${c.name}: 確定で送った先が ${JSON.stringify(deletes)}`);
        seen.push(c.name);
      } catch (e) {
        bad.push(`${c.name}: ${deletes.length ? "確認なしで送った" : "中断"}（${String(e.message ?? e).split("\n")[0].slice(0, 80)}）`);
      }
    }
    rows.push({
      id: "B165",
      item: "取り消せない操作（ゲーム・グループとアルバムのメンバー・招待リンク・許可リスト・タグ・チャンネル連携）は、押すと確認が出て、「やめる」では何も送らず、確定で狙った宛先に1回だけ送る",
      expected: "崩れ 0件（7か所）",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join("・")}）`,
      ok: bad.length === 0 && seen.length === 7,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B165", item: "取り消せない操作の確認", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    // context.request は page.route を通らないので、ここは本当に消える
    for (const url of made) await context.request.delete(`${BASE}${url}`).catch(() => {});
    const invites = await context.request.get(`${BASE}/api/groups/${ids.groupId}/invites`).then((r) => r.json()).catch(() => null);
    const mine = (invites?.invites ?? []).find((i) => i.id !== ids.inviteId && !i.revokedAt && i.usedCount === 0 && i.maxUses === 1 && Date.now() - new Date(i.createdAt).getTime() < 120000);
    if (mine) await context.request.delete(`${BASE}/api/groups/${ids.groupId}/invites/${mine.id}`).catch(() => {});
    await page.close();
  }
}

// B166: 押している間の見た目と、カーソルを乗せたときの枠（2026-12-28）。
// 押下はマウスを押したまま実際の計算値を測る（共通のボタンは縮んで薄くなる・それ以外のボタンとリンクは薄くなる・押せないボタンは変わらない）。
// 枠は、枠線の無いカードに hover:border-… と書いてあって何も出ていなかった。色のついた影（ring）が本当に付くかを見る
// B167: 失敗の理由に英語が出ない。403・401・圏外で、次にどうするかの文が出る
if (block()) {
  const bad = [];
  const seen = [];
  let videoId = null;
  const page = await browser.newContext({ viewport: { width: 1280, height: 900 }, storageState: await context.storageState() }).then((c) => c.newPage());
  const look = (loc) => loc.evaluate((el) => {
    const s = getComputedStyle(el);
    return { opacity: Number(s.opacity), scale: new DOMMatrix(s.transform).a, shadow: s.boxShadow };
  });
  /** 押したまま測って、要素の外で離す（クリックにしない） */
  const press = async (loc) => {
    await loc.scrollIntoViewIfNeeded();
    await loc.hover({ force: true });
    await page.mouse.down();
    await page.waitForTimeout(250);
    const r = await look(loc);
    await page.mouse.move(1, 1);
    await page.mouse.up();
    return r;
  };
  try {
    await gotoSettled(page, `${BASE}/groups/${ids.groupId}`);
    const shared = await press(page.getByRole("button", { name: "メンバー", exact: true }));
    if (!(shared.opacity < 0.9 && shared.scale < 0.99)) bad.push(`共通のボタンを押しても変わらない ${JSON.stringify(shared)}`);
    const plain = await press(page.getByRole("button", { name: "アルバム", exact: true }).first());
    if (!(plain.opacity < 0.9)) bad.push(`見出しのボタンを押しても変わらない ${JSON.stringify(plain)}`);
    // 一覧が空のときは、空の表示の中にも同じ名前のボタンが出る
    await page.getByRole("button", { name: "ゲームを追加" }).first().click();
    const off = await press(page.getByRole("button", { name: "検索", exact: true }));
    if (!(off.opacity === 0.5 && off.scale === 1)) bad.push(`押せないボタンが反応している ${JSON.stringify(off)}`);
    seen.push(`共通=${shared.opacity}/${shared.scale.toFixed(2)} 見出し=${plain.opacity} 押せない=${off.opacity}/${off.scale}`);

    const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().split(/\s+/).join(", "));
    for (const [name, url, find] of [
      ["ホームのグループ", "/", () => page.locator(`main a.rounded-xl[href="/groups/${ids.groupId}"]`)],
      ["グループ一覧", "/groups", () => page.locator(`main a.rounded-xl[href="/groups/${ids.groupId}"]`)],
      ["アルバムのカード", "/albums", () => page.locator("main .group.rounded-xl").first()],
      ["ゲームのカード", `/groups/${ids.groupId}`, () => page.getByTestId("game-card").first()],
    ]) {
      await gotoSettled(page, `${BASE}${url}`);
      if (name === "ゲームのカード") await page.getByRole("button", { name: "すべて", exact: true }).click();
      const el = find();
      await el.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      const ring = (s) => s.includes(`rgb(${accent}) 0px 0px 0px 1px`);
      const before = ring((await look(el)).shadow);
      await el.hover();
      await page.waitForTimeout(250);
      const after = ring((await look(el)).shadow);
      if (before || !after) bad.push(`${name}: 枠が 乗せる前=${before} 乗せた後=${after}`);
    }
    const linkPress = await press(page.locator(`main a[href="/groups/${ids.groupId}/games/${ids.gameId}"]`).first());
    if (!(linkPress.opacity < 0.9)) bad.push(`カードのリンクを押しても変わらない ${JSON.stringify(linkPress)}`);

    // 動画の長さの札（青地の文字）。seed の動画は前のスイートが消していることがあるので自分で作る
    const made = await context.request.post(`${BASE}/api/photos`, {
      data: { contentType: "video/mp4", mediaUrl: "http://127.0.0.1:9100/gh-local/photos/b166.mp4", thumbnailUrl: "http://127.0.0.1:9100/gh-local/photos/b166.png", sizeBytes: 1000, durationSeconds: 83, albumId: ids.albumId },
    });
    if (!made.ok()) throw new Error(`動画を作れなかった（${made.status()}）`);
    videoId = (await made.json()).photo.id;
    await gotoSettled(page, `${BASE}/albums/${ids.albumId}`);
    const ratio = await page.locator("main span.bg-accent", { hasText: /^\s*83s$/ }).first().evaluate((el) => {
      const lum = (c) => c.match(/[\d.]+/g).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const s = getComputedStyle(el);
      const [a, b] = [lum(s.color), lum(s.backgroundColor)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    });
    seen.push(`動画の長さ=${ratio.toFixed(1)}:1`);
    if (ratio < 4.5) bad.push(`動画の長さの札が ${ratio.toFixed(1)}:1`);
    rows.push({
      id: "B166",
      item: "押している間はボタン・リンクの見た目が変わり（押せないボタンは変わらない）、カードにカーソルを乗せるとテーマの色の枠が出て、動画の長さの札は4.5:1以上",
      expected: "崩れ 0件",
      actual: `${bad.length ? bad.join(" / ") : "崩れなし"}（${seen.join(" ／ ")}）`,
      ok: bad.length === 0,
      note: "",
    });
  } catch (e) {
    rows.push({ id: "B166", item: "押している間の見た目とカードの枠", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    if (videoId) await context.request.delete(`${BASE}/api/photos/${videoId}`).catch(() => {});
  }

  const wrong = [];
  const shown = [];
  try {
    await gotoSettled(page, `${BASE}/settings/allowlist`);
    let mode = 403;
    await page.route("**/api/allowlist", (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (mode === 0) return route.abort("internetdisconnected");
      return route.fulfill({ status: mode, json: { error: mode === 401 ? "unauthorized" : mode === 403 ? "forbidden" : { fieldErrors: {} } } });
    });
    for (const [m, want] of [[403, "この操作をする権限がありません"], [401, "ログインが切れています"], [0, "通信できませんでした"], [400, "追加に失敗しました"]]) {
      mode = m;
      await page.getByPlaceholder("friend@example.com").fill("b167@example.com");
      await page.getByRole("button", { name: "許可リストに追加" }).click();
      await page.waitForFunction((w) => document.querySelector("p.text-danger")?.textContent?.includes(w), want, { timeout: 5000 }).catch(() => {});
      const text = (await page.locator("p.text-danger").first().textContent({ timeout: 2000 }).catch(() => "")) ?? "";
      shown.push(`${m || "圏外"}=${text}`);
      if (!text.includes(want) || /[a-z]{4,}|\[object/i.test(text)) wrong.push(`${m || "圏外"}: 「${text}」`);
    }
    rows.push({ id: "B167", item: "操作に失敗したとき、権限なし・ログイン切れ・圏外・入力の誤りのどれでも、英語ではなく日本語の理由が出る", expected: "崩れ 0件", actual: wrong.length ? wrong.join(" / ") : `崩れなし（${shown.join(" ／ ")}）`, ok: wrong.length === 0, note: "" });
  } catch (e) {
    rows.push({ id: "B167", item: "失敗の理由の文", expected: "-", actual: "未確認", ok: false, note: `途中で中断: ${String(e.message ?? e).slice(0, 120)}` });
  } finally {
    await page.context().close();
  }
}

await browser.close();
block.done();
if (FILTERED) {
  // 一部だけの結果で全件の表を作り直さない（_only.mjs）
  const failed = rows.filter((r) => !r.ok);
  console.log(`\n[browser] 絞り込み: ${rows.length} 件 / NG ${failed.length} 件（results/browser.json は書かない）`);
  console.table(failed);
  process.exitCode = failed.length > 0 || rows.length === 0 ? 1 : 0;
} else {
  // **スタックは表に入らないので別ファイルに残す。** 間欠的に出る例外は、
  // 次に出たときの材料が無いと追えない（`_pageerrors.mjs` のコメント参照）
  writePageErrors("browser");
  // CI で分けて流したときは、その分だけの結果になる（成果物が分かれているので混ざらない）
  const summary = writeResults("browser", SHARD ? `B: 実ブラウザでの描画（${SHARD.index + 1}/${SHARD.total}）` : "B: 実ブラウザでの描画", rows);
  console.table(rows.filter((r) => !r.ok));
  // 分けて流したのに1件も無いのは、振り分けがずれている（「0件・NG 0」で通さない）
  process.exitCode = summary.failed > 0 || (SHARD && rows.length === 0) ? 1 : 0;
}
