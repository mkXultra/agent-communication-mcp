# agent-communication-mcp の公開と復帰

## CI が使えない時の復帰

本人が承認待ちの昇格を却下し、実行中の書き込みが終わったことを確かめる。
Actions の直近の成功した変更の `expected_latest`、Release と npm の表示を照合して、
直前に正常だった公開済みの版を選ぶ。番号順で決めない。
本人の端末で npm にログインし、2段階認証を使って次を実行する。例は 0.12.0 へ戻す場合。

```sh
npm view agent-communication-mcp dist-tags versions --json --prefer-online
npm dist-tag add agent-communication-mcp@0.12.0 latest
npm view agent-communication-mcp dist-tags --json --prefer-online
npx -y agent-communication-mcp@latest --version
```

下の「切り替え後」も必ず行う。復帰に再ビルドや再公開は不要。

## 公開前の確認

- **手元から `--tag latest` を付けて公開しない。** 明示したタグは `publishConfig.tag` に優先する。
  npm が画面に表示するタグと送信するタグは異なる場合がある。結果はレジストリで確認する。
- 承認は本人だけが行う。本人の権限を使える agent にも承認させない。
- 0.12.1 では直接依存を固定する。SDK 1.32.3 は ToolRegistry の型検査で TS2589 となるため、
  利用実績のある 1.17.0 を暫定採用した。1.31.0 以下の high の報告は **1.17.0 も対象**。
  SDK 1 の利用が Server、stdio、型に限られるため HTTP や OAuth などの影響は小さいと判断した。
  間接依存は新規導入時に変わり得る。
- クライアントが 2025-11-25 を要求した時の新規導入の差を本人に示し、承認を得て Release 本文に残す。
  未承認なら公開しない。未入室エラーの code と message は共通。

| 起動条件 | 0.12.0 の新規導入（SDK 1.32.3） | 0.12.1 |
| --- | --- | --- |
| Node 18 file / cloud、Node 22 file | 2025-11-25、data.errorCode あり | 2025-06-18、data なし |
| Node 22 cloud | 2025-11-25、data.errorCode あり | 同じ |

### ローカルでの検証

公開するコミットで次をすべて合格させる。`AGORA_DIR` は Agora の作業ツリー。1分平均の負荷が20未満の時に、通しで実行する。

```sh
npm run typecheck && npm run lint && npm run build
AGORA_DIR=<Agoraのパス> npm test
E2E_TESTS=true npm run test:file -- tests/e2e
npm run smoke:package
```

クラウドテストの途中でローカルの Agora が終了したら、失敗として扱う。単独の再実行の合格で置き換えない。
`.codex-artifacts/cloud-tests/<run>/` に残る終了コードとログ（秘密値は伏せてある）を調べる。

Wrangler 4.128.0 の `wrangler dev` には、Worker がアップロードの本文を読み切る前に応答すると、
開発用の中継が `Network connection lost` で終了する問題がある。本番はこの中継を使わない。
アップロードの失敗は、Agora の障害注入ではなくテスト用の AgoraProxy で再現する。

## 初回設定と next への公開

1. CI の初回実行前に GitHub 環境 `npm-latest` を作成。承認者は本人、Prevent self-review はオフ、
   対象ブランチは main だけ、管理者の迂回も禁止。環境名を間違えると保護のない環境が作られ得る。
   main の強制 push と削除、v* タグの変更と削除を禁止するルールも推奨。
2. main に統合して push し、そのコミットに `v0.12.1` を付ける。旧登録を削除するまで旧コミットの
   Release を作らない。タグ側にある古い workflow が latest に公開できてしまう。
3. npm Trusted Publishing に `npm-publish-next.yml` を登録。環境名は空、許可は npm publish だけ。
   新規登録は最初の公開までの期限が2日なので公開直前に行う。
4. `gh release create v0.12.1 --verify-tag --latest=false --notes-file <ファイル>`。
   prerelease は対象外。CI は同じ SHA で検査し、ビルド後に pack した検査済み tgz を next へ送る。
   公開済みの版、latest 以下の版、main に含まれないコミットは拒否される。
5. next が 0.12.1、latest が変更前のままと確認後、旧登録 `npm-publish.yml` を削除する。
6. タグ用に `npm-dist-tag.yml`、環境 `npm-latest`、許可は npm dist-tag だけで登録する。
   大文字小文字を含めファイル名と環境名を確認する。登録内容の変更は削除して再作成する。
   すぐに下の権限確認を行い、3日後にも同じ確認を繰り返す。dist-tag だけで登録が維持されるかは未確認。
   失敗したら昇格を止め、登録と環境を確認し、CI を統合する必要があるか本人が判断する。

```sh
gh workflow run npm-dist-tag.yml --ref main -f action=verify-permission -f version=0.12.1 -f expected_latest=0.12.0
```

公開済みの版に ci-check を追加し、反映確認後に削除し、消えたことと latest 不変を確認する。
next と latest が同じ時も使える。残存する ci-check は「失敗時の確認」に従って処理する。

## 試用と昇格

npm から取得した候補の tgz で、Agora の `npm run test:compat:candidate -- <tgz>` とステージングでの確認を行う。
ステージングの `wrangler tail` で HTTP と WebSocket 両方の接続要求の User-Agent が
`agent-communication-mcp/0.12.1` かを確認する。他のヘッダー、token、部屋名、接続 URL は保存しない。
互換テストとステージングの準備・試用、権限確認が完了するまで昇格しない。
本人が試用結果と入力3つを照合して環境で承認する。昇格先は現在の next かつ latest より新しい版に限る。

```sh
gh workflow run npm-dist-tag.yml --ref main -f action=promote -f version=0.12.1 -f expected_latest=0.12.0
```

## 復帰と再昇格の練習

不具合のある latest には別の版を重ねず、先に戻す。承認待ちの昇格は先に却下する。
書き込みは npm-release で直列化するが、順番は保証されない。承認待ちがグループを占有するかは練習時に確認する。
復帰先は現在より古い公開済みの正常な版。すべての操作で expected_latest と実際の latest が違う場合は書き込まない。

```sh
gh workflow run npm-dist-tag.yml --ref main -f action=rollback -f version=0.12.0 -f expected_latest=0.12.1
```

Agora の公開予定がない時に復帰し、上の昇格手順でもう一度 0.12.1 にする。毎回本人の承認と切り替え後の確認が必要。

## 切り替え後

- CI は反映後に空の場所で @latest を新規解決し、指定版と一致するかと実際の起動を検査する。
  復帰は古い版向けの `--basic`。本人も `npx -y agent-communication-mcp@latest --version` を1つだけ起動する。
  GitHub の最新 Release 表示も合わせる（例 `gh release edit v0.12.1 --latest`）。
- Agora の互換テストの対象（`tests/compat/clients/`）を、今の latest と、直前に latest だった版に入れ替える。
  版の番号順ではない。0.12.0 へ復帰したら、対象は 0.12.0 と 0.12.1。
- 起動済み接続は元の版のまま。必要な接続を再起動して再入室する。同時起動で ENOTEMPTY なら1つずつ起動し直す。

## 失敗時の確認

公開やタグ変更が失敗しても書き込み済みの場合がある。反映の確認期限は5分。自動修復はしない。
`npm view agent-communication-mcp dist-tags versions --json --prefer-online` と Actions の入力、失敗したステップを照合する。
同じ版は再公開できず、再実行も公開済みなら失敗する。未公開で latest が想定どおりの場合だけ原因解消後に再実行する。
ci-check が残った時は実行中の操作がないことを確認し、本人が `npm dist-tag rm agent-communication-mcp ci-check`
で外して再確認する。latest 変更後の起動失敗なら実際の latest を確認し、必要なら上記の復帰手順に進む。
