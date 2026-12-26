# 3345 SvS サイト

https://state3345.github.io/

- `public/index.html` … ページ本体
- `public/content/site.json` … 手で直すところ（お知らせ・相手との取り決め・相手の手入力・日程）
- `scripts/fetch.mjs` … Whiteout Stats API からデータを取る（1時間ごと、GitHub Actions）
- `history/` … 終わった回の順位（自動で保存）

APIキーは GitHub の Secret `WOS_API_KEY` に置く。ファイルには書かない。

## site.json の書き方
- お知らせ: `"notices": [{ "date": "2026-12-28", "text": "本文" }]`
- 取り決め: `"rules": { "opponent": 3322, "items": ["1つ目", "2つ目"] }`（書いた相手との対戦中だけ出る）
- 相手が自動で出ないとき: `"manual_opponent": { "prep_monday": "2026-12-28", "kid": 3322 }`

非公式のファンサイトです。Century Games Pte. Ltd. とは関係ありません。
