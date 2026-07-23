/*======================================================================
    IceMap Version 1

    アイス・給水・休憩・トイレ・AEDを探し、
    夏の外出を快適にする地図アプリ。

    Version 1では全処理をこのファイルに置く。
    各関数は「取得」「描画」「移動」など、一つの役割だけを担当する。
======================================================================*/

"use strict";

/*======================================================================
    定数
======================================================================*/

const APP_NAME = "IceMap";
const APP_VERSION = "1.0.0";

const DEFAULT_POSITION = Object.freeze({
    lat: 35.681236,
    lng: 139.767125
});

const DEFAULT_ZOOM = 16;
const INITIAL_ZOOM = 14;
const SEARCH_RADIUS_METERS = 1000;
const LOCATION_TIMEOUT_MS = 10000;
const LOCATION_MAX_AGE_MS = 300000;
const OVERPASS_API_URL = "https://overpass-api.de/api/interpreter";

/**
 * UI表示と内部値の唯一の対応表。
 * HTMLのdata-filterも、このkeyに合わせる。
 */
const FACILITY_CATEGORIES = Object.freeze({
    ice: Object.freeze({ label: "アイス", icon: "🍦" }),
    drink: Object.freeze({ label: "給水", icon: "🥤" }),
    rest: Object.freeze({ label: "休憩", icon: "🌳" }),
    toilet: Object.freeze({ label: "トイレ", icon: "🚻" }),
    aed: Object.freeze({ label: "AED", icon: "❤️" })
});

/*======================================================================
    アプリ状態
======================================================================*/

let map = null;
let userMarker = null;
let accuracyCircle = null;
let currentPosition = null;
let facilities = [];
let facilityMarkers = [];
let selectedFacility = null;
let activeFilter = "all";
let toastTimer = null;

/*======================================================================
    DOM参照
======================================================================*/

const elements = {
    map: document.getElementById("map"),
    currentLocationName: document.getElementById("currentLocationName"),
    filterBar: document.getElementById("filterBar"),
    currentLocationBtn: document.getElementById("currentLocationBtn"),
    sheet: document.getElementById("sheet"),
    sheetHandle: document.getElementById("sheetHandle"),
    spotCount: document.getElementById("spotCount"),
    messageArea: document.getElementById("messageArea"),
    cardList: document.getElementById("cardList"),
    toast: document.getElementById("toast"),
    facilityModal: document.getElementById("facilityModal"),
    facilityDetail: document.getElementById("facilityDetail"),
    startNavigationBtn: document.getElementById("startNavigationBtn"),
    facilityCloseBtn: document.getElementById("facilityCloseBtn"),
    loadingScreen: document.getElementById("loadingScreen"),
    loadingTitle: document.getElementById("loadingTitle"),
    loadingMessage: document.getElementById("loadingMessage")
};

document.addEventListener("DOMContentLoaded", initApp);

/*======================================================================
    アプリ起動
======================================================================*/

/**
 * Version 1の処理順を管理する。
 * 個別処理は担当関数へ委譲し、この関数内では実装しない。
 */
async function initApp() {
    console.info(`${APP_NAME} ${APP_VERSION}`);

    try {
        initMap();
        await initializeLocation();

        if (currentPosition) {
            updateUserMarker();
            moveToCurrentLocation();
            elements.currentLocationName.textContent = "現在地周辺";
        } else {
            elements.currentLocationName.textContent = "東京駅周辺（初期表示）";
        }

        setLoadingState(true, "周辺スポットを探しています", "少しお待ちください。");
        await loadFacilities();
        createFacilityMarkers();
        createFacilityCards();
        registerEvents();
    } catch (error) {
        console.error("[IceMap] 初期化に失敗しました。", error);
        showMessage("アプリを起動できませんでした。ページを再読み込みしてください。");
        showToast("IceMapの起動に失敗しました。");
    } finally {
        setLoadingState(false);
    }
}

/*======================================================================
    地図初期化
======================================================================*/

/**
 * Leaflet、地図タイル、地図固有イベントだけを初期化する。
 * GPS取得や施設取得は行わない。
 */
function initMap() {
    if (typeof L === "undefined") {
        throw new Error("Leafletを読み込めませんでした。");
    }

    map = L.map(elements.map, {
        zoomControl: false,
        preferCanvas: true
    });

    map.setView([DEFAULT_POSITION.lat, DEFAULT_POSITION.lng], INITIAL_ZOOM);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        minZoom: 4,
        maxZoom: 20,
        attribution: "&copy; OpenStreetMap contributors"
    }).addTo(map);

    L.control.zoom({ position: "bottomright" }).addTo(map);
    L.control.scale({ imperial: false }).addTo(map);

    map.on("click", closeFacilityDetail);
}

/*======================================================================
    現在地取得
======================================================================*/

/**
 * GPSを一度だけ取得し、currentPositionへ保存する。
 * マーカー描画や地図移動は行わない。
 */
function initializeLocation() {
    if (!navigator.geolocation) {
        showToast("この端末では位置情報を利用できません。");
        return Promise.resolve(null);
    }

    setLoadingState(true, "現在地を確認しています", "初回のみ位置情報の許可をお願いします。");

    return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
            (position) => {
                currentPosition = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    accuracy: position.coords.accuracy
                };
                resolve(currentPosition);
            },
            (error) => {
                handleLocationError(error);
                resolve(null);
            },
            {
                enableHighAccuracy: true,
                timeout: LOCATION_TIMEOUT_MS,
                maximumAge: LOCATION_MAX_AGE_MS
            }
        );
    });
}

/**
 * 位置情報エラーを利用者向けの表示へ変換する。
 */
function handleLocationError(error) {
    const messages = {
        1: "位置情報が許可されていないため、東京駅周辺を表示します。",
        2: "現在地を取得できないため、東京駅周辺を表示します。",
        3: "現在地の取得が時間切れになったため、東京駅周辺を表示します。"
    };

    showToast(messages[error.code] || "現在地を取得できませんでした。");
}

/*======================================================================
    現在地描画
======================================================================*/

/**
 * 現在地マーカーとGPS精度円だけを描画・更新する。
 */
function updateUserMarker() {
    if (!map || !currentPosition) {
        return;
    }

    const latLng = [currentPosition.lat, currentPosition.lng];

    if (!userMarker) {
        userMarker = L.circleMarker(latLng, {
            radius: 9,
            color: "#ffffff",
            weight: 3,
            fillColor: "#168cff",
            fillOpacity: 1
        })
            .bindTooltip("現在地")
            .addTo(map);
    } else {
        userMarker.setLatLng(latLng);
    }

    if (!accuracyCircle) {
        accuracyCircle = L.circle(latLng, {
            radius: currentPosition.accuracy,
            color: "#168cff",
            weight: 1,
            fillColor: "#49b7ff",
            fillOpacity: 0.12,
            interactive: false
        }).addTo(map);
    } else {
        accuracyCircle.setLatLng(latLng);
        accuracyCircle.setRadius(currentPosition.accuracy);
    }
}

/*======================================================================
    現在地へ移動
======================================================================*/

/**
 * 保存済みの現在地へ地図カメラだけを移動する。
 */
function moveToCurrentLocation() {
    if (!map || !currentPosition) {
        return;
    }

    map.flyTo(
        [currentPosition.lat, currentPosition.lng],
        Math.max(map.getZoom(), DEFAULT_ZOOM),
        { animate: true, duration: 0.8 }
    );
}

/*======================================================================
    施設取得
======================================================================*/

/**
 * Overpass APIから施設を取得し、正規化した配列をfacilitiesへ保存する。
 * マーカーとカードの描画は行わない。
 */
async function loadFacilities() {
    const center = getSearchCenter();
    const query = buildOverpassQuery(center);

    clearMessage();

    try {
        const response = await fetch(OVERPASS_API_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
            },
            body: `data=${encodeURIComponent(query)}`
        });

        if (!response.ok) {
            throw new Error(`Overpass API HTTP ${response.status}`);
        }

        const data = await response.json();

        facilities = (data.elements || [])
            .map((element) => normalizeFacility(element, center))
            .filter(Boolean)
            .sort((a, b) => a.distanceMeters - b.distanceMeters);

        if (facilities.length === 0) {
            showMessage("この周辺ではスポットを見つけられませんでした。");
        }
    } catch (error) {
        facilities = [];
        console.error("[IceMap] 施設の取得に失敗しました。", error);
        showMessage("周辺スポットを取得できませんでした。通信状態を確認して、再読み込みしてください。");
        showToast("スポットの取得に失敗しました。");
    }
}

/**
 * 施設検索の中心座標を返す。
 * GPS取得済みなら現在地、未取得なら現在の地図中心を使う。
 */
function getSearchCenter() {
    if (currentPosition) {
        return {
            lat: currentPosition.lat,
            lng: currentPosition.lng
        };
    }

    const center = map.getCenter();
    return { lat: center.lat, lng: center.lng };
}

/**
 * Version 1で表示する全カテゴリのOverpass QLを生成する。
 */
function buildOverpassQuery(center) {
    const around = `around:${SEARCH_RADIUS_METERS},${center.lat},${center.lng}`;

    return `
[out:json][timeout:25];
(
  nwr["shop"="convenience"](${around});
  nwr["shop"="ice_cream"](${around});
  nwr["amenity"="ice_cream"](${around});
  nwr["amenity"="drinking_water"](${around});
  node["amenity"="vending_machine"]["vending"~"drinks|water|ice_cream"](${around});
  nwr["leisure"="park"](${around});
  node["amenity"="bench"](${around});
  nwr["amenity"="shelter"](${around});
  nwr["shelter_type"="picnic_shelter"](${around});
  nwr["amenity"="toilets"](${around});
  node["emergency"="defibrillator"](${around});
);
out center tags;
`;
}

/**
 * Overpass要素をIceMap共通の施設データへ変換する。
 */
function normalizeFacility(element, center) {
    const lat = element.lat ?? element.center?.lat;
    const lng = element.lon ?? element.center?.lon;

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return null;
    }

    const tags = element.tags || {};
    const categories = detectFacilityCategories(tags);

    if (categories.length === 0) {
        return null;
    }

    const kind = detectFacilityKind(tags);

    return {
        id: `${element.type}-${element.id}`,
        lat,
        lng,
        name: tags.name || tags.brand || tags.operator || kind.label,
        kindLabel: kind.label,
        icon: kind.icon,
        categories,
        address: createAddress(tags),
        openingHours: tags.opening_hours || "",
        distanceMeters: calculateDistanceMeters(center.lat, center.lng, lat, lng),
        tags
    };
}

/**
 * 一つの施設が該当するカテゴリをすべて判定する。
 * 例：コンビニは「アイス」と「給水」の両方に含める。
 */
function detectFacilityCategories(tags) {
    const categories = [];
    const vending = tags.vending || "";

    if (
        tags.shop === "convenience" ||
        tags.shop === "ice_cream" ||
        tags.amenity === "ice_cream" ||
        /ice_cream/.test(vending)
    ) {
        categories.push("ice");
    }

    if (
        tags.shop === "convenience" ||
        tags.amenity === "drinking_water" ||
        (
            tags.amenity === "vending_machine" &&
            /drinks|water/.test(vending)
        )
    ) {
        categories.push("drink");
    }

    if (
        tags.leisure === "park" ||
        tags.amenity === "bench" ||
        tags.amenity === "shelter" ||
        tags.shelter_type === "picnic_shelter"
    ) {
        categories.push("rest");
    }

    if (tags.amenity === "toilets") {
        categories.push("toilet");
    }

    if (tags.emergency === "defibrillator") {
        categories.push("aed");
    }

    return [...new Set(categories)];
}

/**
 * カードとマーカーで使う、施設の代表種別とアイコンを判定する。
 */
function detectFacilityKind(tags) {
    if (tags.emergency === "defibrillator") {
        return { label: "AED", icon: "❤️" };
    }
    if (tags.amenity === "toilets") {
        return { label: "トイレ", icon: "🚻" };
    }
    if (tags.shop === "ice_cream" || tags.amenity === "ice_cream") {
        return { label: "アイス店", icon: "🍦" };
    }
    if (tags.shop === "convenience") {
        return { label: "コンビニ", icon: "🏪" };
    }
    if (tags.amenity === "drinking_water") {
        return { label: "給水所", icon: "🚰" };
    }
    if (tags.amenity === "vending_machine") {
        return { label: "飲料自販機", icon: "🥤" };
    }
    if (tags.amenity === "bench") {
        return { label: "ベンチ", icon: "🪑" };
    }
    if (tags.amenity === "shelter" || tags.shelter_type === "picnic_shelter") {
        return { label: "東屋・休憩所", icon: "⛱️" };
    }
    return { label: "公園", icon: "🌳" };
}

/**
 * OSMの住所タグを一行の住所へ整形する。
 */
function createAddress(tags) {
    if (tags["addr:full"]) {
        return tags["addr:full"];
    }

    return [
        tags["addr:province"],
        tags["addr:city"],
        tags["addr:suburb"],
        tags["addr:quarter"],
        tags["addr:street"],
        tags["addr:housenumber"]
    ].filter(Boolean).join("");
}

/**
 * 2座標間の概算距離をメートルで返す。
 */
function calculateDistanceMeters(lat1, lng1, lat2, lng2) {
    const earthRadius = 6371000;
    const toRadians = (degrees) => degrees * Math.PI / 180;
    const deltaLat = toRadians(lat2 - lat1);
    const deltaLng = toRadians(lng2 - lng1);

    const a =
        Math.sin(deltaLat / 2) ** 2 +
        Math.cos(toRadians(lat1)) *
        Math.cos(toRadians(lat2)) *
        Math.sin(deltaLng / 2) ** 2;

    return Math.round(earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/*======================================================================
    表示対象
======================================================================*/

/**
 * 現在選択中のカテゴリに一致する施設だけを返す。
 */
function getVisibleFacilities() {
    if (activeFilter === "all") {
        return facilities;
    }

    return facilities.filter((facility) => facility.categories.includes(activeFilter));
}

/*======================================================================
    施設マーカー描画
======================================================================*/

/**
 * 表示対象施設のマーカーだけを作り直す。
 * 現在地マーカーには触れない。
 */
function createFacilityMarkers() {
    facilityMarkers.forEach((marker) => marker.remove());
    facilityMarkers = [];

    getVisibleFacilities().forEach((facility) => {
        const icon = L.divIcon({
            className: "facilityMarker",
            html: `<span class="facilityMarkerIcon" aria-hidden="true">${facility.icon}</span>`,
            iconSize: [38, 38],
            iconAnchor: [19, 34],
            popupAnchor: [0, -34]
        });

        const marker = L.marker([facility.lat, facility.lng], {
            icon,
            title: facility.name
        }).addTo(map);

        marker.bindTooltip(facility.name, { direction: "top", offset: [0, -28] });
        marker.on("click", () => selectFacility(facility.id));

        facilityMarkers.push(marker);
    });
}

/*======================================================================
    施設カード描画
======================================================================*/

/**
 * 表示対象施設のカードと件数を作り直す。
 */
function createFacilityCards() {
    const visibleFacilities = getVisibleFacilities();

    elements.cardList.replaceChildren();
    elements.spotCount.textContent = `${visibleFacilities.length}件`;

    if (visibleFacilities.length === 0) {
        const emptyMessage = document.createElement("div");
        emptyMessage.className = "emptyMessage empty-message";
        emptyMessage.textContent = `${getActiveFilterLabel()}のスポットは見つかりませんでした。`;
        elements.cardList.appendChild(emptyMessage);
        return;
    }

    visibleFacilities.forEach((facility) => {
        elements.cardList.appendChild(createFacilityCard(facility));
    });
}

/**
 * 施設一件分のカード要素を生成する。
 */
function createFacilityCard(facility) {
    const card = document.createElement("article");
    card.className = "facilityCard facility-card";
    card.dataset.facilityId = facility.id;
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `${facility.name}の詳細を表示`);

    const categoryLabels = facility.categories
        .map((category) => FACILITY_CATEGORIES[category].label)
        .join("・");

    card.innerHTML = `
        <div class="facilityIcon facility-icon" aria-hidden="true">${facility.icon}</div>
        <div class="facilityCardBody facility-card-body">
            <div class="facilityCategory facility-category">${escapeHtml(facility.kindLabel)} / ${escapeHtml(categoryLabels)}</div>
            <h3 class="facilityName facility-name">${escapeHtml(facility.name)}</h3>
            <div class="facilityDistance facility-distance">${formatDistance(facility.distanceMeters)}</div>
        </div>
        <button class="routeButton" type="button" data-action="navigate">ここへ行く</button>
    `;

    return card;
}

/**
 * 現在の絞り込み名を日本語で返す。
 */
function getActiveFilterLabel() {
    return activeFilter === "all"
        ? "周辺"
        : FACILITY_CATEGORIES[activeFilter].label;
}

/*======================================================================
    イベント登録
======================================================================*/

/**
 * DOMイベントを一度だけ登録する。
 */
function registerEvents() {
    elements.currentLocationBtn.addEventListener("click", handleCurrentLocationClick);
    elements.filterBar.addEventListener("click", handleFilterClick);
    elements.cardList.addEventListener("click", handleCardListClick);
    elements.cardList.addEventListener("keydown", handleCardListKeydown);
    elements.sheetHandle.addEventListener("click", toggleSheet);
    elements.startNavigationBtn.addEventListener("click", handleNavigationClick);
    elements.facilityCloseBtn.addEventListener("click", closeFacilityDetail);
    elements.facilityModal.addEventListener("click", handleModalBackdropClick);
    document.addEventListener("keydown", handleEscapeKey);
}

/**
 * 現在地ボタンの操作を処理する。
 * 取得済みなら再センタリングし、未取得ならGPSを一度だけ再試行する。
 */
async function handleCurrentLocationClick() {
    if (currentPosition) {
        moveToCurrentLocation();
        return;
    }

    await initializeLocation();

    if (!currentPosition) {
        return;
    }

    updateUserMarker();
    moveToCurrentLocation();
    elements.currentLocationName.textContent = "現在地周辺";

    setLoadingState(true, "周辺スポットを探しています", "現在地の近くを検索しています。");
    await loadFacilities();
    createFacilityMarkers();
    createFacilityCards();
    setLoadingState(false);
}

/**
 * カテゴリボタンのクリックを処理する。
 */
function handleFilterClick(event) {
    const button = event.target.closest("[data-filter]");

    if (!button || !elements.filterBar.contains(button)) {
        return;
    }

    const requestedFilter = button.dataset.filter;

    if (requestedFilter !== "all" && !FACILITY_CATEGORIES[requestedFilter]) {
        return;
    }

    activeFilter = requestedFilter;

    elements.filterBar.querySelectorAll("[data-filter]").forEach((filterButton) => {
        const isActive = filterButton === button;
        filterButton.classList.toggle("active", isActive);
        filterButton.setAttribute("aria-pressed", String(isActive));
    });

    createFacilityMarkers();
    createFacilityCards();
}

/**
 * カード本体とカード内ナビボタンのクリックを処理する。
 */
function handleCardListClick(event) {
    const card = event.target.closest("[data-facility-id]");

    if (!card) {
        return;
    }

    const facility = findFacility(card.dataset.facilityId);

    if (!facility) {
        return;
    }

    if (event.target.closest("[data-action='navigate']")) {
        startNavigation(facility);
        return;
    }

    selectFacility(facility.id);
}

/**
 * EnterまたはSpaceで施設カードを開く。
 */
function handleCardListKeydown(event) {
    if (event.key !== "Enter" && event.key !== " ") {
        return;
    }

    const card = event.target.closest("[data-facility-id]");

    if (!card || event.target.closest("button")) {
        return;
    }

    event.preventDefault();
    selectFacility(card.dataset.facilityId);
}

/**
 * 詳細モーダルの外側が押された場合だけ閉じる。
 */
function handleModalBackdropClick(event) {
    if (event.target === elements.facilityModal) {
        closeFacilityDetail();
    }
}

/**
 * Escapeキーで詳細を閉じる。
 */
function handleEscapeKey(event) {
    if (event.key === "Escape") {
        closeFacilityDetail();
    }
}

/*======================================================================
    施設選択・詳細
======================================================================*/

/**
 * 施設を選択し、地図移動、カード強調、詳細表示を連携する。
 */
function selectFacility(facilityId) {
    const facility = findFacility(facilityId);

    if (!facility) {
        return;
    }

    selectedFacility = facility;
    map.flyTo([facility.lat, facility.lng], Math.max(map.getZoom(), 17), {
        animate: true,
        duration: 0.6
    });

    highlightFacilityCard(facility.id);
    openFacilityDetail(facility);
}

/**
 * IDに一致する施設を返す。
 */
function findFacility(facilityId) {
    return facilities.find((facility) => facility.id === facilityId) || null;
}

/**
 * 対応するカードを一覧内で見える位置へ移動し、強調する。
 */
function highlightFacilityCard(facilityId) {
    const card = elements.cardList.querySelector(
        `[data-facility-id="${CSS.escape(facilityId)}"]`
    );

    if (!card) {
        return;
    }

    card.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    card.classList.add("selected");
    window.setTimeout(() => card.classList.remove("selected"), 900);
}

/**
 * 施設詳細をモーダルへ描画して表示する。
 */
function openFacilityDetail(facility) {
    const categoryLabels = facility.categories
        .map((category) => FACILITY_CATEGORIES[category].label)
        .join("・");

    const addressHtml = facility.address
        ? `<p class="facilityDetailAddress">${escapeHtml(facility.address)}</p>`
        : "";

    const hoursHtml = facility.openingHours
        ? `<p class="facilityDetailHours">営業時間: ${escapeHtml(facility.openingHours)}</p>`
        : "";

    elements.facilityDetail.innerHTML = `
        <div class="facilityDetailIcon" aria-hidden="true">${facility.icon}</div>
        <div class="facilityDetailCategory">${escapeHtml(facility.kindLabel)} / ${escapeHtml(categoryLabels)}</div>
        <h2 id="facilityDetailTitle">${escapeHtml(facility.name)}</h2>
        <p class="facilityDetailDistance">${formatDistance(facility.distanceMeters)}</p>
        ${addressHtml}
        ${hoursHtml}
    `;

    elements.facilityModal.hidden = false;
    elements.startNavigationBtn.focus();
}

/**
 * 施設詳細を閉じる。
 */
function closeFacilityDetail() {
    if (!elements.facilityModal || elements.facilityModal.hidden) {
        return;
    }

    elements.facilityModal.hidden = true;
}

/**
 * 詳細モーダルの「ここへ行く」を処理する。
 */
function handleNavigationClick() {
    if (selectedFacility) {
        startNavigation(selectedFacility);
    }
}

/*======================================================================
    ナビ
======================================================================*/

/**
 * 端末を判定し、Apple MapsまたはGoogle Mapsの徒歩ナビを直接開く。
 * 選択モーダルは使用しない。
 */
function startNavigation(facility) {
    const destination = `${facility.lat},${facility.lng}`;
    const encodedName = encodeURIComponent(facility.name);
    const isAppleDevice = /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent);

    const url = isAppleDevice
        ? `https://maps.apple.com/?daddr=${destination}&q=${encodedName}&dirflg=w`
        : `https://www.google.com/maps/dir/?api=1&destination=${destination}&destination_place_id=&travelmode=walking`;

    const navigationWindow = window.open(url, "_blank");

    if (navigationWindow) {
        navigationWindow.opener = null;
    } else {
        window.location.href = url;
    }
}

/*======================================================================
    ボトムシート
======================================================================*/

/**
 * スポット一覧の開閉状態を切り替える。
 */
function toggleSheet() {
    const isCollapsed = elements.sheet.classList.toggle("collapsed");
    elements.sheetHandle.setAttribute("aria-expanded", String(!isCollapsed));
}

/*======================================================================
    共通UI
======================================================================*/

/**
 * ローディング表示の状態と文言を更新する。
 */
function setLoadingState(isVisible, title = "", message = "") {
    if (title) {
        elements.loadingTitle.textContent = title;
    }
    if (message) {
        elements.loadingMessage.textContent = message;
    }

    elements.loadingScreen.hidden = !isVisible;
}

/**
 * 一覧上部へ継続表示するメッセージを出す。
 */
function showMessage(message) {
    elements.messageArea.textContent = message;
}

/**
 * 一覧上部のメッセージを消す。
 */
function clearMessage() {
    elements.messageArea.textContent = "";
}

/**
 * 数秒だけ表示するメッセージを出す。
 */
function showToast(message) {
    elements.toast.textContent = message;
    elements.toast.classList.add("show");

    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
        elements.toast.classList.remove("show");
    }, 2800);
}

/*======================================================================
    表示用ユーティリティ
======================================================================*/

/**
 * 距離を読みやすい日本語へ変換する。
 */
function formatDistance(distanceMeters) {
    if (distanceMeters < 1000) {
        return `約${Math.max(10, Math.round(distanceMeters / 10) * 10)}m`;
    }

    return `約${(distanceMeters / 1000).toFixed(1)}km`;
}

/**
 * 外部データをinnerHTMLへ入れる前にHTML特殊文字を無害化する。
 */
function escapeHtml(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
}