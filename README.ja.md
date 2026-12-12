# Jev Browser

**Jevの並列な意味判断、Playwrightの決定的な実行、検証根拠の明示を1つの共通コアで扱います。CLI・MCP・TypeScript SDKを提供します。**

Playwright MCP／CLIのブラウザー操作と、Stagehand型の自然言語操作・構造化抽出・エージェント処理を、1つの実装で扱います。ネイティブ操作とassertionにAIキーは不要です。自然言語操作は既定では公式TypeSafe SDK経由でhosted Jevを使い、`baseURL` / `JEV_BASE_URL`で互換System Oneエンドポイントも指定できます。カスタムエンドポイントではJev APIキーは不要で、hosted用のキーも送信されません。判断バックエンドは渡された候補を選ぶだけで、実行可能なJavaScriptやセレクターは生成しません。本プロジェクトはApache-2.0ライセンスです（hostedサービスおよびモデル重みは含みません）。

[English](README.md) · [移行ガイド](docs/migration.md) · [API](docs/api.md) · [Semantic verification](docs/semantic-verification.md) · [Security](SECURITY.md) · [Verification](docs/verification.md)

完全なAPI・コマンド互換ではありません。移行時には[対応表](docs/migration.md)に従って設定・呼び出しを置き換えてください。

## 導入

Node.js 22.15以上。[GitHub Releases](https://github.com/polku-learning/jev-browser/releases)のtarballをプロジェクトへインストールします。

```sh
npm install --save-dev ./tontoko-jev-browser-0.19.0.tgz
npx jev-browser install chromium
npx jev-browser open https://example.com --session work
npx jev-browser snapshot --session work
npx jev-browser close --session work
```

ソースからビルドする場合:

```sh
git clone https://github.com/polku-learning/jev-browser.git
cd jev-browser
npm ci
npx playwright install chromium
npm run build
node dist/cli.js --help
```

`playwright-core`（`>=1.62.0 <2`）と`zod`（`^4.2.0`）はpeer dependencyで、プロジェクト側のものを共有します。npm 7以降とpnpmは不足したpeerを自動で導入します。Yarn Berryでは`yarn add -D ./tontoko-jev-browser-<version>.tgz playwright-core zod`のように明示的に追加してください。1.62未満の`playwright-core`は`CONFIG`エラーになります。

`open`で作成した名前付きセッションは、別々のCLI呼び出しでもブラウザー状態を維持します。全コマンドは`--args JSON`で呼び出せ、`--args -`で標準入力から引数を読み込めます。標準入力を開いたまま使うツール向けにはJSONLパイプの`session`コマンドもあります。結果はすべてJSONで、エラーは`{"ok":false,"error":{"code":"…","message":"…","retryable":false}}`です（[エラーコード](docs/api.md#errors-and-automation)）。終了コードは成功が`0`、エラー・assertion失敗が`1`、停止・未検証エージェント／監査失敗／未処理ダイアログが`2`、自己修復実行（`strictHeal`）が`3`です。MCPでは同じ操作を`browser_click`、`browser_type`、`browser_assert`などのツールとして公開します。

CLIとMCPサーバーでは、`--viewport 390x844`、`--reduced-motion`、`--color-scheme dark`、`--locale ja-JP`でPlaywrightのcontext設定を指定できます。device設定などは`--options-file FILE`のJSON（`launchOptions`、`contextOptions`、`cdpEndpoint`、`cdpHeaders`など`JevBrowser.launch()`の起動設定）で渡し、明示したフラグが優先されます。`cdpHeaders`はCDP/WebSocket接続時の追加HTTPヘッダ（例: Cloudflare Browser Runの`Authorization`）で、画面証跡では伏せ字になり、セッションの起動オプションハッシュには入りません。MCPの並列ツール呼び出しは`BUSY`にせず、到着順に1つずつ実行します。cookie・storage、route、trace、ページ内評価のツールは`--caps storage,network,trace,evaluate`（必要なものだけ）で有効にし、無効なツールはMCPの一覧に出ません。アップロードは`--file-root DIR`で指定したディレクトリからだけ読み込みます（`--file-root .`で作業ディレクトリ）。

tarball をインストールしたら、MCP クライアントを次のように設定します:

```json
{
  "mcpServers": {
    "jev-browser": {
      "command": "node",
      "args": ["/absolute/project/node_modules/@tontoko/jev-browser/dist/mcp-stdio.js"],
      "env": { "JEV_API_KEY": "YOUR_KEY" }
    }
  }
}
```

プログラムからMCPサーバーを組み込む場合は、`@tontoko/jev-browser/mcp`から`createMcpServer`と`ToolProfile`（`'full' | 'compact' | 'minimal'`）をインポートします:

```ts
import { createMcpServer, type ToolProfile } from '@tontoko/jev-browser/mcp';

const toolProfile: ToolProfile = 'compact';
const server = createMcpServer(browser, { capabilities: ['storage'], toolProfile });
```

## 既存のPlaywright Locatorをそのまま使う

```ts
import { JevBrowser } from '@tontoko/jev-browser';
import { semanticMatchers } from '@tontoko/jev-browser/playwright';
import { expect as baseExpect } from '@playwright/test';

const browser = new JevBrowser({ page });
const expect = baseExpect.extend(semanticMatchers(browser));
await expect(page.getByTestId('plan')).toSemanticallyMatch(
  'Professional annual subscription', { minConfidence: 0.8 },
);
```

SDKの`assertSemantic`には`actual: { locator, property: 'text' }`を直接渡せます。`value`、`checked`、明示した`attribute`も対応します。完全一致ならモデル設定もAPIキーも不要です。`.not`で不確定な結果を成功へ反転させません。

`compareSemantic`は取得した証拠の比較、`assertSemantic`は返却前に証拠を読み直す現在状態の検証です。推論中に対象が変わった場合は、古い証拠でpassせず`inconclusive`にします。同じ証拠で都合のよい回答が出るまで再判定はしません。例外の`error.semantic`には期待値、全結果、sourceと比較の各閾値が残り、CLI・MCP・名前付きセッションでも保持されます。

SDKの`locateSemanticBatch`／`compareSemanticBatch`／`assertSemanticBatch`、CLIの`semantic_*_batch`、対応するMCPツールは同じコアです。独立した質問をまとめ、候補説明の重複を減らします。複数対象を一回で発見し、有効なrefを追加の推論なしでネイティブ操作へ使えます。詳細は[semantic verification](docs/semantic-verification.md)に記載しています。

## 一度の依頼で、入力から保存・結果確認まで

```ts
const result = await browser.run(
  '顧客の新規追加フォームを開き、渡した情報を入力して保存する。マーケティングメールは送らない。',
  { values: {
      customer: { name: '検証用の顧客', email: 'customer@example.invalid' },
      account: { plan: 'Professional annual', region: 'Japan' },
  } },
);
```

フォームの入口、項目の対応、入力順序、画面変化の待機、通常の保存確認をコアが担当します。同じ画面から答えられる質問はJevへまとめ、書き込みはPlaywrightで直列に実行します。長大なnative selectは全候補を毎回モデルへ送らず、必要なときだけ境界付きで解決します。`aria-controls`／`aria-owns`で所有関係が分かるcomboboxは、開く・絞る・所有popup内の選択・値確認まで同じ実行系で扱います。大きなページでは、全体を無理に詰め込まず意味のあるフォーム／結果領域を選んで追加観測します。CLIの`run`とMCPの`browser_run`にも、同じ`instruction`と入れ子の`values`を渡せます。

保存後の新しいレコードを特定し、入力値と表示値をローカルで照合できた場合は`complete / ui-readback`です。`verification.readback`と`unobserved`で確認範囲を区別します。これは画面上の確認で、全フィールドのDB永続化を保証するものではありません。厳密なテストには共通の`expect`、SDKの`until`、通常のPlaywright assertionを加えられます。

自分で立てる合成HTTPアプリに対して、一度の依頼と実際の保存内容の独立検証まで行う`examples/goal.mjs`を同梱しています。APIキーを環境に設定し、`npm run example:goal`で実行できます。

## 自然言語とSDK

hosted Jevを使う場合は`JEV_API_KEY`を設定します。Jev互換のSystem One endpointを使う場合は`JEV_BASE_URL=http://127.0.0.1:8765`のようにbase URLだけ指定でき、JevのAPIキーは不要です。`JEV_API_KEY`／`TYPESAFE_API_KEY`はhosted Jev（`https://api.typesafe.ai`）にだけ送られ、custom endpointには送られません。endpoint側でキーが必要な場合は`JEV_ENDPOINT_API_KEY`（SDKでは`apiKey`）を指定します。キーはHTTPSかloopbackアドレスにだけ送られ、それ以外は`CONFIG`エラーになります。空のキー変数は未設定として扱います。Cloudflare Workers AIのSystem Oneモデルは直接使えます。`JEV_BASE_URL`にモデルのrun URL（例: `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef-flash`）、`JEV_ENDPOINT_API_KEY`にWorkers AIを使えるCloudflare API tokenを指定すると、判断はそのURLに送られ、答えはv4 envelopeの`result`から読みます。それ以外のendpointは`POST /v1/systemone`で同じ`state/questions -> model/answers/usage`形式を実装する必要があります。APIキーをリポジトリやCLI引数に書き込まないでください。

```ts
const browser = new JevBrowser({ page });
await browser.act('氏名欄にnameを入力', { values: { name: '検証用の顧客' } });
await browser.act('保存ボタンを押す');
await expect(page.getByText('保存済み', { exact: true })).toBeVisible();
```

借りた`Page`はSDKの`close()`で閉じません。既存のPlaywright Test、fixture、locator、アプリ固有のassertionと併用できます。SDKはPlaywright Testを読み込まないため、プロジェクトの`@playwright/test`が同梱のPlaywrightと別のバージョンでも使えます。借りた`Page`では、Jevの操作中に開いたダイアログだけを保留して`handle_dialog`へ渡します。それ以外の`page.click()`などで開いたダイアログは、Playwright既定どおり自動で閉じられます。ファイル選択ダイアログ(file chooser)も同じ扱いです。操作の合間に開いたダイアログやファイル選択も保留するには`captureDialogs: true`を指定します。`JevBrowser.launch()`、CLI、MCPは既定で保留します。

### 意味的な検索とconfidence付きassertion

文字列やDOM状態を決定的に比較できる場合は、通常のPlaywright/native assertionを優先します。表現が違っても同じ意味かを判定したい場合だけ、semantic verificationを明示的に使えます。

```ts
const target = await browser.locateSemantic('現在の契約を管理するボタン');
await browser.native({ command: 'click', ref: target.ref });

const result = await browser.compareSemantic({
  actual: { description: '現在の契約プラン' },
  expected: 'Professional annual subscription',
  minConfidence: 0.8,
});

await browser.assertSemantic({
  actual: { description: '請求状態' },
  expected: '支払い済み',
  minConfidence: 0.9,
});
```

semantic比較は、実際に選ばれたDOM上の`evidence`、`passed | failed | inconclusive`、比較の`confidence`、別個の`sourceConfidence`、2つの閾値を返します。`minConfidence`の既定値は`0.8`、`minSourceConfidence`は指定しなければその`minConfidence`と同じ値です。source選択と意味比較のscore分布が違う場合だけ、source側を個別に調整できます。**confidenceは正解確率ではなくJevのdecision scoreです。** 閾値未満や証拠不足はpassになりません。source自体が閾値未満なら、結論がpassになり得ないため2回目のsemantic比較を呼びません。groundedなactualとexpectedが決定的に一致する場合も、2回目のsemantic比較を呼ばずローカルで完了します。

複数の独立した比較は`compareSemanticBatch()`でまとめられ、source discoveryとsemantic comparisonをそれぞれdecision frontierとして処理します。結果には`serialDecisionDepth`、token/request数、`providerMs`、`observationMs`、`verificationMs`も含まれます。詳しくは[Semantic verification](docs/semantic-verification.md)を参照してください。

CLIの`semantic_locate` / `semantic_compare` / `semantic_assert`と、MCPの`browser_semantic_*`も同じコアを使います。

### レコード単位で根拠付き構造化抽出

```ts
const result = await browser.extract(
  '未払い請求書をテーブル順に取得する',
  z.object({ invoices: z.array(z.object({ number: z.string(), total: z.number() })) }),
  { recordsScope: 'tbody tr' },
);
// result.data.invoices, result.evidence['invoices.0.total']
```

抽出はZodのスカラー・入れ子オブジェクト・配列に対応し、結果の`data`と元のDOMテキストを示す`evidence`を返します。配列は行・カード単位で根拠を分け、別の行の名前と金額を混ぜないようにします。`recordsScope`で行・カードのスコープを明示でき、未指定時はセマンティックな行・リスト項目・articleを使用します。生成された文章や、存在しない値の補完は行いません。

### 境界付きエージェントと決定的完了判定

```ts
const result = await browser.agent({
  maxSteps: 8,
  until: async page => page.getByText('Saved', { exact: true }).isVisible(),
}).execute({
  instruction: 'Name欄にnameを入力して保存する',
  values: { name: 'Alice' },
});
expect(result.status).toBe('complete');
```

`browser.agent().execute()`は内部で`run()`に委譲します。SDKの`until`が`true`を返すか、指定した`expect`アサーションが通ると、要求入力が揃った時点で呼び出し元検証済みの`complete`になります（両方指定した場合は両方の成立が必要です）。モデル単体の完了判断は`unverified`のままになり、書き込み失敗は自動再試行されません。

## 画面画像を使うエージェント連携

画像を理解するモデルで画面を操作する場合は、独立した`--screen-only`セッションを使えます。共有の`screen`コマンドがviewport画像、座標でのマウス操作、focusへの入力、通常のキー操作、スクロール、履歴移動を提供します。各操作は結果の原画像と時刻を返し、短い連続画像で動きも観察できます。この操作モード自体はJevモデルを呼びません。

セッションのコマンド境界は`screen`と`close`だけに制限され、DOM・ARIA・selector・任意URLへの移動は公開しません。呼び出し元が初期URL・認証・viewportを準備し、モデルには画像と目的を渡します。画像の判断、UX基準、機能結果の検証は呼び出し元が担います。ページが開いた新しいタブを閉じずにそのまま観測対象へ切り替えるには`--screen-follow-popups`（SDKでは`screenFollowPopups`）を指定します。

呼び出し元や判定モデルが画像を扱えない場合は、明示的に有効化する`screen_decide`(MCPでは`browser_screen_decide`、SDKでは`screenDecide`)を使えます。viewportを一度だけ撮影し、`--vision-base-url`と`--vision-model`で指定した画像対応のOpenAI互換Chat Completionsエンドポイントに説明させ、その説明文だけを使ってJevが質問に答えます。画面画像が外部に送られるのはこのコマンドを実行したときだけで、送信先は指定したエンドポイントだけです。Jevには画像を送りません。詳細は[画像理解](docs/image-understanding.md)を参照してください。画像対応の判定モデルで複数項目（デザイントークンや画面上でユーザーが実行できるべき操作など）を1リクエストで一括判定したい場合は、`judge`オプションとともに`screenJudge`を使用します。詳細は[画面判定](docs/screen-judge.md)を参照してください。

SDK・CLI・MCPで同じ操作を利用できます。エージェントからもこの汎用経路を使い、特定ハーネス専用のadapterは提供しません。[画面操作のAPIと制約](docs/screen-review.md)、[削除された`./pi`経路の移行案内](docs/migration.md#removing-the-pi-adapter-0100)を参照してください。

## Cloudflare Workers・Agents: Browser Run

`@tontoko/jev-browser/workers` は Worker・Durable Object・Agent の中で SDK を動かし、バインディング経由で
[Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/) のブラウザを操作します。Worker に
`@cloudflare/playwright`（省略可能な peer dependency）を入れ、`nodejs_compat` を有効にしてください。

```ts
import { launchBrowserRun } from '@tontoko/jev-browser/workers';

const { browser, sessionId } = await launchBrowserRun(env.BROWSER, {
  engine, judge, recording: true, keepAlive: 60_000,
  contextOptions: { viewport: { width: 1440, height: 900 } },
});
try {
  await browser.goto('https://example.com/');
  await browser.run('Open the link to learn more about example domains');
} finally {
  await browser.close();
}
```

自分で `@cloudflare/playwright` から開いた Page は `attachBrowserRunPage(page, options)` でつなげます（ブラウザは呼び出し側のもの）。
`JevBrowser.launch()`・CLI・MCP は引き続き Node と playwright-core が必要です。`@cloudflare/playwright` は AbortSignal の
オプションを持たない古い Playwright が元なので、Browser Run では中断は Jev 自身の期限で抑えます。

## ステートレスなトレースリプレイ（`@tontoko/jev-browser/trace`）

`@tontoko/jev-browser/trace` は、外部のモデル検査器（`statewalk`等）へハード依存せず、プレーンな JSON `Trace`（`{ init, steps: [{ action, kind: "action" | "environment", param? }], fault? }`）を実ブラウザーページ上でリプレイするための専用サブパスです。

```ts
import {
  parseTrace,
  replayTrace,
  diffStates,
  formatTraceFailure,
  ActorSessionPool,
  TraceFaultScope,
} from '@tontoko/jev-browser/trace';
```

主なランタイムエクスポートは、`parseTrace`（JSONトレースの検証・正規化）、`replayTrace`（選定済みトレースの探索後リプレイと決定的オラクル検証）、`ActorSessionPool`（`single` / `shared-context` / `isolated-context` / `fixed` のマルチアクターセッション管理）、`TraceFaultScope` / `createFaultScope`（LIFOのルート・障害クリーンアップ）、および `diffStates` / `formatTraceFailure`（機密伏せ字済みの状態差分診断）です。詳細は [APIリファレンス](docs/api.md#subpath-exports) を参照してください。

## 実行と判定の境界

Jevは観測済みの候補から操作を選び、Playwrightが実行します。存在しないセレクターやJavaScriptをモデルに生成させません。ただし、実在する候補の選び間違いまでなくなるわけではありません。

`run()`は入力の実値、新しい保存結果、呼び出し元の追加条件を区別して結果に残します。モデルが完了と判断しただけなら`unverified`です。保存要求の結果が不明な場合は再送せず、部分実行記録を返します。対応範囲・予算・追加権限が必要な場面は[goal runtime](docs/goal-runtime.md)に記載しています。

複数段階の保存も一回の`run()`で実行し、確認できた段階を`checkpoints`に残します。後段の入力値を最初にまとめて渡せます。入力先の選択と「明示された後段の値か」の判断を同じ並列frontierにまとめ、不要な直列往復を減らします。最終`expect`は途中のcheckpointとは別に検証し、`until`も同時に指定した場合は両方が成立する必要があります。

停止結果や`error.partial`に`continuation.id`があれば、同じcoreの`resume(id, {values: {...}})`、CLIの`resume ID --session work`、MCPの`browser_resume`で続行できます。保存結果が不明なら、再送せず読み取りによる確認を先に行います。既に確認済みの同じ保存はスクロールや再開では再実行可能になりません。再開は同じ実行中のcore・Page・origin・観測scopeに限定し、既存の入力値の変更も拒否します。[詳細と制約](docs/goal-continuation.md)。


ページ本文・リンク・表示された入力値などは機密情報を含む可能性があります。認証済みブラウザーの接続やファイルアクセスを無制限に第三者へ公開しないでください。[SECURITY.md](SECURITY.md)に権限とデータ送信範囲を記載しています。

詳しいAPI、MCP設定、CLI操作例、対応範囲と検証方法は[英語README](README.md)、[APIリファレンス](docs/api.md)、[移行ガイド](docs/migration.md)を参照してください。

## 検証とコントリビュート

```sh
npm run check
npm run check:examples
npm run check:package
# 実プロバイダを使う明示的テスト（合成ページのみ）:
npm run test:live
npm run test:live:semantic
```

既定のテストは実際のブラウザー、決定的な注入選択、ローカル HTTP フィクスチャで実行されます。ライブテストはオプトインであり、本番アカウントに対しては実行しません。詳細は[CONTRIBUTING.md](CONTRIBUTING.md)と[検証記録](docs/verification.md)を参照してください。

## 入力値と選択肢の表記が異なる場合

native selectでは、`run(..., {values:{country:"Japan"}, semanticInputs:{"/country":0.8}})`と指定すると、その値だけをJevへ渡して実際の選択肢（例：`日本` / `JP`）との意味対応を判断します。JSON Pointerでの明示許可が必要で、他の入力値は通常のローカル入力のままです。対応できない値は「未提供」と混同せず、`unresolved-input`と観測した対象を返します。正規化・辞書による意味の代用はしません。[仕様](docs/observed-input-resolution.md)。

## OpenAI 互換モデル・軌道リプレイ・正規化キャッシュ

### OpenAI 互換プロバイダ（DeepSeek / GLM / OpenRouter / ローカル等）

`@typesafe-ai/sdk`（Clef）は任意依存（`optionalDependencies`）です。`provider: 'openai'`（または環境変数 `JEV_PROVIDER=openai` / CLI `--provider openai`）を指定すると、任意の OpenAI 互換 Chat Completions エンドポイントで `JEV_API_KEY` なしに動作します。

```sh
export JEV_PROVIDER=openai
export JEV_OPENAI_BASE_URL=https://api.deepseek.com/v1
export JEV_OPENAI_API_KEY=...
export JEV_OPENAI_MODEL=deepseek-chat
```

`OpenAIDecisionEngine` は候補ごとの `effect_*` 質問を 1 問（`action_effect`）へ自動圧縮し、重複する `state.actions` も除去して入出力トークンを抑えます。`extraBody`（例: `{ thinking: { type: 'disabled' } }`）や `response_format` の HTTP 400 自動フォールバックにも対応します。

### セマンティック軌道リプレイ & 正規化キャッシュ（SQLite WAL / JSON）

```ts
import { JevBrowser, SqliteDecisionCache, CachedDecisionEngine, createDecisionEngine } from '@tontoko/jev-browser';

const engine = new CachedDecisionEngine(
  createDecisionEngine({ provider: 'openai', baseURL: 'https://api.deepseek.com/v1', apiKey: process.env.JEV_OPENAI_API_KEY, model: 'deepseek-chat' }),
  { store: new SqliteDecisionCache('.jev-cache.sqlite') },
);
const browser = new JevBrowser({ page, engine, trajectoryFile: '.jev-trajectories.sqlite' });

// 1回目: LLM で実行しセマンティック locator 軌道を記録
// 2回目以降: 動的ポート・UUID・CSRF・日付が変わっても LLM 0 回で高速リプレイ
// （`expect` / `until` / `expectNetwork` の決定的オラクルが必須。DOM 変化時のみ失敗ステップから自動 LLM フォールバック）
const result = await browser.run('予約日時と生徒名を入力して保存する', {
  values: { date: '2026/12/5', time: '9:05', student: 'Alice' },
  expect: { target: 'h1', property: 'text', expected: 'Saved' }, // または `until` / `expectNetwork`
});
console.log(result.replay, result.timings);
```

`browser.run()` の軌道リプレイは決定的オラクル（`until`、`expect`、または `expectNetwork`）を条件に有効になります。オラクル未指定の呼び出しは決定的検証なしに成功扱いとならないよう常に LLM 実行へフォールバックします。

* CLI / MCP でも `--trajectory-file` / `--decision-cache-file`（環境変数 `JEV_TRAJECTORY_FILE` / `JEV_DECISION_CACHE_FILE`）を指定できます。拡張子が `.sqlite` / `.sqlite3` / `.db` の場合は Node.js 組み込み `node:sqlite`（WAL モード、`SqliteTrajectoryStore` / `SqliteDecisionCache`、`count()` と `prune(maxAgeMs)` 対応）を自動選択するため、並列 Playwright ワーカーでも安全に共有できます。`.json` パスは一時ファイル＋atomic rename で書き込みます。
* 初期値入り `<input type="date">` / `<input type="time">` / `<input type="datetime-local">` はフォーマット正規化と明示クリア＋ネイティブイベント発火で確実に上書きされ、DOM 変化のない同一操作ループは回復ヒント（`stuckAction`）注入後に `maxNoProgressSteps`（既定 3）で早期停止（`reason: 'no-progress'`）します。`RunResult.timings` は `totalMs`、`observationMs`、`providerMs`、`actionMs`、`waitMs`、`replayMs` を報告します。

## 高速 MCP ツール・バッチ実行・ページ診断

- **Adaptive MCP Tool Catalog（`--tool-profile=full|compact|minimal`）**: MCP 起動時のツール定義トークンを約 70〜90% 削減します。`compact` は主要ツール＋`browser_tools` / `browser_query` / `browser_execute` の 13 ツール、`minimal` はゲートウェイ 3 種＋`browser_close` の 4 ツールのみを登録し、全コマンドへオンデマンドでアクセスできます（デフォルトは互換性維持のため `full`）。
- **バッチ実行（`browser_batch_execute`）**: 最大 50 ステップのコマンドを 1 ラウンドトリップで順次実行します。`stopOnFirstError`（デフォルト `true`）による途中停止・継続の切替に対応し、`--caps` 制限も各ステップで厳格に適用します。
- **差分スナップショット・軽量検索・1 コール診断**: `browser_snapshot_diff` で前回スナップショットからの追加・削除・変更のみを取得、`browser_find_elements` でロール/テキスト/タグ/属性フィルタ付きのライブ ref を取得、`browser_diagnose` でフォーム・iframe・モーダル・見出し・コンソールエラー・失敗リクエストを一括診断できます。
- **JPEG `quality` とシークレット自動マスク**: `take_screenshot` の JPEG 出力で `quality`（1〜100）を指定でき、MCP のテキスト／構造化レスポンスでは Bearer トークン・JWT・各種 API キーを自動マスクします。
- **Playwright コード出力・HTML レポート**: `jev-browser export-playwright <trajectory.sqlite|json> [key]` で学習済み軌道から Playwright テストコードを出力でき、`writeRunReport()` で自己完結 HTML レポートを生成できます。
- **超圧縮スナップショット＆本文抽出**: `snapshot` / `snapshot_diff` / `find_elements` に `format: "compact"` を渡すと 1 要素 1 行の `@ref` 形式になりトークンを約 60〜75% 削減できます。記事やドキュメントの本文取得には `browser_read` が使えます。
- **Set-of-Marks ＆ 変化時のみスクショ**: `take_screenshot` の `annotate: true` で要素上に番号バッジ（`[1]`, `[2]`...）を重ねて `annotations` ref マップ付きで撮影でき、`ifChanged: true` で前回と同一画面なら画像バイナリを省略して Vision トークンを 0 に抑えます。
- **高速化・セキュリティガード・WebMCP**: `--block-resources image,font,media` で不要リソースを一括遮断して高速化、`--allowed-domains` で未許可ドメインへの遷移とリダイレクト（リダイレクト先の各ホップも Chromium では検査。firefox/webkit は `--allow-unverified-redirects` を渡さない限りポリシー自体を拒否）を遮断、`--caps webmcp` で `navigator.modelContext` 連携（`browser_webmcp`・`untrusted: true` 明示）を利用できます。

## Autonomous Browser Lab（Three.js / WebGPU・デザイン監査・パフォーマンス実験ループ）

- **Three.js / WebGL / WebGPU ラボ（`--gpu`・`browser_canvas_inspect`・`browser_gpu_info`）**: `--gpu=auto|hardware|swiftshader` で Headless Chromium の WebGL/WebGPU 起動フラグと軽量シェーダー／ドローコール計測フック（`--gpu-inspect`）を自動構成します。`browser_canvas_inspect` で真っ黒／白飛び・静止検知・rAF FPS・GLSL/WGSL シェーダーエラー行抽出に加え、一時的な 0.5x 解像度スケーリングによる **CPU 律速 vs GPU 律速の自動切り分け（`checkBottleneck: true`）** や多角度 Orbit スイープ（`orbitSweep: true`）を実行できます。
- **デザイン監査＆ライブ CSS 仮修正（`browser_design_audit`・`browser_preview_css`）**: 水平はみ出し・文字切れ・要素重なり・WCAG AA コントラスト不足・タップ領域不足・極小フォント・壊れた画像を、計算済みスタイルと React コンポーネント名付きで検出します（`mobile|tablet|desktop` × `light|dark` 一括スイープ対応）。ソース編集前に `browser_preview_css` で CSS 修正案を 50ms で仮適用し、再監査で崩れゼロを確認できます。
- **パフォーマンス＆ベースライン差分（`browser_perf_audit`）**: TTFB / FCP / LCP（犯人要素付き）/ CLS / Long Tasks / rAF FPS・ドロップフレーム / アセット転送内訳 / 4x モバイル CPU スロットリングに加え、前回計測との改善・劣化デルタ（`compareBaseline: true`）を返します。
- **決定論的アーキテクチャ検査（`npm run check:arch`）**: Workers ランタイム境界、`#private` 認証情報保護、モジュール循環依存禁止、全 MCP コマンド定義の完全性をコードで自動検証します。
- **本番 CI 向け安全・品質ゲート**: `strictHeal: true` で自己修復発動時を通常 PASS と分離（`status: "healed"`・CLI 終了コード `3`・Playwright 差分パッチを `replay.heals` と HTML レポートへ出力）。`preset: "mobile-one-hand"`（および `postAuditPreset`）で 390x844 の sticky 遮蔽・44px 未満タップ領域・横スクロール・`prefers-reduced-motion` を一括監査。`perf_audit` で `Server-Timing`・TTFB/LCP・HTTP 4xx/5xx・console error を同時採点し、`--storage-state-ttl-ms` と `--safety-policy-file` で認証セッション TTL 再利用と決済／破壊的 POST・DELETE の機械ブロックを実行できます。Chromium では HTTP リダイレクトの各ホップもブラウザの外へ出る前に検査し（`GET → 302` や `POST → 307` でブロック対象 URL へ向かうリクエストは拒否され `blockedPolicyEvents` に記録されます）。firefox/webkit はホップを止められないため `--allowed-domains` と `--safety-policy-file` の両方を `CONFIG` で拒否し、`--allow-unverified-redirects` を渡した場合にのみ、リダイレクト先を検査せずに追うことを承認して起動します。ページ内スクリプトが開いたポップアップは、2 回目以降のナビゲーションから検査対象になります。詳細は [SECURITY.md](SECURITY.md#network-policies-and-redirect-hops) を参照してください。
