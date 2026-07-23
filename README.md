
## AEDデータ

現在地または基準地点から半径5km以内の `emergency=defibrillator` をOpenStreetMapのOverpass APIから取得します。混雑時に備えて複数の公開エンドポイントへ順次接続します。

OpenStreetMapの登録は網羅性・最新性を保証しません。現地表示や施設職員の案内も確認してください。

## 起動方法

位置情報と外部APIを利用するため、`index.html`を直接開かずローカルHTTPサーバーで起動します。

```powershell
python -m http.server 8000
```

ブラウザで `http://localhost:8000` を開きます。

## ファイル構成

```text
index.html      画面構造、緊急導線、公式情報リンク
css/style.css   レスポンシブUI、地図マーカー、モーション
js/data.js      豊田市公式クーリングシェルター150施設と施設種別
js/app.js       地図、現在地、AED検索、フィルター、経路導線
```

## 注意事項

- 徒歩時間は直線距離を毎分80mで換算した目安です。
- 地図の点線は方向の目安で、通行可能な経路ではありません。
- 営業時間、利用条件、給水、空調、AED設置は到着前に公式情報で確認してください。
- CDN、地図タイル、Overpass APIのためインターネット接続が必要です。
