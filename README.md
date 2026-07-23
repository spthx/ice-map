# IceMap

現在地の周辺から、アイス・飲み物・休憩場所・トイレ・AEDを探し、地図アプリで徒歩経路を開く静的Webアプリです。

## 主な機能

- ブラウザの位置情報から周辺1kmを検索
- アイス、給水、休憩、トイレ、AEDのカテゴリ絞り込み
- 距離順のスポットカード表示
- 地図マーカーとカード詳細の連動
- iPhone・iPad・MacではApple Maps、それ以外ではGoogle Mapsを開く
- スマートフォン向けボトムシート
- `prefers-reduced-motion` によるアニメーション抑制

## データについて

施設情報はOpenStreetMapのOverpass APIから取得します。表示内容はOpenStreetMapへの登録状況に依存し、網羅性・最新性・営業中であることを保証しません。営業時間、給水可否、AED設置状況などは現地表示や施設の公式情報も確認してください。

## 起動方法

位置情報と外部APIを利用するため、`index.html`を直接開かず、ローカルHTTPサーバーまたはGitHub Pagesで起動してください。

```powershell
python -m http.server 8000
```

ブラウザで `http://localhost:8000` を開きます。

## ファイル構成

```text
ice-map/
├─ index.html
├─ app.js
├─ README.md
└─ css/
   ├─ theme.css
   ├─ layout.css
   ├─ header.css
   ├─ filter.css
   ├─ sheet.css
   ├─ card.css
   ├─ marker.css
   ├─ toast.css
   ├─ modal.css
   ├─ animation.css
   └─ responsive.css
```

## GitHub Pages

リポジトリ直下へ上記構成を置き、GitHubの **Settings → Pages** で次を選択します。

- Source: `Deploy from a branch`
- Branch: `main`
- Folder: `/ (root)`

公開URLは通常 `https://<ユーザー名>.github.io/<リポジトリ名>/` です。

## 注意事項

- GPSはHTTPSまたはlocalhostでのみ正常に利用できます。
- 徒歩時間は直線距離を毎分80mとして換算した目安です。
- 実際の徒歩経路距離とは異なります。
- Leaflet、OpenStreetMapタイル、Overpass APIを利用するためインターネット接続が必要です。
