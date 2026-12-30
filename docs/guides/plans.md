> [!WARNING]
> Archived v3 documentation — this feature was removed in Rialto v4. See [README.md](../../README.md) for current v4 documentation.

# プランと利用枠

アクセストークンは **プラン** に載せられる（Access tokens → Plans、トークンの詳細ページか発行ダイアログで選ぶ）。
プランが決めるのは 2 つ。

- 使えるモデル（`models`）と、モデルを書かなかったリクエストの送り先（`defaultModel`）。載っていないモデルを
  名指したリクエストは 403 で拒否する（下の「モデルの検査」）。
- 利用金額の上限。**5 時間の枠**と **7 日の枠**それぞれに **金額（USD）** の上限を設定できる。
  空欄（`null`）の枠は無制限。リクエスト数は利用実績として集計する。

プランなしのトークンは無制限。プランは参照でトークンに値をコピーしないので、プランの編集は載っているすべての
トークンに次のリクエストから効く。

## 枠の動き

Claude / Codex のサブスクリプションの枠と同じ形で、スライディングウィンドウではない。

- トークンと枠の長さ（`5h` / `7d`）ごとに 1 行（`AccessTokenUsageWindow`）。`startedAt`・`requests`・`costUsd` を持つ。
- 開いている枠が無いときの最初のリクエストで枠が始まる（`startedAt` = そのリクエストの時刻）。
- `startedAt` + 長さを過ぎると、その枠は終わり。次のリクエストで新しい枠が始まり、回数と金額は 0 から数え直す。
  終わった枠の行は消さずに残り、次の受け付けで上書きされる。使用量としては読まれない。
- 数えるのは上限を 1 つ以上持つプランのトークンだけ。上限の無いトークンには行を作らない。

## 受け付けと拒否

`/v1/*` のゲート（`src/api/api-key-auth.ts`）と Codex MCP の `chargeCall`（`src/api/codex-mcp/tool-context.ts`）が、
補完を受け付ける前に `admitRequest`（`src/services/usage-window-service.ts`）を呼ぶ。

- 開いている枠で `costUsd >= 金額上限` なら拒否。面のエラー封筒で 429、
  `Retry-After` はリセットまでの秒数、メッセージは枠・リセット時刻（ISO）を名指す。
  両方の枠が埋まっているときは、遅い方のリセットを返す。
- 受け付けたら両方の枠に 1 回数える（無ければ開き、終わっていれば始め直す）。拒否は数えない。
- 台帳に書けないときは通さず 503（上限が唯一の歯止めなので、台帳の障害を上限の解除にしない）。
- `/v1/models`・`count_tokens`・`/v1/audio/*` は数えない。

同時実行: 受け付けはトークンごとの `pg_advisory_xact_lock` の中で「読む → 判定 → upsert」を 1 トランザクションで行う。
枠がまだ無いときやリセットの瞬間も、複数のリクエストが同じ枠を開き直して利用実績を上書きすることを防ぐ。
金額加算と単体リセットも同じロックを取り、全体リセットは全トークンの更新と排他にする。時刻はロック取得後に読む。

## モデルの検査

利用枠の受け付けの後、`buildRoutePlan`（`src/api/v1/route-plan.ts`）が `decidePlanModel`
（`src/services/plan-model.ts`）でリクエストのモデルを Plan と突き合わせる。

- 載っているモデルを名指す（`provider,model`、または載っているモデルがちょうど 1 つの素の名前）と、そのまま通る。
  素の名前を複数のプロバイダが持つときは、Plan が載せるプロバイダに限って Providers → Priorities の順で選ぶ。
- モデルを書かなければ `defaultModel` になる。
- 載っていないモデルは **403**。面のエラー封筒（Anthropic / OpenAI は `permission_error`、Gemini は
  `PERMISSION_DENIED`）で、メッセージに拒否したモデルと許可リストが入る。`defaultModel` へは振り替えない
  （v2 では振り替えていた。[migration-v3.md](./migration-v3.md) §9）。載っている名前でもプロバイダ接頭辞が違えば拒否する。
- 受け付けは検査より前に走るので、403 で拒否されたリクエストも利用枠の 1 回に数える。
- `/v1/images/generations` と `/codex` の `generate_image` も同じ検査を通る。Plan の無いトークンは検査しない。

## 金額

金額はリクエストが終わってからしか分からないので、使用量を記録するところで足す。

- 補完: `src/api/v1/route.ts` の `recordUsage`（Codex MCP の `ask` もここを通る）。
- 画像: `src/api/v1/images.ts` の `recordImageUsage`（Codex MCP の `generate_image` もここ）。

どちらも `recordCallSpend` が、トークンの Cost 列と同じ `buildPriceMap` / `computeCosts` で価格を付け、その時点で
開いている枠の `costUsd` に足す。`CAPTURE_REQUESTS=false` でも足す（キャプチャを切ると金額上限も切れる、にはしない）。
サブスクリプション経由の呼び出しも、同じモデル名の API 価格で金額を付けて加算する。API キーで呼んだ場合と同じ
金額になるようにするためで、実際の請求額ではない。どの API プロバイダーにも価格の無いモデルだけは、回数だけ増え、
金額は増えない。

上限をまたぐリクエストは最後まで返り、その次のリクエストが拒否される。
実行中のリクエストの金額は予約しないため、同時に受け付けた複数の呼び出しで上限を超えることはある。
リセット前に受け付けても、完了時に新しい枠が開いていればそこへ加算する。受付時の枠への帰属ではない。

## リセット

- トークン 1 本: `POST /api/access-tokens/{id}/usage-windows/reset`。トークンの詳細ページ、「利用枠」の下の「利用量をリセット」（枠が始まっていなければ出ない）。
- 全トークン: `POST /api/access-tokens/usage-windows/reset`。Access tokens 一覧の表の下の「全員の利用量をリセット」。

どちらも枠の行を消すだけで、プランは変わらない。次のリクエストで新しい枠が始まる。
現在の値は `GET /api/access-tokens/{id}/usage-windows` と、Codex MCP の `status` ツールの `yourToken.windows` で読める。

## 旧日次上限からの移行

日次上限は固定 5 時間・7 日の上限に置き換え、値は引き継がない（同等に換算できないため）。
`20260929023739_plan_usage_windows` を当てると、日次上限を設定していたプランは上限なしになる。上限が必要なプランは、
デプロイ後に 5 時間・7 日の金額上限を設定する。
旧 App Attest の端末登録は削除されるが、発行済みアクセストークンは残る。不要なものは Access tokens から失効させる。

`20261217000000_remove_plan_request_limits` でリクエスト数の上限設定を削除する。既存の金額上限と利用実績は引き継ぐ。
