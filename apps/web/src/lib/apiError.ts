// 操作に失敗したときに画面へ出す文を決める（2026-12-28）。
//
// API は、使う人に見せる理由は日本語の文で、内部向けの理由は "forbidden" や "not found" のような英語で返す。
// 以前は画面が `data?.error ?? "追加に失敗しました"` と書いていて、権限が無いときに「forbidden」、
// 入力の検査で落ちたときに「[object Object]」、電波が切れたときに「Failed to fetch」がそのまま出ていた。
// **日本語の文だけをそのまま出し、それ以外は「何が起きたか・次にどうするか」の文に置き換える。**
//
// 画面の部品で API の失敗を出すときは、応答は `apiErrorMessage()`、catch した例外は `clientErrorMessage()` を通すこと。

const JAPANESE = /[ぁ-んァ-ヶ一-龠]/;

/** 状態コードだけで次の一手が決まるもの。それ以外は null（呼び出し側の「〜に失敗しました」を使う） */
export function statusMessage(status: number): string | null {
  if (status === 401) return "ログインが切れています。ページを開き直して、もう一度ログインしてください。";
  if (status === 403) return "この操作をする権限がありません。グループのオーナーに確認してください。";
  return null;
}

/** API が失敗を返したときの文。data は応答の JSON（読めなければ null） */
export function apiErrorMessage(status: number, data: unknown, fallback: string): string {
  const error = (data as { error?: unknown } | null | undefined)?.error;
  if (typeof error === "string" && JAPANESE.test(error)) return error;
  return statusMessage(status) ?? fallback;
}

// 通信できなかったときに fetch が投げる文。Chrome / Safari（iPhone）/ Firefox で違う
const NETWORK_ERROR = /^(Failed to fetch|Load failed|NetworkError)/;

/** catch した例外から画面に出す文を決める */
export function clientErrorMessage(e: unknown, fallback: string): string {
  if (!(e instanceof Error)) return fallback;
  if (JAPANESE.test(e.message)) return e.message;
  if (NETWORK_ERROR.test(e.message)) return "通信できませんでした。電波の良い場所で、もう一度試してください。";
  return fallback;
}
