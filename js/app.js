/*======================================================================

 IceMap
 js/app.js

 ----------------------------------------------------------------------

 IceMap Version1
 エントリーポイントおよびコアロジック

 夏を快適に歩くためのマップ（危険を煽らない。アイス・給水・休憩・AEDを検索）

 ----------------------------------------------------------------------

 開発方針・設計ルール

 ・1関数1責務を徹底
 ・コメント規約の遵守
 ・危険色を避け、水色・青・アイスカラーを中心にしたデザイン
 ・iOS / Androidの自動マップアプリ判定

======================================================================*/

"use strict";

/*======================================================================
    定数定義
======================================================================*/

const APP_NAME = "IceMap";
const APP_VERSION = "1.0.0";

// デフォルト初期位置（東京駅：デモ・プライバシー配慮）
const DEFAULT_LAT = 35.681236;
const DEFAULT_LNG = 139.767125;
const DEFAULT_ZOOM = 16;

// 検索・位置情報設定
const SEARCH_RADIUS = 800;           // 検索半径 (メートル)
const LOCATION_TIMEOUT = 10000;      // 位置情報タイムアウト (ミリ秒)
const LOCATION_MAX_AGE = 300000;     // キャッシュ有効期間 (5分)

// Overpass API エンドポイント（フォールバック用複数定義）
const OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.nchc.org.tw/api/interpreter"
];

/*======================================================================
    グローバル状態変数
======================================================================*/

// Leaflet Map インスタンス
let map = null;

// 現在地マーカーおよび精度円
let userMarker = null;
let accuracyCircle = null;

// 現在地座標データ { lat, lng, accuracy }
let currentPosition = null;

// 全取得施設データ一覧
let facilities = [];

// マップ上の Leaflet Marker インスタンス一覧
let facilityMarkers = [];

// 現在適用中のフィルター ('all', 'ice', 'drink', 'park', 'toilet', 'aed')
let activeFilter = "all";

// GPS自動追従フラグ
let followUser = true;

// 初回位置情報取得完了フラグ
let locationInitialized = false;


/*======================================================================
    アプリ初期化エントリーポイント
======================================================================*/
/**
 * 役割: アプリの非同期初期化フローを制御する
 * Version: 1.0.0
 * 処理内容: initMap -> initializeLocation -> loadFacilities -> createFacilityMarkers -> createFacilityCards -> registerEvents
 * 注意事項: 全体の親となるエントリーポイント。DOMの読み込み完了後に実行される。
 */
document.addEventListener("DOMContentLoaded", initApp);

async function initApp() {
    console.group(`${APP_NAME} v${APP_VERSION}`);
    console.log("[IceMap] Initializing application...");

    try {
        //--------------------------------------------------------------
        // 1. Leaflet地図の初期化
        //--------------------------------------------------------------
        await initMap();

        //--------------------------------------------------------------
        // 2. 熱中症・アイス必要度の算出・更新
        //--------------------------------------------------------------
        updateHeatStatus();

        //--------------------------------------------------------------
        // 3. 現在位置の初期取得 (1回のみ)
        //--------------------------------------------------------------
        await initializeLocation();

        //--------------------------------------------------------------
        // 4. 周辺施設の非同期取得 (Overpass API)
        //--------------------------------------------------------------
        await loadFacilities();

        //--------------------------------------------------------------
        // 5. 施設マーカーの生成・描画
        //--------------------------------------------------------------
        createFacilityMarkers();

        //--------------------------------------------------------------
        // 6. 施設カード一覧の生成・描画
        //--------------------------------------------------------------
        createFacilityCards();

        //--------------------------------------------------------------
        // 7. UIイベントリスナーの登録
        //--------------------------------------------------------------
        registerEvents();

        console.log("[IceMap] Application successfully initialized.");
    } catch (error) {
        console.error("[IceMap] Critical initialization error:", error);
        showToast("初期化中にエラーが発生しました。");
    } finally {
        console.groupEnd();
    }
}


/*======================================================================
    地図初期化
======================================================================*/
/**
 * 役割: Leafletマップおよびベースタイルの初期化のみを行う
 * Version: 1.0.0
 * 処理内容: Leaflet生成、初期表示(東京駅)、OSMタイルのロード、ズーム・スケールコントロール追加
 * 注意事項: 位置情報取得やAPI呼び出しはこの関数内で行わないこと。
 */
async function initMap() {
    console.log("[IceMap] Creating map instance...");

    //----------------------------------------------------------
    // Leafletマップ作成
    //----------------------------------------------------------
    map = L.map("map", {
        zoomControl: false,
        preferCanvas: true
    });

    //----------------------------------------------------------
    // 初期表示位置 (東京駅)
    //----------------------------------------------------------
    map.setView([DEFAULT_LAT, DEFAULT_LNG], 12);

    //----------------------------------------------------------
    // OpenStreetMap タイルレイヤー
    //----------------------------------------------------------
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        minZoom: 4,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);

    //----------------------------------------------------------
    // ズームコントロール & 縮尺コントロール
    //----------------------------------------------------------
    L.control.zoom({ position: "bottomright" }).addTo(map);
    L.control.scale({ imperial: false, position: "bottomleft" }).addTo(map);

    //----------------------------------------------------------
    // 地図操作時のイベント登録
    //----------------------------------------------------------
    map.on("dragstart", () => {
        followUser = false;
    });

    console.log("[IceMap] Map initialized.");
}


/*======================================================================
    現在位置取得
======================================================================*/
/**
 * 役割: Geolocation APIを利用して現在位置を取得する
 * Version: 1.0.0
 * 処理内容: getCurrentPositionの実行、currentPosition変数の更新、マーカー更新とカメラ移動の呼び出し
 * 注意事項: watchPositionは使用せず1回のみ取得する。取得失敗時は東京駅表示のまま運用可能とする。
 */
async function initializeLocation() {
    console.log("[IceMap] Requesting current location...");
    showLoading(true, "現在地を取得しています...");

    if (!navigator.geolocation) {
        console.warn("[IceMap] Geolocation API is not supported.");
        showToast("この端末では位置情報がサポートされていません。");
        showLoading(false);
        return;
    }

    return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
            // 成功時
            (position) => {
                currentPosition = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    accuracy: position.coords.accuracy
                };
                locationInitialized = true;
                followUser = true;

                console.log("[IceMap] Current location acquired:", currentPosition);

                // UI表記更新
                updateLocationHeaderName("現在地周辺");

                // マーカー描画とカメラ移動
                updateUserMarker();
                moveToCurrentLocation();

                showLoading(false);
                resolve();
            },
            // エラー時
            (error) => {
                console.warn("[IceMap] Geolocation failed:", error.code, error.message);
                updateLocationHeaderName("東京駅 (基準点)");

                // デフォルト座標を基準位置にセット
                currentPosition = {
                    lat: DEFAULT_LAT,
                    lng: DEFAULT_LNG,
                    accuracy: 100
                };

                switch (error.code) {
                    case error.PERMISSION_DENIED:
                        showToast("位置情報の利用が許可されませんでした。標準位置を表示します。");
                        break;
                    case error.POSITION_UNAVAILABLE:
                        showToast("現在地を取得できませんでした。標準位置を表示します。");
                        break;
                    case error.TIMEOUT:
                        showToast("位置情報の取得がタイムアウトしました。");
                        break;
                    default:
                        showToast("位置情報を取得できませんでした。");
                        break;
                }

                updateUserMarker();
                showLoading(false);
                resolve();
            },
            // オプション
            {
                enableHighAccuracy: true,
                timeout: LOCATION_TIMEOUT,
                maximumAge: LOCATION_MAX_AGE
            }
        );
    });
}


/*======================================================================
    現在地マーカー更新
======================================================================*/
/**
 * 役割: 現在地を示す青色マーカーおよび精度半径円を描画・更新する
 * Version: 1.0.0
 * 処理内容: userMarkerおよびaccuracyCircleの生成またはsetLatLng
 * 注意事項: 地図移動やAPI通信は行わない描画専用関数。
 */
function updateUserMarker() {
    if (!currentPosition || !map) return;

    const latlng = [currentPosition.lat, currentPosition.lng];

    //----------------------------------------------------------
    // 現在地マーカー生成・更新
    //----------------------------------------------------------
    if (!userMarker) {
        userMarker = L.circleMarker(latlng, {
            radius: 9,
            color: "#ffffff",
            weight: 3,
            fillColor: "#0088ff",
            fillOpacity: 1
        }).addTo(map);

        userMarker.bindPopup("<strong>📍 現在地</strong>");
    } else {
        userMarker.setLatLng(latlng);
    }

    //----------------------------------------------------------
    // GPS精度円生成・更新
    //----------------------------------------------------------
    if (!accuracyCircle) {
        accuracyCircle = L.circle(latlng, {
            radius: currentPosition.accuracy || 50,
            color: "#0088ff",
            weight: 1,
            fillColor: "#0088ff",
            fillOpacity: 0.15
        }).addTo(map);
    } else {
        accuracyCircle.setLatLng(latlng);
        accuracyCircle.setRadius(currentPosition.accuracy || 50);
    }
}


/*======================================================================
    現在地へカメラ移動
======================================================================*/
/**
 * 役割: 地図のカメラを現在地座標へアニメーション移動する
 * Version: 1.0.0
 * 処理内容: map.flyTo の実行
 * 注意事項: カメラ移動専用関数。
 */
function moveToCurrentLocation() {
    if (!currentPosition || !map) return;

    followUser = true;
    map.flyTo([currentPosition.lat, currentPosition.lng], DEFAULT_ZOOM, {
        animate: true,
        duration: 1.2
    });
}


/*======================================================================
    施設データ取得 (Overpass API)
======================================================================*/
/**
 * 役割: 現在地周辺の快適スポット・施設をOverpass APIから取得する
 * Version: 1.0.0
 * 処理内容: Overpass QLの構築、複数エンドポイントへのフェッチ、facilities配列への格納
 * 注意事項: コンビニ、公園、ベンチ、自販機、トイレ、東屋、AED、給水所を包括取得する。
 */
async function loadFacilities() {
    if (!currentPosition) return;

    console.log("[IceMap] Querying Overpass API for nearby amenities...");
    showLoading(true, "近くのスポットを検索中...");

    const lat = currentPosition.lat;
    const lng = currentPosition.lng;

    // Overpass QL クエリ作成
    const query = `
[out:json][timeout:25];
(
  nwr["shop"~"^(convenience|supermarket|ice_cream)$"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="ice_cream"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="drinking_water"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="vending_machine"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="bench"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="shelter"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["building"="gazebo"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["leisure"="park"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="toilets"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["emergency"="defibrillator"](around:${SEARCH_RADIUS},${lat},${lng});
);
out center 50;
    `.trim();

    let fetchedData = null;

    // エンドポイントへ順次試行
    for (const endpoint of OVERPASS_ENDPOINTS) {
        try {
            console.log(`[IceMap] Trying endpoint: ${endpoint}`);
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: "data=" + encodeURIComponent(query)
            });

            if (response.ok) {
                fetchedData = await response.json();
                console.log("[IceMap] Overpass API success!");
                break;
            }
        } catch (err) {
            console.warn(`[IceMap] Endpoint ${endpoint} failed:`, err);
        }
    }

    if (fetchedData && fetchedData.elements) {
        facilities = fetchedData.elements.map((el) => {
            const facilityLat = el.lat ?? el.center?.lat;
            const facilityLng = el.lon ?? el.center?.lon;
            const cat = determineCategory(el.tags);
            const dist = calculateDistance(lat, lng, facilityLat, facilityLng);
            return {
                id: `${el.type}-${el.id}`,
                lat: facilityLat,
                lng: facilityLng,
                tags: el.tags || {},
                category: cat.key,
                categoryName: cat.name,
                icon: cat.icon,
                color: cat.color,
                name: el.tags?.name || el.tags?.operator || `${cat.name} (名称未登録)`,
                distance: dist,
                walkMinutes: Math.max(1, Math.round(dist / 80)) // 分速80m換算
            };
        }).filter((facility) => Number.isFinite(facility.lat) && Number.isFinite(facility.lng));

        // 距離順にソート
        facilities.sort((a, b) => a.distance - b.distance);
        console.log(`[IceMap] Fetched ${facilities.length} spots.`);
    } else {
        console.warn("[IceMap] Could not fetch facilities from Overpass API.");
        facilities = [];
        showToast("周辺の施設情報を取得できませんでした。");
    }

    showLoading(false);
}


/*======================================================================
    カテゴリ判別ヘルパー
======================================================================*/
/**
 * 役割: OSMタグ情報からカテゴリ・アイコン・カラーを判定する
 * Version: 1.0.0
 */
function determineCategory(tags = {}) {
    if (tags.emergency === "defibrillator") {
        return { key: "aed", name: "AED", icon: "❤️", color: "#ff4d4d" };
    }
    if (["convenience", "supermarket", "ice_cream"].includes(tags.shop) || tags.amenity === "ice_cream") {
        return { key: "ice", name: "アイス販売店", icon: `<img src="images/ice_cream_icon.svg" alt="アイス" style="width: 20px; height: 20px; vertical-align: middle;">`, color: "#00aaff" };
    }
    if (tags.amenity === "drinking_water") {
        return { key: "drink", name: "給水所", icon: "🥤", color: "#00bfff" };
    }
    if (tags.amenity === "vending_machine") {
        return { key: "drink", name: "自販機", icon: "🥤", color: "#33bbff" };
    }
    if (tags.leisure === "park" || tags.amenity === "bench" || tags.amenity === "shelter" || tags.building === "gazebo") {
        return { key: "park", name: "休憩スポット", icon: "🌳", color: "#2ecc71" };
    }
    if (tags.amenity === "toilets") {
        return { key: "toilet", name: "トイレ", icon: "🚻", color: "#9b59b6" };
    }
    return { key: "other", name: "スポット", icon: "📍", color: "#3498db" };
}


/*======================================================================
    距離計算ヘルパー (ヒュベニの公式 / Haversine)
======================================================================*/
/**
 * 役割: 2点間の緯度経度から直線距離(メートル)を算出する
 * Version: 1.0.0
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000; // 地球の半径 (m)
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
}


/**
 * 外部サービス由来の文字列を安全にHTMLへ表示する。
 */
function escapeHtml(value) {
    const entities = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    };
    return String(value).replace(/[&<>"']/g, (character) => entities[character]);
}


/*======================================================================
    施設マーカー描画
======================================================================*/
/**
 * 役割: 現在選択中のフィルターに従い地図上に施設マーカーを描画する
 * Version: 1.0.0
 * 処理内容: 既存マーカーのクリア、Filtered Facilitiesのループ、Leaflet Marker生成
 * 注意事項: マーカータップで該当カードへのスクロールとハイライトを行う。
 */
function createFacilityMarkers() {
    if (!map) return;

    // 既存マーカー削除
    facilityMarkers.forEach((m) => map.removeLayer(m));
    facilityMarkers = [];

    const filtered = getFilteredFacilities();

    filtered.forEach((facility) => {
        // カスタムDivIcon作成
        const customIcon = L.divIcon({
            className: "custom-map-pin",
            html: `<div style="
                background: ${facility.color};
                color: #fff;
                width: 32px;
                height: 32px;
                border-radius: 50%;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 16px;
                box-shadow: 0 2px 6px rgba(0,0,0,0.3);
                border: 2px solid #fff;
            ">${facility.icon}</div>`,
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        });

        const marker = L.marker([facility.lat, facility.lng], { icon: customIcon }).addTo(map);

        // 外部データ由来の施設名はHTML用にエスケープし、イベント引数はURLエンコードする
        const safeName = escapeHtml(facility.name);
        const encodedName = encodeURIComponent(facility.name).replace(/'/g, "%27");

        // ポップアップ内容
        const popupContent = `
            <div style="font-family: sans-serif; padding: 4px;">
                <div style="font-size: 11px; color: #666;">${facility.categoryName}</div>
                <strong style="font-size: 14px; color: #2c3e50;">${safeName}</strong>
                <div style="font-size: 12px; margin-top: 4px; color: #0088ff;">徒歩約 ${facility.walkMinutes} 分 (${facility.distance}m)</div>
                <button onclick="openRouteNavigation(${facility.lat}, ${facility.lng}, decodeURIComponent('${encodedName}'))"
                    style="margin-top: 8px; width: 100%; background: #0099ff; color: #fff; border: none; padding: 6px; border-radius: 4px; font-weight: bold; cursor: pointer;">
                    🗺️ ルート案内
                </button>
            </div>
        `;
        marker.bindPopup(popupContent);

        // クリック時
        marker.on("click", () => {
            highlightCard(facility.id);
        });

        facilityMarkers.push(marker);
    });
}


/*======================================================================
    施設カード一覧描画
======================================================================*/
/**
 * 役割: 下部シート内に施設カード一覧を表示する
 * Version: 1.0.0
 * 処理内容: cardList要素へのHTML動的挿入、件数カウントの更新
 */
function createFacilityCards() {
    const listElement = document.getElementById("cardList");
    const countElement = document.getElementById("spotCount");

    if (!listElement) return;

    listElement.innerHTML = "";
    const filtered = getFilteredFacilities();

    if (countElement) {
        countElement.textContent = `${filtered.length}件`;
    }

    if (filtered.length === 0) {
        listElement.innerHTML = `
            <div style="text-align: center; padding: 32px 16px; color: #7f8c8d;">
                <div style="font-size: 32px; margin-bottom: 8px;">🍦</div>
                周辺に対象のスポットが見つかりませんでした。
            </div>
        `;
        return;
    }

    filtered.forEach((facility) => {
        const safeName = escapeHtml(facility.name);
        const encodedName = encodeURIComponent(facility.name).replace(/'/g, "%27");
        const card = document.createElement("div");
        card.className = "facility-card";
        card.id = `card-${facility.id}`;
        card.style.cssText = `
            background: #ffffff;
            border-radius: 12px;
            padding: 14px 16px;
            margin-bottom: 12px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.06);
            display: flex;
            justify-content: space-between;
            align-items: center;
            border-left: 5px solid ${facility.color};
            transition: transform 0.2s, box-shadow 0.2s;
        `;

        card.innerHTML = `
            <div style="flex: 1; min-width: 0; padding-right: 12px;">
                <div style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: #7f8c8d; margin-bottom: 4px;">
                    <span>${facility.icon}</span>
                    <span>${facility.categoryName}</span>
                </div>
                <div style="font-size: 15px; font-weight: bold; color: #2c3e50; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    ${safeName}
                </div>
                <div style="font-size: 13px; color: #0088ff; margin-top: 4px; font-weight: 500;">
                    徒歩約 ${facility.walkMinutes} 分 <span style="font-size: 11px; color: #95a5a6;">(${facility.distance}m)</span>
                </div>
            </div>
            <div>
                <button class="nav-btn" onclick="openRouteNavigation(${facility.lat}, ${facility.lng}, decodeURIComponent('${encodedName}'))"
                    style="background: #e6f4ff; color: #0088ff; border: 1px solid #b3d9ff; padding: 8px 12px; border-radius: 8px; font-weight: bold; font-size: 13px; cursor: pointer; display: flex; align-items: center; gap: 4px;">
                    <span>🗺️</span>
                    <span>ルート</span>
                </button>
            </div>
        `;

        // カードクリックで地図移動
        card.addEventListener("click", (e) => {
            if (e.target.closest(".nav-btn")) return;
            map.flyTo([facility.lat, facility.lng], 17, { animate: true, duration: 0.8 });
        });

        listElement.appendChild(card);
    });
}


/*======================================================================
    フィルター適用ヘルパー
======================================================================*/
/**
 * 役割: 現在選択中の activeFilter に基づいて施設配列を絞り込む
 * Version: 1.0.0
 */
function getFilteredFacilities() {
    if (activeFilter === "all") return facilities;
    return facilities.filter((f) => f.category === activeFilter);
}


/*======================================================================
    カードハイライト処理
======================================================================*/
/**
 * 役割: 指定された施設IDのカードを目立たせ、スクロール位置を調整する
 * Version: 1.0.0
 */
function highlightCard(facilityId) {
    const card = document.getElementById(`card-${facilityId}`);
    if (!card) return;

    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    card.style.transform = "scale(1.02)";
    card.style.boxShadow = "0 4px 12px rgba(0, 136, 255, 0.3)";

    setTimeout(() => {
        card.style.transform = "none";
        card.style.boxShadow = "0 2px 8px rgba(0,0,0,0.06)";
    }, 1200);
}


/*======================================================================
    ルートナビゲーション起動 (自動OS判定)
======================================================================*/
/**
 * 役割: ユーザー端末(iOS/Android)を自動判定し、最適な地図アプリでルートを開く
 * Version: 1.0.0
 * 処理内容: UA判定による Apple Maps / Google Maps への自動遷移
 * 注意事項: モーダルダイアログを経由せずワンタップで開く。
 */
function openRouteNavigation(lat, lng, name) {
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    let url = "";

    if (isIOS) {
        // Apple Maps
        url = `https://maps.apple.com/?daddr=${lat},${lng}&q=${encodeURIComponent(name)}&dirflg=w`;
    } else {
        // Google Maps (デフォルト)
        url = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=walking`;
    }

    const navigationWindow = window.open(url, "_blank", "noopener,noreferrer");
    if (!navigationWindow) {
        window.location.href = url;
    }
}


/*======================================================================
    熱中症・アイス必要度算出
======================================================================*/
/**
 * 役割: 親しみやすい表現で「アイス必要度 🍨」および熱中症目安を表示する
 * Version: 1.0.0
 * 処理内容: 時間帯や時期等に応じたアイス度(1〜5)の計算とヘッダー描画
 * 注意事項: 危険を煽らないコンセプトに基づきソフトな言葉で表現する。
 */
function updateHeatStatus() {
    const iceElement = document.getElementById("statusIce");
    const wbgtElement = document.getElementById("statusWBGT");

    // 現在時間に基づく簡易的な暑さ目安ロジック (夏場の想定)
    const hour = new Date().getHours();
    let level = 3; // デフォルト

    if (hour >= 11 && hour <= 15) {
        level = 5; // 日中ピーク
    } else if (hour >= 9 && hour <= 17) {
        level = 4;
    } else if (hour >= 7 && hour <= 19) {
        level = 3;
    } else {
        level = 2;
    }

    const iceIcons = "🍨".repeat(level);

    if (iceElement) {
        iceElement.textContent = iceIcons;
        iceElement.title = `アイス必要度: レベル ${level}`;
    }

    if (wbgtElement) {
        wbgtElement.textContent = `快適度: 涼感チェック`;
    }
}


/*======================================================================
    ヘッダー現在地名更新
======================================================================*/
/**
 * 役割: ヘッダーの現在地状態テキストを更新する
 * Version: 1.0.0
 */
function updateLocationHeaderName(nameText) {
    const elem = document.getElementById("currentLocationName");
    if (elem) {
        elem.textContent = nameText;
    }
}


/*======================================================================
    UIイベントリスナー登録
======================================================================*/
/**
 * 役割: ボタンタップやフィルター操作などのUIイベントを一括登録する
 * Version: 1.0.0
 * 処理内容: 現在地ボタン、再検索、フィルターチップのイベントリスナー設定
 */
function registerEvents() {
    console.log("[IceMap] Registering UI events...");

    //----------------------------------------------------------
    // 1. 現在地へ戻るボタン
    //----------------------------------------------------------
    const currentBtn = document.getElementById("currentLocationBtn");
    if (currentBtn) {
        currentBtn.addEventListener("click", () => {
            if (currentPosition) {
                moveToCurrentLocation();
            } else {
                initializeLocation();
            }
        });
    }

    //----------------------------------------------------------
    // 2. フィルターチップ切り替え
    //----------------------------------------------------------
    const filterChips = document.querySelectorAll("#filterBar .chip");
    filterChips.forEach((chip) => {
        chip.addEventListener("click", () => {
            filterChips.forEach((c) => c.classList.remove("active"));
            chip.classList.add("active");

            activeFilter = chip.dataset.filter || "all";
            console.log(`[IceMap] Active filter changed to: ${activeFilter}`);

            // 再描画
            createFacilityMarkers();
            createFacilityCards();
        });
    });

    //----------------------------------------------------------
    // 3. ボトムシートの開閉（タップ時）
    //----------------------------------------------------------
    const sheetHandle = document.getElementById("sheetHandle");
    const sheet = document.getElementById("sheet");
    if (sheetHandle && sheet) {
        sheetHandle.addEventListener("click", () => {
            sheet.classList.toggle("expanded");
        });
    }
}


/*======================================================================
    ローディング画面制御
======================================================================*/
/**
 * 役割: ローディング画面の表示・非表示を切り替える
 * Version: 1.0.0
 */
function showLoading(show, message = "読み込み中...") {
    const loadingScreen = document.getElementById("loadingScreen");
    if (!loadingScreen) return;

    if (show) {
        const textElem = loadingScreen.querySelector("h2");
        if (textElem) textElem.textContent = message;
        loadingScreen.style.display = "flex";
    } else {
        loadingScreen.style.display = "none";
    }
}


/*======================================================================
    トースト通知表示
======================================================================*/
/**
 * 役割: 画面下部に一時的なトースト通知メッセージを表示する
 * Version: 1.0.0
 */
function showToast(message) {
    let toast = document.getElementById("toast");

    if (!toast) {
        toast = document.createElement("div");
        toast.id = "toast";
        toast.className = "toast";
        document.body.appendChild(toast);
    }

    toast.textContent = message;
    toast.classList.remove("show");
    void toast.offsetWidth; // リフロー強制
    toast.classList.add("show");

    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
        toast.classList.remove("show");
    }, 3000);
}
