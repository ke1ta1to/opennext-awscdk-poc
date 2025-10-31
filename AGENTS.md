# Repository Guidelines

## プロジェクト構成とモジュール配置
- ルートは `pnpm` ワークスペースとして構成され、`pnpm-workspace.yaml` が `www` と `infra` を管理し、依存パッケージは `pnpm install` で一括取得します。
- `www/` は Next.js 15 App Router ベースのフロントエンドで、ページは `src/app/page.tsx`、レイアウトは `src/app/layout.tsx`、グローバルスタイルは `src/app/globals.css` に配置されます。
- `infra/` は AWS CDK v2 の TypeScript プロジェクトで、エントリは `bin/infra.ts`、スタック定義は `lib/infra-stack.ts`、スナップショット系テストは `test/` 以下に集約します。
- 補助資料や仕様メモは `docs/` にまとめ、生成物 (`.next/`、`cdk.out/` など) は Git 管理対象にしないでください。

## ビルド・テスト・開発コマンド
- ルートで `pnpm install` を実行し、利用する Node バージョンは `pnpm env use --global` で揃えます。
- フロントエンド開発は `pnpm --filter www dev` でポート 3000 を起動し、ビルド確認は `pnpm --filter www build`、静的検証は `pnpm --filter www lint -- --fix` を利用します。
- インフラの型検証は `pnpm --filter infra build`、ユニットテストは `pnpm --filter infra test`、テンプレート確認は `pnpm --filter infra cdk synth` で行います。
- デプロイは `pnpm --filter infra cdk deploy -- --profile <aws-profile>` を推奨し、事前に `cdk bootstrap` を実行して AWS 資格情報を整備します。

## コーディングスタイルと命名規約
- TypeScript は両パッケージとも `strict` 設定で運用するため、型安全な実装と `never` の未使用排除を徹底します。
- React コンポーネントおよび CDK Construct は PascalCase、ヘルパー関数と変数は camelCase、環境変数は `NEXT_PUBLIC_` を接頭し `.env.local` に保持します。
- `www` では ESLint (`eslint.config.mjs` + `eslint-config-next`) に従い、インライン CSS ではなく `globals.css` あるいはコンポーネント単位のスタイルユーティリティを優先します。
- モジュール解決は `@/` エイリアスで `www/src` を指すため、深い相対パスは避け、CDK 側はファイル単位で 1 Construct を基本に保守性を高めます。

## テストガイドライン
- `infra` のユニットテストは Jest + ts-jest を利用し、`*.test.ts` 命名でスタックのリソース特性をアサートします。
- 新規スタックや Construct を追加する際は、`Template.fromStack` を用いたスナップショットテストを追加し、少なくとも主要リソースのプロパティを検証してください。
- フロントエンドにテストを追加する場合は React Testing Library か Playwright を採用し、UI の変更では最低限 `pnpm --filter www lint` を CI で通過させます。

## コミットと Pull Request ガイドライン
- Git 履歴は `feat: ...`, `chore: ...` などの Conventional Commits を採用しているため、`type(scope?): subject` 形式で粒度の揃った履歴を保ちます。
- Pull Request では目的、主要な変更点、動作確認手順、UI 変更時のスクリーンショットやログを記載し、関連 Issue があれば明示的にリンクします。
- インフラ変更を含む場合は影響する AWS リージョンと必要な環境変数を説明し、デプロイ前後のロールバック戦略も簡潔に述べてください。

## セキュリティと設定のヒント
- AWS 認証情報や API キーは `.env.local` や AWS CLI プロファイルに保存し、リポジトリ内へコミットしないでください。
- `bin/infra.ts` の `env` 設定を固定する際は、チームで共有するアカウント ID やリージョンを `.dotenv` ではなく CDK Context や SSM パラメータで参照する方針を取ります。
- Next.js の公開環境では `next.config.ts` に追加した設定を記録し、CDK 側のスタックと同期させることでインフラとアプリのドリフトを防ぎます。
