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
const APP_VERSION = "2.0.0";

// デフォルト初期位置（東京駅：デモ・プライバシー配慮）
const DEFAULT_LAT = 35.681236;
const DEFAULT_LNG = 139.767125;
const DEFAULT_ZOOM = 15;

// 検索・位置情報設定
const SEARCH_RADIUS_OPTIONS = [300, 500, 1000, 1500];
const DEFAULT_SEARCH_RADIUS = 1000;
const SEARCH_RADIUS_STORAGE_KEY = "icemap:search-radius:v1";
const LAST_SEARCH_POSITION_STORAGE_KEY = "icemap:last-search-position:v1";
const MAP_SEARCH_DEBOUNCE = 650;
const LOCATION_TIMEOUT = 8000;
const LOCATION_MAX_AGE = 300000;
const OVERPASS_REQUEST_TIMEOUT = 12000;
const OVERPASS_TOTAL_TIMEOUT = 24000;
const OVERPASS_QUERY_TIMEOUT = 8;
const DISPLAY_LIMIT_PER_CATEGORY = 80;
const DISPLAY_LIMIT_ALL = 120;
const FACILITY_CACHE_TTL = 15 * 60 * 1000;
const RETAIL_CACHE_TTL = 6 * 60 * 60 * 1000;
const FACILITY_CACHE_PREFIX = "icemap:facilities:v3:";
const ICE_RETAIL_SHOPS = new Set([
    "convenience",
    "supermarket",
    "department_store",
    "chemist"
]);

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
let searchAreaCircle = null;

// 現在地座標データ { lat, lng, accuracy }
let currentPosition = null;
let activeSearchPosition = null;
let activeSearchOriginLabel = "現在地";
let searchRadius = DEFAULT_SEARCH_RADIUS;

// 全取得施設データ一覧
let facilities = [];

// マップ上の Leaflet Marker インスタンス一覧
let facilityMarkers = [];

// 現在適用中のフィルター ('all', 'ice', 'drink', 'park', 'toilet', 'aed')
let activeFilter = "ice";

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
let lastSuccessfulUpdate = null;


/*======================================================================
    アプリ初期化エントリーポイント
======================================================================*/
/**
 * 役割: アプリの非同期初期化フローを制御する
 * Version: 1.0.0
 * 処理内容: 前回地点を復元し、未保存時のみinitializeLocationを実行して施設を検索
 * 注意事項: 全体の親となるエントリーポイント。DOMの読み込み完了後に実行される。
 */
document.addEventListener("DOMContentLoaded", initApp);

async function initApp() {
    console.group(`${APP_NAME} v${APP_VERSION}`);
    console.log("[IceMap] Initializing application...");

    try {
        initializeSearchRadius();
        const savedSearchPosition = readSavedSearchPosition();
        await initMap(savedSearchPosition);
        // 通信待ちの前に操作可能にする。
        registerEvents();
        let initialSearchPosition = savedSearchPosition;

        if (savedSearchPosition) {
            activeSearchPosition = savedSearchPosition;
            followUser = false;
            updateSearchOriginLabel("前回の場所");
            showLoading(false);
        } else {
            initialSearchPosition = await initializeLocation({ fallbackToDefault: true });
        }

        // 地図は表示したまま、施設を段階的に取得する。
        await loadFacilities(initialSearchPosition);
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
 * 処理内容: Leaflet生成、前回地点または東京駅の初期表示、OSMタイルのロード、コントロール追加
 * 注意事項: 位置情報取得やAPI呼び出しはこの関数内で行わないこと。
 */
async function initMap(initialPosition = null) {
    console.log("[IceMap] Creating map instance...");

    //----------------------------------------------------------
    // Leafletマップ作成
    //----------------------------------------------------------
    map = L.map("map", {
        zoomControl: false,
        preferCanvas: true
    });

    //----------------------------------------------------------
    // 初期表示位置（前回地点がなければ東京駅）
    //----------------------------------------------------------
    map.setView(
        initialPosition
            ? [initialPosition.lat, initialPosition.lng]
            : [DEFAULT_LAT, DEFAULT_LNG],
        initialPosition ? DEFAULT_ZOOM : 12
    );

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
        facilitySearchController?.abort();
        updateDataFreshness("移動先を確認中", "loading");
        if (window.matchMedia("(max-width: 899px)").matches) {
            setSheetExpanded(false);
        }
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

function initializeSearchRadius() {
    try {
        const savedRadius = Number(localStorage.getItem(SEARCH_RADIUS_STORAGE_KEY));
        if (SEARCH_RADIUS_OPTIONS.includes(savedRadius)) {
            searchRadius = savedRadius;
        }
    } catch {
        searchRadius = DEFAULT_SEARCH_RADIUS;
    }
    updateSearchRadiusUi();
}

function readSavedSearchPosition() {
    try {
        const saved = JSON.parse(localStorage.getItem(LAST_SEARCH_POSITION_STORAGE_KEY));
        const lat = Number(saved?.lat);
        const lng = Number(saved?.lng);
        if (
            !Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            lat < -90 ||
            lat > 90 ||
            lng < -180 ||
            lng > 180
        ) {
            return null;
        }
        return { lat, lng, accuracy: 0 };
    } catch {
        return null;
    }
}

function saveSearchPosition(position) {
    if (!position) return;
    const lat = Number(position.lat);
    const lng = Number(position.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    try {
        localStorage.setItem(LAST_SEARCH_POSITION_STORAGE_KEY, JSON.stringify({
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6))
        }));
    } catch {
        // 保存できない環境では現在のタブ内だけで検索位置を維持する。
    }
}

function updateSearchRadiusUi() {
    const radiusSelect = document.getElementById("radiusSelect");
    const radiusLabel = document.getElementById("searchRadiusLabel");
    if (radiusSelect) radiusSelect.value = String(searchRadius);
    if (radiusLabel) {
        radiusLabel.textContent = `この場所から${formatSearchRadius(searchRadius)}`;
    }
}

function formatSearchRadius(radius) {
    if (radius >= 1000) {
        const kilometers = radius / 1000;
        return `${Number.isInteger(kilometers) ? kilometers : kilometers.toFixed(1)}km`;
    }
    return `${radius}m`;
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

        updateSearchOriginLabel("地図中央");
        showToast(`地図中央から${formatSearchRadius(searchRadius)}圏内を検索します。`);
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
 * 注意事項: watchPositionは使用せず、初回または現在地ボタン操作時だけ取得する。
 */
async function initializeLocation({ fallbackToDefault = false } = {}) {
    console.log("[IceMap] Requesting current location...");
    showLoading(true, "現在地を取得しています...");

    if (!navigator.geolocation) {
        console.warn("[IceMap] Geolocation API is not supported.");
        const fallbackPosition = fallbackToDefault
            ? { lat: DEFAULT_LAT, lng: DEFAULT_LNG, accuracy: 0 }
            : activeSearchPosition;
        if (fallbackToDefault) {
            followUser = false;
            updateSearchOriginLabel("東京駅");
            map?.setView([fallbackPosition.lat, fallbackPosition.lng], DEFAULT_ZOOM);
            showToast("位置情報に対応していないため、標準位置を表示します。");
        } else {
            showToast("現在地を取得できないため、表示中の場所を維持します。");
        }
        showLoading(false);
        return fallbackPosition;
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
                updateSearchOriginLabel("現在地");

                // マーカー描画とカメラ移動
                updateUserMarker();
                moveToCurrentLocation();

                showLoading(false);
                resolve(currentPosition);
            },
            // エラー時
            (error) => {
                console.warn("[IceMap] Geolocation failed:", error.code, error.message);
                const fallbackPosition = fallbackToDefault
                    ? { lat: DEFAULT_LAT, lng: DEFAULT_LNG, accuracy: 0 }
                    : activeSearchPosition;

                switch (error.code) {
                    case error.PERMISSION_DENIED:
                        showToast(
                            fallbackToDefault
                                ? "位置情報の利用が許可されませんでした。標準位置を表示します。"
                                : "位置情報の利用が許可されませんでした。表示中の場所を維持します。"
                        );
                        break;
                    case error.POSITION_UNAVAILABLE:
                        showToast(
                            fallbackToDefault
                                ? "現在地を取得できませんでした。標準位置を表示します。"
                                : "現在地を取得できませんでした。表示中の場所を維持します。"
                        );
                        break;
                    case error.TIMEOUT:
                        showToast("位置情報の取得がタイムアウトしました。");
                        break;
                    default:
                        showToast("位置情報を取得できませんでした。");
                        break;
                }

                if (fallbackToDefault && fallbackPosition) {
                    followUser = false;
                    updateSearchOriginLabel("東京駅");
                    map?.setView([fallbackPosition.lat, fallbackPosition.lng], DEFAULT_ZOOM);
                }
                showLoading(false);
                resolve(fallbackPosition);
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

        userMarker.bindPopup("<strong>現在地</strong>");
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
    const radius = searchRadius;
    activeSearchPosition = {
        lat,
        lng,
        accuracy: searchPosition.accuracy || 0
    };
    saveSearchPosition(activeSearchPosition);
    const cachedIceSegment = readFacilityCache(lat, lng, "ice", radius);
    const cachedRetailSegment = readFacilityCache(lat, lng, "retail", radius);
    const legacyRetailFacilities = cachedIceSegment.filter(isRetailFacility);
    const cachedIceFacilities = cachedIceSegment.filter((facility) =>
        !isRetailFacility(facility)
    );
    const cachedRetailFacilities = deduplicateFacilities([
        ...cachedRetailSegment,
        ...legacyRetailFacilities
    ]);
    const cachedSupportFacilities = readFacilityCache(lat, lng, "support", radius);
    if (
        !hasFacilityCacheRecord(lat, lng, "retail", radius) &&
        legacyRetailFacilities.length > 0
    ) {
        saveFacilityCache(lat, lng, "retail", legacyRetailFacilities, radius);
    }
    const officialFacilities = getOfficialFacilities(lat, lng, radius);
    const segmentFacilities = {
        ice: cachedIceFacilities,
        retail: cachedRetailFacilities,
        support: cachedSupportFacilities
    };

    const applyFacilities = () => {
        facilities = deduplicateFacilities(
            refreshFacilityDistances([
                ...officialFacilities,
                ...segmentFacilities.ice,
                ...segmentFacilities.retail,
                ...segmentFacilities.support
            ], lat, lng, radius)
        );
        renderFacilities();
    };

    const cachedFacilities = deduplicateFacilities([
        ...officialFacilities,
        ...cachedIceFacilities,
        ...cachedRetailFacilities,
        ...cachedSupportFacilities
    ]);

    updateSearchArea(searchPosition, radius);
    updateDataFreshness("検索中", "loading");

    if (cachedFacilities.length > 0) {
        facilities = refreshFacilityDistances(cachedFacilities, lat, lng, radius);
        renderFacilities();
        setFacilityMessage("保存済みの結果を表示しながら、最新情報を確認しています。");
    } else {
        clearFacilityDisplay(`${formatSearchRadius(radius)}以内を検索しています…`);
    }

    try {
        const loadSegment = async (key, query, cacheSegment) => {
            const data = await fetchOverpass(query, signal);
            if (signal.aborted || requestId !== facilityRequestId || !data) {
                return false;
            }

            const normalized = normalizeFacilities(
                data.elements,
                lat,
                lng,
                data?.osm3s?.timestamp_osm_base || "",
                radius
            );
            segmentFacilities[key] = normalized;
            saveFacilityCache(lat, lng, cacheSegment, normalized, radius);
            applyFacilities();
            return true;
        };

        const retailTask = loadSegment(
            "retail",
            buildRetailQuery(lat, lng, radius),
            "retail"
        );
        const iceTask = loadSegment(
            "ice",
            buildIceQuery(lat, lng, radius),
            "ice"
        );
        const supportTask = Promise.race([retailTask, iceTask]).then(() => {
            if (signal.aborted || requestId !== facilityRequestId) return false;
            return loadSegment(
                "support",
                buildSupportQuery(lat, lng, radius),
                "support"
            );
        });

        const [retailSuccess, iceSuccess, supportSuccess] = await Promise.all([
            retailTask,
            iceTask,
            supportTask
        ]);
        if (signal.aborted || requestId !== facilityRequestId) return;

        const iceCount = facilities.filter((facility) =>
            facility.categories?.includes("ice")
        ).length;
        const anyRemoteSuccess = retailSuccess || iceSuccess || supportSuccess;

        if (anyRemoteSuccess) {
            lastSuccessfulUpdate = Date.now();
        }

        if (retailSuccess && iceSuccess && supportSuccess) {
            updateDataFreshness(`${formatClock(lastSuccessfulUpdate)} 更新`, "success");
            setFacilityMessage(
                iceCount > 0
                    ? `${formatSearchRadius(radius)}以内のアイス候補を${iceCount}件見つけました。`
                    : `${formatSearchRadius(radius)}以内に登録済みのアイス候補は見つかりませんでした。`
            );
        } else if (retailSuccess || iceSuccess) {
            const unavailableLabels = [
                !retailSuccess ? "コンビニ等" : "",
                !iceSuccess ? "専門店" : "",
                !supportSuccess ? "補助スポット" : ""
            ].filter(Boolean);
            updateDataFreshness("一部は保存済み", "warning");
            setFacilityMessage(
                `アイス候補を${iceCount}件表示中。${unavailableLabels.join("・")}は取得できなかったため、保存済み情報があれば併用しています。`,
                "warning"
            );
        } else if (supportSuccess) {
            updateDataFreshness("アイス情報を取得できず", "warning");
            setFacilityMessage(
                "アイス情報を取得できませんでした。補助スポットのみ最新情報で表示しています。",
                "warning"
            );
        } else if (facilities.length > 0) {
            updateDataFreshness("保存済みデータ", "warning");
            setFacilityMessage(
                "通信に失敗したため、保存済みまたは公式の情報を表示しています。地図を少し待ってから再度動かしてください。",
                "warning"
            );
        } else {
            updateDataFreshness("通信エラー", "error");
            setFacilityMessage(
                "情報を取得できませんでした。通信状態を確認して地図を動かすか、現在地ボタンで再検索してください。",
                "warning"
            );
        }
    } finally {
        if (requestId === facilityRequestId) {
            facilitiesLoading = false;
        }
    }
}
function buildIceQuery(lat, lng, radius = searchRadius) {
    return `
[out:json][timeout:${OVERPASS_QUERY_TIMEOUT}];
(
  nwr["shop"="ice_cream"](around:${radius},${lat},${lng});
  nwr["amenity"="ice_cream"](around:${radius},${lat},${lng});
  nwr["cuisine"~"ice_cream|frozen_yogurt",i](around:${radius},${lat},${lng});
  nwr["ice_cream"="yes"](around:${radius},${lat},${lng});
  node["amenity"="vending_machine"]["vending"~"(^|;)ice_cream(;|$)",i](around:${radius},${lat},${lng});
);
out center;
    `.trim();
}

function buildRetailQuery(lat, lng, radius = searchRadius) {
    return `
[out:json][timeout:${OVERPASS_QUERY_TIMEOUT}];
(
  nwr["shop"~"^(convenience|supermarket|department_store|chemist)$"](around:${radius},${lat},${lng});
  nwr["amenity"="pharmacy"](around:${radius},${lat},${lng});
);
out center;
    `.trim();
}

function buildSupportQuery(lat, lng, radius = searchRadius) {
    return `
[out:json][timeout:${OVERPASS_QUERY_TIMEOUT}];
(
  nwr["amenity"="drinking_water"](around:${radius},${lat},${lng});
  node["amenity"="vending_machine"]["vending"~"(^|;)(drinks|water)(;|$)",i](around:${radius},${lat},${lng});
  nwr["leisure"="park"](around:${radius},${lat},${lng});
  nwr["amenity"="shelter"](around:${radius},${lat},${lng});
  nwr["amenity"="toilets"](around:${radius},${lat},${lng});
  nwr["emergency"="defibrillator"](around:${radius},${lat},${lng});
);
out center;
    `.trim();
}

async function fetchOverpass(query, externalSignal) {
    // 共有APIへの負荷を抑え、失敗したときだけ次のミラーへ進む。
    const groupController = new AbortController();
    const abortFromExternal = () => groupController.abort();
    const totalTimeoutId = setTimeout(() => groupController.abort(), OVERPASS_TOTAL_TIMEOUT);
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });

    try {
        for (const endpoint of OVERPASS_ENDPOINTS) {
            if (groupController.signal.aborted) return null;
            try {
                return await requestOverpass(endpoint, query, groupController.signal);
            } catch (error) {
                if (groupController.signal.aborted) return null;
            }
        }
    } finally {
        clearTimeout(totalTimeoutId);
        externalSignal?.removeEventListener("abort", abortFromExternal);
    }

    console.warn("[IceMap] All Overpass endpoints failed.");
    return null;
}

async function requestOverpass(endpoint, query, externalSignal) {
    const controller = new AbortController();
    const abortFromExternal = () => controller.abort();
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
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
        if (data.remark && /runtime error|timed out|out of memory/i.test(data.remark)) {
            throw new Error(`Incomplete Overpass response: ${data.remark}`);
        }
        return data;
    } catch (error) {
        if (!externalSignal?.aborted) {
            const reason = error.name === "AbortError" ? "timeout" : error.message;
            console.warn(`[IceMap] Endpoint failed (${reason}): ${endpoint}`);
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
        externalSignal?.removeEventListener("abort", abortFromExternal);
    }
}
function normalizeFacilities(elements = [], originLat, originLng, sourceUpdatedAt = "", radius = searchRadius) {
    return elements.map((element) => {
        const facilityLat = element.lat ?? element.center?.lat;
        const facilityLng = element.lon ?? element.center?.lon;
        const tags = element.tags || {};
        const categories = determineCategories(tags);
        const category = categories[0];
        const distance = calculateDistance(originLat, originLng, facilityLat, facilityLng);
        const address = buildAddress(tags);
        const registeredName = tags["name:ja"] || tags.name || "";
        const name = registeredName || tags.brand || tags.operator || `${category.name}（名称未登録）`;
        const nameSource = registeredName
            ? "name"
            : tags.brand
                ? "brand"
                : tags.operator
                    ? "operator"
                    : "generated";

        return {
            id: `${element.type}-${element.id}`,
            sourceId: `osm:${element.type}/${element.id}`,
            lat: facilityLat,
            lng: facilityLng,
            tags,
            categories: categories.map((item) => item.key),
            categoryMeta: Object.fromEntries(categories.map((item) => [item.key, item])),
            category: category.key,
            categoryName: category.name,
            icon: category.icon,
            color: category.color,
            confidence: category.confidence || "",
            confidenceLabel: category.confidenceLabel || "",
            name,
            nameSource,
            address,
            openingHours: tags.opening_hours || "",
            sourceName: "OpenStreetMap",
            sourceUpdatedAt,
            sourceUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
            officialDesignation: false,
            distance,
            walkMinutes: Math.max(1, Math.round(distance / 80))
        };
    }).filter((facility) =>
        Number.isFinite(facility.lat) &&
        Number.isFinite(facility.lng) &&
        Number.isFinite(facility.distance) &&
        facility.distance <= radius &&
        isUsableOsmFacility(facility.tags)
    );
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
                <div class="facility-loading-icon">ICE</div>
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

function updateDataFreshness(text, tone = "") {
    const element = document.getElementById("dataFreshness");
    if (!element) return;
    element.textContent = text;
    element.dataset.tone = tone;
}

function updateSearchArea(position, radius = searchRadius) {
    if (!map || !position) return;
    const latlng = [position.lat, position.lng];

    if (!searchAreaCircle) {
        searchAreaCircle = L.circle(latlng, {
            radius,
            color: "#49b7ff",
            weight: 2,
            dashArray: "7 9",
            fillColor: "#49b7ff",
            fillOpacity: 0.045,
            interactive: false
        }).addTo(map);
    } else {
        searchAreaCircle.setLatLng(latlng);
        searchAreaCircle.setRadius(radius);
    }
}

function facilityCacheKey(lat, lng, segment, radius = searchRadius) {
    return `${FACILITY_CACHE_PREFIX}${lat.toFixed(3)}:${lng.toFixed(3)}:${radius}:${segment}`;
}

function facilityCacheStorage(segment) {
    return segment === "retail" ? localStorage : sessionStorage;
}

function hasFacilityCacheRecord(lat, lng, segment, radius = searchRadius) {
    try {
        return facilityCacheStorage(segment).getItem(
            facilityCacheKey(lat, lng, segment, radius)
        ) !== null;
    } catch {
        return false;
    }
}

function readFacilityCache(lat, lng, segment, radius = searchRadius) {
    try {
        const key = facilityCacheKey(lat, lng, segment, radius);
        const storage = facilityCacheStorage(segment);
        const cacheTtl = segment === "retail" ? RETAIL_CACHE_TTL : FACILITY_CACHE_TTL;
        const raw = storage.getItem(key);
        if (!raw) return [];
        const record = JSON.parse(raw);
        if (!record?.savedAt || Date.now() - record.savedAt > cacheTtl) {
            storage.removeItem(key);
            return [];
        }
        return Array.isArray(record.facilities) ? record.facilities : [];
    } catch {
        return [];
    }
}

function saveFacilityCache(lat, lng, segment, nextFacilities, radius = searchRadius) {
    try {
        const storage = facilityCacheStorage(segment);
        storage.setItem(facilityCacheKey(lat, lng, segment, radius), JSON.stringify({
            savedAt: Date.now(),
            facilities: nextFacilities
        }));
    } catch (error) {
        console.warn("[IceMap] Facility cache could not be saved.", error);
    }
}

function refreshFacilityDistances(nextFacilities, originLat, originLng, radius = searchRadius) {
    return nextFacilities.map((facility) => {
        const distance = calculateDistance(originLat, originLng, facility.lat, facility.lng);
        return {
            ...facility,
            distance,
            walkMinutes: Math.max(1, Math.round(distance / 80))
        };
    }).filter((facility) =>
        Number.isFinite(facility.distance) && facility.distance <= radius
    );
}

function getOfficialFacilities(originLat, originLng, radius = searchRadius) {
    if (typeof FACILITIES === "undefined" || !Array.isArray(FACILITIES)) return [];

    return FACILITIES.map((entry) => {
        const distance = calculateDistance(originLat, originLng, entry.lat, entry.lng);
        return {
            id: `official-${entry.id}`,
            sourceId: `toyota:${entry.id}`,
            lat: entry.lat,
            lng: entry.lng,
            tags: {},
            categories: ["park"],
            categoryMeta: {
                park: {
                    key: "park",
                    name: "公式クーリングシェルター",
                    icon: "COOL",
                    color: "#26765d",
                    confidence: "official",
                    confidenceLabel: "自治体公式"
                }
            },
            category: "park",
            categoryName: "公式クーリングシェルター",
            icon: "COOL",
            color: "#26765d",
            confidence: "official",
            confidenceLabel: "自治体公式",
            name: entry.name,
            nameSource: "official",
            address: entry.address || "",
            openingHours: entry.openingHoursText || "",
            closedDays: entry.closedDays || "",
            sourceName: entry.sourceName,
            sourceUpdatedAt: entry.sourceUpdatedAt,
            sourceUrl: entry.sourceUrl,
            officialDesignation: true,
            distance,
            walkMinutes: Math.max(1, Math.round(distance / 80))
        };
    }).filter((facility) => facility.distance <= radius);
}

function deduplicateFacilities(nextFacilities) {
    const bySourceId = new Map();

    nextFacilities.forEach((facility) => {
        const sourceKey = facility.sourceId || facility.id;
        const existing = bySourceId.get(sourceKey);
        if (!existing || compareFacilityQuality(facility, existing) > 0) {
            bySourceId.set(sourceKey, facility);
        }
    });

    const deduplicated = [];
    Array.from(bySourceId.values())
        .sort((a, b) => a.distance - b.distance)
        .forEach((facility) => {
            const nameKey = normalizeFacilityName(facility.name);
            const duplicateIndex = deduplicated.findIndex((existing) =>
                nameKey &&
                ["name", "official"].includes(facility.nameSource) &&
                ["name", "official"].includes(existing.nameSource) &&
                nameKey === normalizeFacilityName(existing.name) &&
                facility.categories.some((category) => existing.categories.includes(category)) &&
                calculateDistance(facility.lat, facility.lng, existing.lat, existing.lng) <= 25
            );

            if (duplicateIndex === -1) {
                deduplicated.push(facility);
                return;
            }

            const existing = deduplicated[duplicateIndex];
            const richer = compareFacilityQuality(facility, existing) > 0
                ? facility
                : existing;
            deduplicated[duplicateIndex] = {
                ...richer,
                categories: Array.from(new Set([...existing.categories, ...facility.categories])),
                categoryMeta: richer === facility
                    ? {
                        ...(existing.categoryMeta || {}),
                        ...(facility.categoryMeta || {})
                    }
                    : {
                        ...(facility.categoryMeta || {}),
                        ...(existing.categoryMeta || {})
                    }
            };
        });

    return deduplicated.sort((a, b) => a.distance - b.distance);
}

function normalizeFacilityName(value = "") {
    return String(value)
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/[・･\-ー＿_]/g, "");
}

function facilityDetailScore(facility) {
    return [
        facility.officialDesignation ? 8 : 0,
        facility.confidence === "confirmed" ? 4 : 0,
        facility.name && !facility.name.includes("名称未登録") ? 2 : 0,
        facility.address ? 1 : 0,
        facility.openingHours ? 1 : 0,
        facility.sourceUpdatedAt ? 1 : 0
    ].reduce((sum, score) => sum + score, 0);
}

function compareFacilityQuality(left, right) {
    const detailDifference = facilityDetailScore(left) - facilityDetailScore(right);
    if (detailDifference !== 0) return detailDifference;
    return facilityTimestamp(left) - facilityTimestamp(right);
}

function facilityTimestamp(facility) {
    const timestamp = Date.parse(facility.sourceUpdatedAt || "");
    return Number.isFinite(timestamp) ? timestamp : 0;
}

function isRetailFacility(facility) {
    return isIceRetailTags(facility?.tags);
}

function isIceRetailTags(tags = {}) {
    return ICE_RETAIL_SHOPS.has(tags.shop) || tags.amenity === "pharmacy";
}

function isUsableOsmFacility(tags = {}) {
    const access = String(tags.access || "").toLowerCase();
    return !["no", "private"].includes(access) &&
        tags.disused !== "yes" &&
        tags.abandoned !== "yes" &&
        tags.shop !== "vacant";
}

function formatClock(timestamp) {
    if (!timestamp) return "最新";
    return new Intl.DateTimeFormat("ja-JP", {
        hour: "2-digit",
        minute: "2-digit"
    }).format(timestamp);
}

function buildAddress(tags = {}) {
    if (tags["addr:full"]) return tags["addr:full"];
    return [
        tags["addr:province"],
        tags["addr:city"],
        tags["addr:suburb"],
        tags["addr:quarter"],
        tags["addr:street"],
        tags["addr:housenumber"]
    ].filter(Boolean).join("");
}
/*======================================================================
    カテゴリ判別ヘルパー
======================================================================*/
/**
 * 役割: OSMタグ情報からカテゴリ・アイコン・カラーを判定する
 * Version: 1.0.0
 */
function determineCategories(tags = {}) {
    const categories = [];
    const cuisine = String(tags.cuisine || "");
    const vending = String(tags.vending || "");
    const explicitIce =
        tags.shop === "ice_cream" ||
        tags.amenity === "ice_cream" ||
        tags.ice_cream === "yes" ||
        tokenListIncludes(cuisine, "ice_cream") ||
        tokenListIncludes(cuisine, "frozen_yogurt") ||
        (tags.amenity === "vending_machine" && tokenListIncludes(vending, "ice_cream"));
    const likelyIce = isIceRetailTags(tags);

    if (explicitIce || likelyIce) {
        categories.push({
            key: "ice",
            name: explicitIce ? "アイス専門・明記あり" : "アイス販売候補",
            icon: "ICE",
            color: explicitIce ? "#a9364a" : "#176f9f",
            confidence: explicitIce ? "confirmed" : "likely",
            confidenceLabel: explicitIce ? "専門・明記あり" : "販売候補"
        });
    }
    if (
        tags.amenity === "drinking_water" ||
        (tags.amenity === "vending_machine" &&
            (tokenListIncludes(vending, "drinks") || tokenListIncludes(vending, "water")))
    ) {
        categories.push({ key: "drink", name: "給水・飲料", icon: "H₂O", color: "#315f83" });
    }
    if (tags.leisure === "park" || tags.amenity === "shelter") {
        categories.push({ key: "park", name: "休憩スポット", icon: "REST", color: "#26765d" });
    }
    if (tags.amenity === "toilets") {
        categories.push({ key: "toilet", name: "トイレ", icon: "WC", color: "#63458f" });
    }
    if (tags.emergency === "defibrillator") {
        categories.push({ key: "aed", name: "AED", icon: "AED", color: "#a82d45" });
    }

    return categories.length > 0
        ? categories
        : [{ key: "other", name: "スポット", icon: "SPOT", color: "#527083" }];
}

function tokenListIncludes(value, token) {
    return String(value)
        .split(";")
        .map((part) => part.trim().toLowerCase())
        .includes(token);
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
 * 注意事項: マーカータップでは施設名と距離をポップアップ表示する。
 */
function createFacilityMarkers() {
    if (!map) return;

    facilityMarkers.forEach((m) => map.removeLayer(m));
    facilityMarkers = [];

    const filtered = getFilteredFacilities();

    filtered.forEach((facility) => {
        const presentation = getFacilityPresentation(facility);
        const customIcon = L.divIcon({
            className: "custom-map-pin",
            html: `<div class="map-pin" style="--pin-color:${presentation.color}"><span>${escapeHtml(presentation.icon)}</span></div>`,
            iconSize: [44, 44],
            iconAnchor: [22, 42],
            popupAnchor: [0, -36]
        });

        const marker = L.marker([facility.lat, facility.lng], {
            icon: customIcon,
            title: facility.name,
            alt: `${facility.name}の地図マーカー`
        }).addTo(map);
        const markerElement = marker.getElement();
        markerElement?.setAttribute("aria-label", facility.name);
        markerElement?.setAttribute("title", facility.name);
        const popup = document.createElement("div");
        popup.className = "ice-popup";
        popup.innerHTML = `
            <div class="ice-popup-kicker">${escapeHtml(presentation.name)}</div>
            <strong>${escapeHtml(facility.name)}</strong>
            <div class="ice-popup-meta">直線 ${formatDistance(facility.distance)}・徒歩目安 約${facility.walkMinutes}分</div>
        `;
        marker.bindPopup(popup);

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

    const matching = getMatchingFacilities();
    const filtered = getFilteredFacilities();
    listElement.innerHTML = "";
    updateSheetTitle();

    if (countElement) {
        countElement.textContent = matching.length > filtered.length
            ? `${filtered.length}/${matching.length}件`
            : `${filtered.length}件`;
    }

    if (filtered.length === 0) {
        listElement.innerHTML = `
            <div class="empty-results">
                <div>
                    <span class="facility-card-icon">ICE</span>
                    <strong>この${formatSearchRadius(searchRadius)}圏内では見つかりませんでした</strong>
                    地図を動かすと、その中央から自動でもう一度探します。
                </div>
            </div>
        `;
        return;
    }

    filtered.forEach((facility) => {
        const presentation = getFacilityPresentation(facility);
        const card = document.createElement("article");
        card.className = "facility-card";
        card.id = `card-${facility.id}`;
        card.style.setProperty("--facility-color", presentation.color);
        const detailLines = [
            facility.address || "",
            facility.openingHours
                ? `${facility.officialDesignation ? "開放" : "営業時間"}: ${facility.openingHours}`
                : "",
            facility.closedDays ? `休止日: ${facility.closedDays}` : ""
        ].filter(Boolean);
        const confidenceClass = presentation.confidence === "likely" ? "likely" : "";
        const confidenceChip = presentation.confidenceLabel
            ? `<span class="accuracy-chip ${confidenceClass}">${escapeHtml(presentation.confidenceLabel)}</span>`
            : "";
        const sourceDate = formatSourceDate(facility.sourceUpdatedAt);
        const sourceLabel = [
            facility.sourceName || "出典",
            sourceDate ? `${sourceDate}更新` : ""
        ].filter(Boolean).join("・");
        const sourceLink = facility.sourceUrl
            ? `<a class="facility-source" href="${escapeHtml(facility.sourceUrl)}" target="_blank" rel="noopener noreferrer">出典: ${escapeHtml(sourceLabel)}</a>`
            : "";

        card.innerHTML = `
            <span class="facility-card-icon" aria-hidden="true">${escapeHtml(presentation.icon)}</span>
            <div class="facility-card-body">
                <div class="facility-card-kicker">
                    <span>${escapeHtml(presentation.name)}</span>
                    ${confidenceChip}
                </div>
                <h3 class="facility-card-name">${escapeHtml(facility.name)}</h3>
                <div class="facility-card-meta">
                    <span class="facility-card-distance">直線 ${formatDistance(facility.distance)}</span>
                    <span>徒歩目安 約${facility.walkMinutes}分</span>
                </div>
                ${detailLines.map((line) => `<div class="facility-card-detail">${escapeHtml(line)}</div>`).join("")}
                ${sourceLink}
            </div>
            <div class="facility-card-actions">
                <button type="button" class="nav-btn" aria-label="${escapeHtml(facility.name)}までナビを開く">ナビ</button>
            </div>
        `;

        card.querySelector(".nav-btn")?.addEventListener("click", () => {
            openRouteNavigation(facility.lat, facility.lng, facility.name);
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
    const matching = getMatchingFacilities();
    const limit = activeFilter === "all" ? DISPLAY_LIMIT_ALL : DISPLAY_LIMIT_PER_CATEGORY;
    return matching.slice(0, limit);
}

function getMatchingFacilities() {
    if (activeFilter === "all") return facilities;
    return facilities.filter((facility) => facility.categories?.includes(activeFilter));
}

function getFacilityPresentation(facility) {
    const presentationKey = activeFilter !== "all" && facility.categories?.includes(activeFilter)
        ? activeFilter
        : facility.category;
    return facility.categoryMeta?.[presentationKey] || {
        key: facility.category,
        name: facility.categoryName,
        icon: facility.icon,
        color: facility.color,
        confidence: facility.confidence || "",
        confidenceLabel: facility.confidenceLabel || ""
    };
}

function updateSheetTitle() {
    const titleElement = document.getElementById("sheetTitle");
    if (!titleElement) return;
    const titles = {
        all: "近くのスポット",
        ice: "近くのアイススポット",
        drink: "近くの給水・飲料",
        park: "近くの休憩スポット",
        toilet: "近くのトイレ",
        aed: "近くのAED"
    };
    titleElement.textContent = titles[activeFilter] || "近くのスポット";
}

function formatDistance(distance) {
    return distance < 1000 ? `${distance}m` : `${(distance / 1000).toFixed(1)}km`;
}

function formatSourceDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("ja-JP", {
        year: "numeric",
        month: "numeric",
        day: "numeric"
    }).format(date);
}


/*======================================================================
    カードハイライト処理
======================================================================*/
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

function updateSearchOriginLabel(originLabel) {
    activeSearchOriginLabel = originLabel;
    updateLocationHeaderName(
        `${originLabel}から${formatSearchRadius(searchRadius)}`
    );
}

function setSheetExpanded(expanded) {
    const sheet = document.getElementById("sheet");
    const sheetHandle = document.getElementById("sheetHandle");
    if (!sheet || !sheetHandle) return;

    sheet.classList.toggle("expanded", expanded);
    document.body.classList.toggle("sheet-expanded", expanded);
    sheetHandle.setAttribute("aria-expanded", String(expanded));
    sheetHandle.setAttribute(
        "aria-label",
        expanded ? "施設一覧を閉じる" : "施設一覧を開く"
    );
    scheduleMapResize(260);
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
            draggedMapPendingSearch = false;
            clearTimeout(dragSearchTimer);
            facilitySearchController?.abort();
            try {
                const location = await initializeLocation({ fallbackToDefault: false });
                await loadFacilities(location);
            } finally {
                currentBtn.disabled = false;
            }
        });
    }

    //----------------------------------------------------------
    // 2. 検索半径の変更
    //----------------------------------------------------------
    const radiusSelect = document.getElementById("radiusSelect");
    if (radiusSelect) {
        radiusSelect.addEventListener("change", () => {
            const nextRadius = Number(radiusSelect.value);
            if (!SEARCH_RADIUS_OPTIONS.includes(nextRadius) || nextRadius === searchRadius) {
                updateSearchRadiusUi();
                return;
            }

            searchRadius = nextRadius;
            try {
                localStorage.setItem(SEARCH_RADIUS_STORAGE_KEY, String(searchRadius));
            } catch {
                // 保存できない環境でも現在のタブでは変更を維持する。
            }

            updateSearchRadiusUi();
            updateSearchOriginLabel(activeSearchOriginLabel);
            setSheetExpanded(false);
            clearTimeout(dragSearchTimer);
            draggedMapPendingSearch = false;
            facilitySearchController?.abort();
            const mapCenter = !followUser && map
                ? map.getCenter()
                : null;
            const searchPosition = mapCenter
                ? { lat: mapCenter.lat, lng: mapCenter.lng, accuracy: 0 }
                : activeSearchPosition || currentPosition;
            if (mapCenter) updateSearchOriginLabel("地図中央");
            showToast(`${formatSearchRadius(searchRadius)}の範囲で探し直します。`);
            loadFacilities(searchPosition);
        });
    }

    //----------------------------------------------------------
    // 3. フィルターチップ切り替え
    //----------------------------------------------------------
    const filterChips = document.querySelectorAll("#filterBar .chip");
    filterChips.forEach((chip) => {
        chip.addEventListener("click", () => {
            filterChips.forEach((item) => {
                item.classList.remove("active");
                item.setAttribute("aria-pressed", "false");
            });
            chip.classList.add("active");
            chip.setAttribute("aria-pressed", "true");

            activeFilter = chip.dataset.filter || "all";
            console.log(`[IceMap] Active filter changed to: ${activeFilter}`);

            // 再描画
            createFacilityMarkers();
            createFacilityCards();
        });
    });

    //----------------------------------------------------------
    // 4. ボトムシートの開閉（タップ時）
    //----------------------------------------------------------
    const sheetHandle = document.getElementById("sheetHandle");
    const sheet = document.getElementById("sheet");
    if (sheetHandle && sheet) {
        sheetHandle.addEventListener("click", () => {
            setSheetExpanded(!sheet.classList.contains("expanded"));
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
    const backgroundElements = document.querySelectorAll(
        "body > :not(#loadingScreen):not(script)"
    );

    if (show) {
        const textElem = loadingScreen.querySelector("h2");
        if (textElem) textElem.textContent = message;
        loadingScreen.style.display = "flex";
        loadingScreen.setAttribute("aria-hidden", "false");
        loadingScreen.setAttribute("aria-busy", "true");
        document.body.setAttribute("aria-busy", "true");
        backgroundElements.forEach((element) => {
            element.inert = true;
        });
    } else {
        loadingScreen.style.display = "none";
        loadingScreen.setAttribute("aria-hidden", "true");
        loadingScreen.setAttribute("aria-busy", "false");
        document.body.setAttribute("aria-busy", "false");
        backgroundElements.forEach((element) => {
            element.inert = false;
        });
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
