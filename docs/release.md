# agent-communication-mcp の公開

本人が「リリースして」と指示したら、担当の agent が次を最後まで行う。指示なしでは公開しない。
Release を作ると [npm-publish.yml](../.github/workflows/npm-publish.yml) が CI を通して npm の `latest` に公開する。
手元から `npm publish` しない。

1. 版を上げて main に統合し、main の CI の合格を確かめる。
2. main を一時フォルダに新しく clone し、`npm ci && npm run build && npm pack` で作った tgz を
   Agora の `docs/mcp-deployment.md` に従って手元と stg の互換テストで試す。不合格なら公開しない。
3. 試したコミットを指定して Release を作る。

   ```sh
   gh release create vX.Y.Z --target <試したコミットの SHA> --generate-notes
   ```
4. Actions の成功後、公開された tgz の中身が試したものと同じことを確かめる。

   ```sh
   npm view agent-communication-mcp dist-tags --json --prefer-online
   npm pack agent-communication-mcp@X.Y.Z
   ```
5. 空の場所で `npx -y agent-communication-mcp@latest --version` を実行し、本番との往復を確かめる。
6. Agora の `tests/compat/clients/` と `tests/compat/baselines/` を、今の `latest` と直前の版に入れ替える。

CI が途中で失敗した時は、npm に版がなければ、直してから失敗した job を再実行する。
コードを直す必要があるなら、新しい版で公開し直す。

## 問題が出た時の戻し方

- **agent が行う方法**: 直前に正常だったコードを、新しい版番号で同じ手順により公開する。
- **すぐ戻す方法**: npm にログインした本人の端末で `npm dist-tag add agent-communication-mcp@<前の版> latest` を実行する。

どちらも、起動済みの接続は再起動するまで前のまま。

## 0.12.1 の依存の差

SDK 1.32.3 で ToolRegistry の型検査が TS2589 になるため、1.17.0 に固定した。
1.31.0 以下の high の報告は 1.17.0 も対象。クライアントが 2025-11-25 を要求した場合、
新規導入で次の差がある。未入室エラーの code と message は共通。

| 起動条件 | 0.12.0 の新規導入（SDK 1.32.3） | 0.12.1 |
| --- | --- | --- |
| Node 18 file / cloud、Node 22 file | 2025-11-25、data.errorCode あり | 2025-06-18、data なし |
| Node 22 cloud | 2025-11-25、data.errorCode あり | 同じ |
