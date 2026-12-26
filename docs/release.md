# agent-communication-mcp の公開と復帰

```text
main → ci → pack（タグ確認・ビルド・tgz 起動検査）→ Artifact「package」
                                                       ↓
                          sha256 照合 → 手元と stg で同じ tgz を試験
                                                       ↓
                               本人が1回承認 → publish（latest）
                                                       ↓
                            release（@latest 起動検査 → GitHub Release）

main → 本人が1回承認 → rollback（latest 付け替え → 起動検査）
```

## 通常の公開

**手元から `npm publish` しない。承認は本人だけが行い、agent は承認しない。**

1. 版を上げて main に統合する。タグは最後に自動作成される。先に付けると pack で止まる。
2. `gh workflow run release.yml --ref main -f action=publish` で起動する。
3. Actions で対象 run の SHA と版を確認する。承認待ちの間に空のディレクトリで
   `gh run download <run-id> -n package --repo mkXultra/agent-communication-mcp` を実行する。run ID は省略しない。
   `shasum -a 256 *.tgz` の値を pack の job summary と照合し、違えば中止する。
4. 取得した同じ tgz を使い、Agora の `docs/mcp-deployment.md` に従って手元と stg の互換テストを行う。
5. 結果、run の URL、sha256 と下表を本人に渡す。合格を確認した本人が、その run の
   `npm-latest` で公開を承認する。初回は末尾の登録を先に行う。
6. publish は未公開かつ現在の latest より新しい版だけを、再ビルドせずに公開する。
   release は最長5分反映を待ち、空の場所に `@latest` を導入して起動を確認し、同じ SHA に Release を作る。
   完了後に `npx -y agent-communication-mcp@latest --version` で版を確かめる。

0.12.1 は SDK 1.32.3 で ToolRegistry の型検査が TS2589 になるため、1.17.0 に固定した。
1.31.0 以下の high の報告は 1.17.0 も対象。クライアントが 2025-11-25 を要求した場合、
新規導入で次の差がある。未入室エラーの code と message は共通。

| 起動条件 | 0.12.0 の新規導入（SDK 1.32.3） | 0.12.1 |
| --- | --- | --- |
| Node 18 file / cloud、Node 22 file | 2025-11-25、data.errorCode あり | 2025-06-18、data なし |
| Node 22 cloud | 2025-11-25、data.errorCode あり | 同じ |

## 戻し方

`npm view agent-communication-mcp dist-tags versions --json --prefer-online` で現在の latest と、
直前に正常だった公開済みの版を確認する。次の値を置き換えて起動し、本人が入力を確認して承認する。

```sh
gh workflow run release.yml --ref main -f action=rollback -f version=<前の版> -f expected_latest=<今の版>
```

latest が変わっていたり、指定版が未公開または現在と同じなら書き込まない。
反映後は基本動作を検査する。戻しすぎた場合も同じ操作で新しい公開済みの版に進める。

- `npx -y agent-communication-mcp@latest --version` で確認する。起動済みの接続は再起動と再入室が必要。
- GitHub の Latest 表示も合わせる（`gh release edit vX.Y.Z --latest`）。
- Agora の `tests/compat/clients/` と `tests/compat/baselines/` を両方とも、今の `latest` と直前に `latest` だった版に入れ替える。

## CI が使えない時の戻し方

本人の端末で上と同じく現在の latest と復帰先を確認し、
`npm dist-tag add agent-communication-mcp@<前の版> latest` を実行する。
反映を確認し、「戻し方」の切り替え後の3項目を行う。

## 失敗時の確認

まず `npm view agent-communication-mcp dist-tags versions --json --prefer-online` を実行する。
起動確認には `npx -y agent-communication-mcp@latest --version` を使う。

| 止まった所 | 再開の方法 |
| --- | --- |
| ci、pack、互換テスト、却下、30日の承認期限 | 未公開。直して新しく起動する。同じ run で pack からやり直すと Artifact 名が重複する |
| publish、npm に版がない | 「Re-run failed jobs」で同じ tgz のまま、もう一度承認する |
| publish、npm に版がある | 再実行しない。npx で起動を確かめ、`gh release create vX.Y.Z --target <run の SHA> --generate-notes` を手で行う |
| release | 一時的な失敗なら「Re-run failed jobs」（承認不要）。起動しない版なら rollback |
| rollback | latest が変わっていなければ新しく起動する。変わっていれば npx で起動を確かめる |

## 初回の登録

GitHub 環境 `npm-latest` は設定済み（承認者は本人、main のみ、管理者の迂回なし）。以下は本人が行う。

1. 最初の承認直前に npm の Trusted Publisher を1件追加する。ファイルは `release.yml`、環境は
   `npm-latest`。publish と dist-tag（既定で無効）を許可する。両方を選べない場合は publish だけを許可し、
   rollback は「CI が使えない時の戻し方」に従って端末で行う。
   **最初の公開が2日以内に成功しないと登録が失効する。**
2. SDK 1.17.0 の差の表と試験結果を確認して公開を承認する。成功したら旧登録 `npm-publish.yml` を削除する。
   削除までは旧 CI の起動を避けるため、古いコミットから Release を作らない。
3. 続けて 0.12.0 への rollback と 0.12.1 への復帰を1回ずつ承認する。ここで初めて dist-tag の許可を確認できる。
