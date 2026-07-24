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
const APP_VERSION = "1.2.0";

// デフォルト初期位置（東京駅：デモ・プライバシー配慮）
const DEFAULT_LAT = 35.681236;
const DEFAULT_LNG = 139.767125;
const DEFAULT_ZOOM = 16;

// 検索・位置情報設定
const SEARCH_RADIUS = 1000;
const MAP_SEARCH_DEBOUNCE = 650;
const LOCATION_TIMEOUT = 8000;
const LOCATION_MAX_AGE = 300000;
const OVERPASS_REQUEST_TIMEOUT = 6000;
const OVERPASS_QUERY_TIMEOUT = 12;
const OVERPASS_RESULT_LIMIT = 60;

// 公開Overpass API。短い上限時間で順番にフォールバックする。
const OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter"
];

/*======================================================================
    グローバル状態変数
======================================================================*/

// Leaflet Map インスタンス
let map = null;

// レスポンシブ表示後にLeafletの描画サイズを同期する
let mapResizeObserver = null;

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

// 施設取得の多重実行防止
let facilitiesLoading = false;

// 地図ドラッグ後の検索制御
let dragSearchTimer = null;
let draggedMapPendingSearch = false;
let facilityRequestId = 0;
let facilitySearchController = null;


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
        await initMap();
        updateHeatStatus();

        // 通信待ちの前に操作可能にする。
        registerEvents();
        await initializeLocation();
        showLoading(false);

        // 地図は表示したまま、施設を段階的に取得する。
        await loadFacilities();
        console.log("[IceMap] Application successfully initialized.");
    } catch (error) {
        console.error("[IceMap] Critical initialization error:", error);
        showLoading(false);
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
        draggedMapPendingSearch = true;
        clearTimeout(dragSearchTimer);
    });

    map.on("moveend", () => {
        if (!draggedMapPendingSearch) return;
        draggedMapPendingSearch = false;
        scheduleMapCenterSearch();
    });

    registerMapResizeHandling();
    scheduleMapResize(0);
    scheduleMapResize(300);

    console.log("[IceMap] Map initialized.");
}


/**
 * Leafletが古い画面幅を保持しないよう、実際のコンテナ寸法へ再同期する。
 */
function scheduleMapResize(delay = 80) {
    if (!map) return;
    setTimeout(() => {
        map.invalidateSize({ pan: false, debounceMoveend: true });
    }, delay);
}

function registerMapResizeHandling() {
    const mapElement = document.getElementById("map");
    if (!mapElement) return;

    window.addEventListener("resize", () => scheduleMapResize());
    window.addEventListener("orientationchange", () => scheduleMapResize(250));
    window.visualViewport?.addEventListener("resize", () => scheduleMapResize());

    if ("ResizeObserver" in window) {
        mapResizeObserver = new ResizeObserver(() => scheduleMapResize());
        mapResizeObserver.observe(mapElement);
    }
}

function scheduleMapCenterSearch() {
    clearTimeout(dragSearchTimer);
    dragSearchTimer = setTimeout(() => {
        if (!map) return;
        const center = map.getCenter();
        const searchCenter = {
            lat: center.lat,
            lng: center.lng,
            accuracy: 0
        };

        updateLocationHeaderName("地図中央から1km");
        showToast("地図中央から1km圏内を検索します。");
        loadFacilities(searchCenter);
    }, MAP_SEARCH_DEBOUNCE);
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
        currentPosition = { lat: DEFAULT_LAT, lng: DEFAULT_LNG, accuracy: 100 };
        updateLocationHeaderName("東京駅から1km");
        updateUserMarker();
        moveToCurrentLocation();
        showToast("位置情報に対応していないため、標準位置を表示します。");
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
                updateLocationHeaderName("現在地から1km");

                // マーカー描画とカメラ移動
                updateUserMarker();
                moveToCurrentLocation();

                showLoading(false);
                resolve();
            },
            // エラー時
            (error) => {
                console.warn("[IceMap] Geolocation failed:", error.code, error.message);
                updateLocationHeaderName("東京駅から1km");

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
                moveToCurrentLocation();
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
    draggedMapPendingSearch = false;
    clearTimeout(dragSearchTimer);
    map.invalidateSize({ pan: false });
    map.flyTo([currentPosition.lat, currentPosition.lng], DEFAULT_ZOOM, {
        animate: true,
        duration: 1.2
    });
}


/*======================================================================
    施設データ取得 (Overpass API)
======================================================================*/

async function loadFacilities(searchPosition = currentPosition) {
    if (!searchPosition) return;

    const requestId = ++facilityRequestId;
    facilitySearchController?.abort();
    facilitySearchController = new AbortController();
    const { signal } = facilitySearchController;

    facilitiesLoading = true;
    const lat = searchPosition.lat;
    const lng = searchPosition.lng;

    clearFacilityDisplay("近くのアイス販売店を検索中…");

    try {
        // 主機能を先に軽いクエリで取得し、成功時点ですぐ描画する。
        const iceData = await fetchOverpass(buildIceQuery(lat, lng), signal);
        if (signal.aborted || requestId !== facilityRequestId) return;

        if (iceData) {
            mergeFacilities(normalizeFacilities(iceData.elements, lat, lng));
            renderFacilities();
            const iceCount = facilities.filter((facility) => facility.category === "ice").length;
            setFacilityMessage(`アイス販売候補 ${iceCount}件。給水・休憩・AEDも検索中…`);
        } else {
            setFacilityMessage("アイス情報の取得に時間がかかっています。補助情報を検索中…", "warning");
        }

        // 補助カテゴリは後から追加し、主機能の表示を待たせない。
        const supportData = await fetchOverpass(buildSupportQuery(lat, lng), signal);
        if (signal.aborted || requestId !== facilityRequestId) return;

        if (supportData) {
            mergeFacilities(normalizeFacilities(supportData.elements, lat, lng));
            renderFacilities();
        }

        if (facilities.length === 0) {
            renderFacilities();
            setFacilityMessage("施設情報を取得できませんでした。地図を動かすか現在地ボタンで再検索できます。", "warning");
            showToast("施設情報の取得がタイムアウトしました。");
        } else if (!supportData) {
            setFacilityMessage("アイス情報を表示中。補助情報の取得はタイムアウトしました。", "warning");
        } else {
            setFacilityMessage("");
        }
    } finally {
        if (requestId === facilityRequestId) {
            facilitiesLoading = false;
        }
    }
}
function buildIceQuery(lat, lng) {
    return `
[out:json][timeout:${OVERPASS_QUERY_TIMEOUT}];
(
  nwr["shop"="convenience"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["shop"="supermarket"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["shop"="ice_cream"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="ice_cream"](around:${SEARCH_RADIUS},${lat},${lng});
  node["amenity"="vending_machine"]["vending"~"ice_cream"](around:${SEARCH_RADIUS},${lat},${lng});
);
out center ${OVERPASS_RESULT_LIMIT};
    `.trim();
}

function buildSupportQuery(lat, lng) {
    return `
[out:json][timeout:${OVERPASS_QUERY_TIMEOUT}];
(
  nwr["amenity"="drinking_water"](around:${SEARCH_RADIUS},${lat},${lng});
  node["amenity"="vending_machine"]["vending"~"drinks|water"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["leisure"="park"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["amenity"="toilets"](around:${SEARCH_RADIUS},${lat},${lng});
  nwr["emergency"="defibrillator"](around:${SEARCH_RADIUS},${lat},${lng});
);
out center ${OVERPASS_RESULT_LIMIT};
    `.trim();
}

async function fetchOverpass(query, externalSignal) {
    // 公開ミラーを同時に試し、最初に成功した応答だけを使う。
    // 成功後は残りを中断するため、遅いミラーのタイムアウトを待たない。
    const groupController = new AbortController();
    const abortFromExternal = () => groupController.abort();
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });

    if (externalSignal?.aborted) {
        groupController.abort();
        return null;
    }

    try {
        return await Promise.any(
            OVERPASS_ENDPOINTS.map((endpoint) =>
                requestOverpass(endpoint, query, groupController.signal)
            )
        );
    } catch (error) {
        if (!externalSignal?.aborted) {
            console.warn("[IceMap] All Overpass endpoints failed.", error);
        }
        return null;
    } finally {
        groupController.abort();
        externalSignal?.removeEventListener("abort", abortFromExternal);
    }
}
async function requestOverpass(endpoint, query, groupSignal) {
    const controller = new AbortController();
    const abortFromGroup = () => controller.abort();
    groupSignal.addEventListener("abort", abortFromGroup, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), OVERPASS_REQUEST_TIMEOUT);

    try {
        console.log(`[IceMap] Trying endpoint: ${endpoint}`);
        const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
            body: "data=" + encodeURIComponent(query),
            signal: controller.signal,
            cache: "no-store",
            credentials: "omit"
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        if (!Array.isArray(data.elements)) {
            throw new Error("Invalid Overpass response");
        }
        return data;
    } catch (error) {
        if (!groupSignal.aborted) {
            const reason = error.name === "AbortError" ? "timeout" : error.message;
            console.warn(`[IceMap] Endpoint failed (${reason}): ${endpoint}`);
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
        groupSignal.removeEventListener("abort", abortFromGroup);
    }
}
function normalizeFacilities(elements = [], originLat, originLng) {
    return elements.map((element) => {
        const facilityLat = element.lat ?? element.center?.lat;
        const facilityLng = element.lon ?? element.center?.lon;
        const tags = element.tags || {};
        const category = determineCategory(tags);
        const distance = calculateDistance(originLat, originLng, facilityLat, facilityLng);

        return {
            id: `${element.type}-${element.id}`,
            lat: facilityLat,
            lng: facilityLng,
            tags,
            category: category.key,
            categoryName: category.name,
            icon: category.icon,
            color: category.color,
            name: tags.name || tags.operator || `${category.name} (名称未登録)`,
            distance,
            walkMinutes: Math.max(1, Math.round(distance / 80))
        };
    }).filter((facility) =>
        Number.isFinite(facility.lat) &&
        Number.isFinite(facility.lng) &&
        Number.isFinite(facility.distance)
    );
}

function mergeFacilities(nextFacilities) {
    const facilityMap = new Map(facilities.map((facility) => [facility.id, facility]));
    nextFacilities.forEach((facility) => facilityMap.set(facility.id, facility));
    facilities = Array.from(facilityMap.values()).sort((a, b) => a.distance - b.distance);
}

function renderFacilities() {
    createFacilityMarkers();
    createFacilityCards();
}

function clearFacilityDisplay(message) {
    facilities = [];
    facilityMarkers.forEach((marker) => map?.removeLayer(marker));
    facilityMarkers = [];

    const listElement = document.getElementById("cardList");
    const countElement = document.getElementById("spotCount");
    if (countElement) countElement.textContent = "--";
    if (listElement) {
        listElement.innerHTML = `
            <div class="facility-loading" role="status">
                <div class="facility-loading-icon">🍦</div>
                <div>${escapeHtml(message)}</div>
            </div>
        `;
    }
    setFacilityMessage(message);
}

function setFacilityMessage(message, tone = "") {
    const messageElement = document.getElementById("messageArea");
    if (!messageElement) return;
    messageElement.textContent = message;
    messageElement.dataset.tone = tone;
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
    if (["convenience", "supermarket", "ice_cream"].includes(tags.shop) || tags.amenity === "ice_cream" || (tags.amenity === "vending_machine" && /ice_cream/.test(tags.vending || ""))) {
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

    const iceIcons = `🍨 × ${level}`;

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
        currentBtn.addEventListener("click", async () => {
            currentBtn.disabled = true;
            facilitySearchController?.abort();
            try {
                await initializeLocation();
                await loadFacilities();
            } finally {
                currentBtn.disabled = false;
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
            const expanded = sheet.classList.toggle("expanded");
            document.body.classList.toggle("sheet-expanded", expanded);
            sheetHandle.setAttribute("aria-expanded", String(expanded));
            scheduleMapResize(260);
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
        scheduleMapResize(0);
        scheduleMapResize(250);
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
