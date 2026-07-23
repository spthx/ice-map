/*======================================================================
    IceMap Version 1.1.0

    起動時には位置情報を要求しない。
    現在地ボタンを押した場合だけGPSを利用する。
======================================================================*/

"use strict";

/*======================================================================
    定数
======================================================================*/

const APP_NAME = "IceMap";
const APP_VERSION = "1.1.0";

const DEFAULT_POSITION = Object.freeze({
    lat: 35.681236,
    lng: 139.767125
});

const DEFAULT_LOCATION_LABEL =
    "東京駅周辺（現在地ボタンで変更）";

const INITIAL_ZOOM = 14;
const CURRENT_LOCATION_ZOOM = 16;
const FACILITY_ZOOM = 17;
const SEARCH_RADIUS_METERS = 1000;

/*
 * ブラウザ標準のtimeoutだけに依存せず、こちらでも停止する。
 * watchPositionを利用し、完了・失敗・時間切れ時にclearWatchする。
 */
const LOCATION_BROWSER_TIMEOUT_MS = 10000;
const LOCATION_HARD_TIMEOUT_MS = 12000;
const LOCATION_MAX_AGE_MS = 300000;

const OVERPASS_API_URL =
    "https://overpass-api.de/api/interpreter";

const OVERPASS_TIMEOUT_MS = 22000;

const FACILITY_CATEGORIES = Object.freeze({
    ice: Object.freeze({
        label: "アイス",
        icon: "🍦"
    }),

    drink: Object.freeze({
        label: "給水",
        icon: "🥤"
    }),

    rest: Object.freeze({
        label: "休憩",
        icon: "🌳"
    }),

    toilet: Object.freeze({
        label: "トイレ",
        icon: "🚻"
    }),

    aed: Object.freeze({
        label: "AED",
        icon: "❤️"
    })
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
let lastFocusedElement = null;
let isLocating = false;

/*======================================================================
    DOM参照
======================================================================*/

const elements = {
    map:
        document.getElementById("map"),

    currentLocationName:
        document.getElementById("currentLocationName"),

    filterBar:
        document.getElementById("filterBar"),

    currentLocationBtn:
        document.getElementById("currentLocationBtn"),

    sheet:
        document.getElementById("sheet"),

    sheetHandle:
        document.getElementById("sheetHandle"),

    spotCount:
        document.getElementById("spotCount"),

    messageArea:
        document.getElementById("messageArea"),

    cardList:
        document.getElementById("cardList"),

    toast:
        document.getElementById("toast"),

    facilityModal:
        document.getElementById("facilityModal"),

    facilityDetail:
        document.getElementById("facilityDetail"),

    startNavigationBtn:
        document.getElementById("startNavigationBtn"),

    facilityCloseBtn:
        document.getElementById("facilityCloseBtn"),

    loadingScreen:
        document.getElementById("loadingScreen"),

    loadingTitle:
        document.getElementById("loadingTitle"),

    loadingMessage:
        document.getElementById("loadingMessage")
};

/*======================================================================
    起動
======================================================================*/

if (document.readyState === "loading") {
    document.addEventListener(
        "DOMContentLoaded",
        initApp,
        { once: true }
    );
} else {
    initApp();
}

/**
 * 起動時にはGPSを要求しない。
 * 東京駅を初期地点として、地図と施設だけを読み込む。
 */
async function initApp() {
    console.info(`${APP_NAME} ${APP_VERSION}`);

    try {
        validateRequiredElements();
        initMap();
        registerEvents();

        elements.currentLocationName.textContent =
            DEFAULT_LOCATION_LABEL;

        setLoadingState(
            true,
            "周辺スポットを探しています",
            "初期地点周辺を読み込んでいます。"
        );

        await loadFacilities();
        renderFacilities();
    } catch (error) {
        console.error(
            "[IceMap] 初期化に失敗しました。",
            error
        );

        showMessage(
            "アプリを起動できませんでした。" +
            "ページを再読み込みしてください。"
        );

        showToast(
            "IceMapの起動に失敗しました。"
        );
    } finally {
        setLoadingState(false);
    }
}

/**
 * HTMLとJSの不一致を早い段階で検出する。
 */
function validateRequiredElements() {
    const missingKeys = Object.entries(elements)
        .filter(([, element]) => !element)
        .map(([key]) => key);

    if (missingKeys.length > 0) {
        throw new Error(
            `必要なHTML要素がありません: ${missingKeys.join(", ")}`
        );
    }
}

/*======================================================================
    地図初期化
======================================================================*/

function initMap() {
    if (typeof L === "undefined") {
        throw new Error(
            "Leafletを読み込めませんでした。"
        );
    }

    map = L.map(elements.map, {
        zoomControl: false,
        preferCanvas: true
    });

    map.setView(
        [
            DEFAULT_POSITION.lat,
            DEFAULT_POSITION.lng
        ],
        INITIAL_ZOOM
    );

    L.tileLayer(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        {
            minZoom: 4,
            maxZoom: 20,
            attribution:
                "&copy; OpenStreetMap contributors"
        }
    ).addTo(map);

    L.control.zoom({
        position: "bottomright"
    }).addTo(map);

    L.control.scale({
        imperial: false
    }).addTo(map);

    map.on(
        "click",
        closeFacilityDetail
    );
}

/*======================================================================
    位置情報
======================================================================*/

/**
 * 現在地ボタンが押された時だけ呼ぶ。
 *
 * watchPositionを一回取得用途で使い、
 * 完了・失敗・時間切れ時には必ずclearWatchする。
 */
function requestCurrentPosition() {
    if (!navigator.geolocation) {
        showToast(
            "この端末では位置情報を利用できません。"
        );

        return Promise.resolve(null);
    }

    return new Promise((resolve) => {
        let settled = false;
        let watchId = null;
        let hardTimeoutId = null;

        const finish = (result) => {
            if (settled) {
                return;
            }

            settled = true;

            if (hardTimeoutId !== null) {
                window.clearTimeout(
                    hardTimeoutId
                );
            }

            if (watchId !== null) {
                navigator.geolocation.clearWatch(
                    watchId
                );
            }

            resolve(result);
        };

        /*
         * ブラウザの許可画面を放置した場合でも、
         * アプリ側は12秒で待機を打ち切る。
         */
        hardTimeoutId = window.setTimeout(
            () => {
                showToast(
                    "現在地の確認を中止しました。"
                );

                finish(null);
            },
            LOCATION_HARD_TIMEOUT_MS
        );

        try {
            watchId =
                navigator.geolocation.watchPosition(
                    (position) => {
                        finish({
                            lat:
                                position.coords.latitude,

                            lng:
                                position.coords.longitude,

                            accuracy:
                                Number.isFinite(
                                    position.coords.accuracy
                                )
                                    ? position.coords.accuracy
                                    : 0
                        });
                    },

                    (error) => {
                        handleLocationError(error);
                        finish(null);
                    },

                    {
                        enableHighAccuracy: true,

                        timeout:
                            LOCATION_BROWSER_TIMEOUT_MS,

                        maximumAge:
                            LOCATION_MAX_AGE_MS
                    }
                );
        } catch (error) {
            console.error(
                "[IceMap] 位置情報要求に失敗しました。",
                error
            );

            showToast(
                "現在地を取得できませんでした。"
            );

            finish(null);
        }
    });
}

function handleLocationError(error) {
    const messages = {
        1:
            "位置情報が許可されませんでした。",

        2:
            "現在地を取得できませんでした。",

        3:
            "現在地の取得が時間切れになりました。"
    };

    showToast(
        messages[error.code] ||
        "現在地を取得できませんでした。"
    );
}

function updateUserMarker() {
    if (!map || !currentPosition) {
        return;
    }

    const latLng = [
        currentPosition.lat,
        currentPosition.lng
    ];

    if (!userMarker) {
        const icon = L.divIcon({
            className:
                "markerShell",

            html:
                '<div class="userMarker" aria-hidden="true"></div>',

            iconSize:
                [34, 34],

            iconAnchor:
                [17, 17]
        });

        userMarker = L.marker(
            latLng,
            {
                icon,
                title: "現在地",
                zIndexOffset: 1000
            }
        )
            .bindTooltip("現在地")
            .addTo(map);
    } else {
        userMarker.setLatLng(
            latLng
        );
    }

    const accuracy = Math.max(
        0,
        currentPosition.accuracy || 0
    );

    if (!accuracyCircle) {
        accuracyCircle = L.circle(
            latLng,
            {
                radius: accuracy,
                color: "#168cff",
                weight: 1,
                fillColor: "#49b7ff",
                fillOpacity: 0.12,
                interactive: false
            }
        ).addTo(map);
    } else {
        accuracyCircle.setLatLng(
            latLng
        );

        accuracyCircle.setRadius(
            accuracy
        );
    }
}

function moveToCurrentLocation() {
    if (!map || !currentPosition) {
        return;
    }

    map.flyTo(
        [
            currentPosition.lat,
            currentPosition.lng
        ],

        Math.max(
            map.getZoom(),
            CURRENT_LOCATION_ZOOM
        ),

        {
            animate: true,
            duration: 0.8
        }
    );
}

/*======================================================================
    現在地ボタン
======================================================================*/

async function handleCurrentLocationClick() {
    if (isLocating) {
        showToast(
            "現在地を確認しています。"
        );

        return;
    }

    /*
     * すでに取得済みなら、
     * 再取得せず現在地へ地図を戻す。
     */
    if (currentPosition) {
        moveToCurrentLocation();

        showToast(
            "現在地へ移動しました。"
        );

        return;
    }

    isLocating = true;
    setLocationButtonBusy(true);

    setLoadingState(
        true,
        "現在地を確認しています",
        "位置情報の許可を選択してください。"
    );

    try {
        const position =
            await requestCurrentPosition();

        if (!position) {
            return;
        }

        currentPosition = position;

        updateUserMarker();
        moveToCurrentLocation();

        elements.currentLocationName.textContent =
            "現在地周辺";

        setLoadingState(
            true,
            "周辺スポットを探しています",
            "現在地の近くを検索しています。"
        );

        await loadFacilities();
        renderFacilities();

        showToast(
            "現在地周辺を表示しました。"
        );
    } catch (error) {
        console.error(
            "[IceMap] 現在地周辺の更新に失敗しました。",
            error
        );

        showToast(
            "現在地周辺を読み込めませんでした。"
        );
    } finally {
        isLocating = false;

        setLocationButtonBusy(false);
        setLoadingState(false);
    }
}

function setLocationButtonBusy(isBusy) {
    elements.currentLocationBtn.disabled =
        isBusy;

    elements.currentLocationBtn.setAttribute(
        "aria-busy",
        String(isBusy)
    );

    elements.currentLocationBtn.title =
        isBusy
            ? "現在地を確認しています"
            : "現在地を取得して周辺を検索";
}

/*======================================================================
    施設取得
======================================================================*/

async function loadFacilities() {
    const center =
        getSearchCenter();

    const query =
        buildOverpassQuery(center);

    clearMessage();

    try {
        const data =
            await fetchOverpassData(query);

        facilities =
            (data.elements || [])
                .map((element) => {
                    return normalizeFacility(
                        element,
                        center
                    );
                })
                .filter(Boolean)
                .sort((a, b) => {
                    return (
                        a.distanceMeters -
                        b.distanceMeters
                    );
                });

        if (facilities.length === 0) {
            showMessage(
                "この周辺ではスポットを見つけられませんでした。"
            );
        }
    } catch (error) {
        facilities = [];

        console.error(
            "[IceMap] 施設の取得に失敗しました。",
            error
        );

        showMessage(
            "周辺スポットを取得できませんでした。" +
            "通信状態を確認して、再読み込みしてください。"
        );

        showToast(
            "スポットの取得に失敗しました。"
        );
    }
}

async function fetchOverpassData(query) {
    const controller =
        new AbortController();

    const timeoutId =
        window.setTimeout(
            () => {
                controller.abort();
            },
            OVERPASS_TIMEOUT_MS
        );

    try {
        const response =
            await fetch(
                OVERPASS_API_URL,
                {
                    method: "POST",

                    headers: {
                        "Content-Type":
                            "application/x-www-form-urlencoded; charset=UTF-8"
                    },

                    body:
                        `data=${encodeURIComponent(query)}`,

                    signal:
                        controller.signal
                }
            );

        if (!response.ok) {
            throw new Error(
                `Overpass API HTTP ${response.status}`
            );
        }

        return await response.json();
    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(
                "Overpass APIの応答が時間切れになりました。"
            );
        }

        throw error;
    } finally {
        window.clearTimeout(
            timeoutId
        );
    }
}

function getSearchCenter() {
    if (currentPosition) {
        return {
            lat: currentPosition.lat,
            lng: currentPosition.lng
        };
    }

    const center =
        map.getCenter();

    return {
        lat: center.lat,
        lng: center.lng
    };
}

function buildOverpassQuery(center) {
    const around =
        `around:${SEARCH_RADIUS_METERS},` +
        `${center.lat},${center.lng}`;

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

function normalizeFacility(
    element,
    center
) {
    const lat =
        element.lat ??
        element.center?.lat;

    const lng =
        element.lon ??
        element.center?.lon;

    if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng)
    ) {
        return null;
    }

    const tags =
        element.tags || {};

    const categories =
        detectFacilityCategories(tags);

    if (categories.length === 0) {
        return null;
    }

    const kind =
        detectFacilityKind(tags);

    return {
        id:
            `${element.type}-${element.id}`,

        lat,
        lng,

        name:
            tags.name ||
            tags.brand ||
            tags.operator ||
            kind.label,

        kindLabel:
            kind.label,

        icon:
            kind.icon,

        styleKey:
            kind.styleKey,

        categories,

        address:
            createAddress(tags),

        openingHours:
            tags.opening_hours || "",

        distanceMeters:
            calculateDistanceMeters(
                center.lat,
                center.lng,
                lat,
                lng
            ),

        tags
    };
}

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

    return [
        ...new Set(categories)
    ];
}

function detectFacilityKind(tags) {
    if (
        tags.emergency ===
        "defibrillator"
    ) {
        return {
            label: "AED",
            icon: "❤️",
            styleKey: "aed"
        };
    }

    if (
        tags.amenity ===
        "toilets"
    ) {
        return {
            label: "トイレ",
            icon: "🚻",
            styleKey: "toilet"
        };
    }

    if (
        tags.shop === "ice_cream" ||
        tags.amenity === "ice_cream"
    ) {
        return {
            label: "アイス店",
            icon: "🍦",
            styleKey: "ice"
        };
    }

    if (
        tags.shop ===
        "convenience"
    ) {
        return {
            label: "コンビニ",
            icon: "🏪",
            styleKey: "convenience"
        };
    }

    if (
        tags.amenity ===
        "drinking_water"
    ) {
        return {
            label: "給水所",
            icon: "🚰",
            styleKey: "drink"
        };
    }

    if (
        tags.amenity ===
        "vending_machine"
    ) {
        return {
            label: "飲料自販機",
            icon: "🥤",
            styleKey: "drink"
        };
    }

    if (
        tags.amenity ===
        "bench"
    ) {
        return {
            label: "ベンチ",
            icon: "🪑",
            styleKey: "park"
        };
    }

    if (
        tags.amenity === "shelter" ||
        tags.shelter_type ===
            "picnic_shelter"
    ) {
        return {
            label: "東屋・休憩所",
            icon: "⛱️",
            styleKey: "park"
        };
    }

    return {
        label: "公園",
        icon: "🌳",
        styleKey: "park"
    };
}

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
    ]
        .filter(Boolean)
        .join("");
}

function calculateDistanceMeters(
    lat1,
    lng1,
    lat2,
    lng2
) {
    const earthRadius =
        6371000;

    const toRadians =
        (degrees) => {
            return (
                degrees *
                Math.PI /
                180
            );
        };

    const deltaLat =
        toRadians(lat2 - lat1);

    const deltaLng =
        toRadians(lng2 - lng1);

    const a =
        Math.sin(deltaLat / 2) ** 2 +
        Math.cos(toRadians(lat1)) *
        Math.cos(toRadians(lat2)) *
        Math.sin(deltaLng / 2) ** 2;

    return Math.round(
        earthRadius *
        2 *
        Math.atan2(
            Math.sqrt(a),
            Math.sqrt(1 - a)
        )
    );
}

/*======================================================================
    表示対象
======================================================================*/

function getVisibleFacilities() {
    if (activeFilter === "all") {
        return facilities;
    }

    return facilities.filter(
        (facility) => {
            return facility.categories.includes(
                activeFilter
            );
        }
    );
}

function renderFacilities() {
    createFacilityMarkers();
    createFacilityCards();
}

/*======================================================================
    マーカー
======================================================================*/

function createFacilityMarkers() {
    facilityMarkers.forEach(
        (marker) => {
            marker.remove();
        }
    );

    facilityMarkers = [];

    getVisibleFacilities().forEach(
        (facility) => {
            const icon =
                L.divIcon({
                    className:
                        "markerShell",

                    html:
                        `<div ` +
                        `class="facilityMarker marker-${facility.styleKey}" ` +
                        `aria-hidden="true">` +
                        `${facility.icon}` +
                        `</div>`,

                    iconSize:
                        [56, 56],

                    iconAnchor:
                        [28, 50],

                    popupAnchor:
                        [0, -48]
                });

            const marker =
                L.marker(
                    [
                        facility.lat,
                        facility.lng
                    ],

                    {
                        icon,
                        title:
                            facility.name
                    }
                ).addTo(map);

            marker.bindTooltip(
                facility.name,
                {
                    direction: "top",
                    offset: [0, -40]
                }
            );

            marker.on(
                "click",
                () => {
                    selectFacility(
                        facility.id
                    );
                }
            );

            facilityMarkers.push(
                marker
            );
        }
    );
}

/*======================================================================
    カード
======================================================================*/

function createFacilityCards() {
    const visibleFacilities =
        getVisibleFacilities();

    elements.cardList.replaceChildren();

    elements.spotCount.textContent =
        `${visibleFacilities.length}件`;

    if (
        visibleFacilities.length === 0
    ) {
        const emptyState =
            document.createElement("div");

        emptyState.className =
            "emptyState";

        emptyState.innerHTML = `
            <div class="icon" aria-hidden="true">
                🧭
            </div>

            <h3>
                スポットが見つかりません
            </h3>

            <p>
                ${escapeHtml(getActiveFilterLabel())}の登録地点が、
                この周辺にはありませんでした。
            </p>
        `;

        elements.cardList.appendChild(
            emptyState
        );

        return;
    }

    visibleFacilities.forEach(
        (facility) => {
            elements.cardList.appendChild(
                createFacilityCard(facility)
            );
        }
    );
}

function createFacilityCard(facility) {
    const card =
        document.createElement(
            "article"
        );

    card.className =
        `facilityCard type-${facility.styleKey}`;

    card.dataset.facilityId =
        facility.id;

    const categoryLabels =
        facility.categories
            .map((category) => {
                return (
                    FACILITY_CATEGORIES[
                        category
                    ].label
                );
            })
            .join("・");

    const tagsHtml =
        facility.categories
            .map((category) => {
                const cssClass =
                    category === "rest"
                        ? "park"
                        : category;

                return (
                    `<span class="tag ${cssClass}">` +
                    `${escapeHtml(
                        FACILITY_CATEGORIES[
                            category
                        ].label
                    )}` +
                    `</span>`
                );
            })
            .join("");

    const addressHtml =
        facility.address
            ? (
                `<div class="cardInfoRow">` +
                `<span aria-hidden="true">📍</span>` +
                `<span>${escapeHtml(facility.address)}</span>` +
                `</div>`
            )
            : "";

    const hoursHtml =
        facility.openingHours
            ? (
                `<div class="cardInfoRow">` +
                `<span aria-hidden="true">🕒</span>` +
                `<span>${escapeHtml(facility.openingHours)}</span>` +
                `</div>`
            )
            : "";

    card.innerHTML = `
        <div class="cardHeader">
            <div class="cardLeft">
                <div
                    class="cardIcon"
                    aria-hidden="true">
                    ${facility.icon}
                </div>

                <div class="cardTitle">
                    <div class="cardCategory">
                        ${escapeHtml(facility.kindLabel)}
                        /
                        ${escapeHtml(categoryLabels)}
                    </div>

                    <h3 class="cardName">
                        ${escapeHtml(facility.name)}
                    </h3>
                </div>
            </div>

            <div class="cardDistance">
                <div class="distance">
                    ${formatDistance(
                        facility.distanceMeters
                    )}
                </div>

                <div class="walk">
                    徒歩 約${estimateWalkMinutes(
                        facility.distanceMeters
                    )}分
                </div>
            </div>
        </div>

        <div class="cardTags">
            ${tagsHtml}
        </div>

        ${
            addressHtml || hoursHtml
                ? (
                    `<div class="cardInfo">` +
                    `${addressHtml}` +
                    `${hoursHtml}` +
                    `</div>`
                )
                : ""
        }

        <div class="cardButtons">
            <button
                class="detail"
                type="button"
                data-action="detail">
                地図で見る
            </button>

            <button
                class="route"
                type="button"
                data-action="navigate">
                ここへ行く
            </button>
        </div>
    `;

    return card;
}

function getActiveFilterLabel() {
    return activeFilter === "all"
        ? "周辺"
        : FACILITY_CATEGORIES[
            activeFilter
        ].label;
}

/*======================================================================
    イベント
======================================================================*/

function registerEvents() {
    elements.currentLocationBtn
        .addEventListener(
            "click",
            handleCurrentLocationClick
        );

    elements.filterBar
        .addEventListener(
            "click",
            handleFilterClick
        );

    elements.cardList
        .addEventListener(
            "click",
            handleCardListClick
        );

    elements.sheetHandle
        .addEventListener(
            "click",
            toggleSheet
        );

    elements.startNavigationBtn
        .addEventListener(
            "click",
            handleNavigationClick
        );

    elements.facilityCloseBtn
        .addEventListener(
            "click",
            closeFacilityDetail
        );

    elements.facilityModal
        .addEventListener(
            "click",
            handleModalBackdropClick
        );

    document.addEventListener(
        "keydown",
        handleDocumentKeydown
    );
}

function handleFilterClick(event) {
    const button =
        event.target.closest(
            "[data-filter]"
        );

    if (
        !button ||
        !elements.filterBar.contains(button)
    ) {
        return;
    }

    const requestedFilter =
        button.dataset.filter;

    if (
        requestedFilter !== "all" &&
        !FACILITY_CATEGORIES[
            requestedFilter
        ]
    ) {
        return;
    }

    activeFilter =
        requestedFilter;

    elements.filterBar
        .querySelectorAll(
            "[data-filter]"
        )
        .forEach((filterButton) => {
            const isActive =
                filterButton === button;

            filterButton.classList.toggle(
                "active",
                isActive
            );

            filterButton.setAttribute(
                "aria-pressed",
                String(isActive)
            );
        });

    renderFacilities();
}

function handleCardListClick(event) {
    const actionButton =
        event.target.closest(
            "[data-action]"
        );

    const card =
        event.target.closest(
            "[data-facility-id]"
        );

    if (
        !actionButton ||
        !card
    ) {
        return;
    }

    const facility =
        findFacility(
            card.dataset.facilityId
        );

    if (!facility) {
        return;
    }

    if (
        actionButton.dataset.action ===
        "navigate"
    ) {
        startNavigation(facility);
        return;
    }

    if (
        actionButton.dataset.action ===
        "detail"
    ) {
        selectFacility(
            facility.id
        );
    }
}

function handleModalBackdropClick(event) {
    if (
        event.target ===
        elements.facilityModal
    ) {
        closeFacilityDetail();
    }
}

function handleDocumentKeydown(event) {
    if (event.key === "Escape") {
        closeFacilityDetail();
    }
}

/*======================================================================
    施設選択・詳細
======================================================================*/

function selectFacility(facilityId) {
    const facility =
        findFacility(facilityId);

    if (!facility) {
        return;
    }

    selectedFacility =
        facility;

    map.flyTo(
        [
            facility.lat,
            facility.lng
        ],

        Math.max(
            map.getZoom(),
            FACILITY_ZOOM
        ),

        {
            animate: true,
            duration: 0.6
        }
    );

    highlightFacilityCard(
        facility.id
    );

    openFacilityDetail(
        facility
    );
}

function findFacility(facilityId) {
    return (
        facilities.find(
            (facility) => {
                return (
                    facility.id ===
                    facilityId
                );
            }
        ) || null
    );
}

function highlightFacilityCard(
    facilityId
) {
    const card = Array.from(
        elements.cardList.querySelectorAll(
            "[data-facility-id]"
        )
    ).find((candidate) => {
        return (
            candidate.dataset.facilityId ===
            facilityId
        );
    });

    if (!card) {
        return;
    }

    card.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "nearest"
    });

    card.classList.add(
        "selected"
    );

    window.setTimeout(
        () => {
            card.classList.remove(
                "selected"
            );
        },
        900
    );
}

function openFacilityDetail(
    facility
) {
    const categoryLabels =
        facility.categories
            .map((category) => {
                return (
                    FACILITY_CATEGORIES[
                        category
                    ].label
                );
            })
            .join("・");

    const addressHtml =
        facility.address
            ? (
                `<p class="facilityDetailAddress">` +
                `<span aria-hidden="true">📍</span> ` +
                `${escapeHtml(facility.address)}` +
                `</p>`
            )
            : "";

    const hoursHtml =
        facility.openingHours
            ? (
                `<p class="facilityDetailHours">` +
                `<span aria-hidden="true">🕒</span> ` +
                `${escapeHtml(facility.openingHours)}` +
                `</p>`
            )
            : "";

    elements.facilityDetail.innerHTML = `
        <div
            class="facilityDetailIcon"
            aria-hidden="true">
            ${facility.icon}
        </div>

        <div class="facilityDetailCategory">
            ${escapeHtml(facility.kindLabel)}
            /
            ${escapeHtml(categoryLabels)}
        </div>

        <h2 id="facilityDetailTitle">
            ${escapeHtml(facility.name)}
        </h2>

        <p class="facilityDetailDistance">
            ${formatDistance(
                facility.distanceMeters
            )}
            ・
            徒歩 約${estimateWalkMinutes(
                facility.distanceMeters
            )}分
        </p>

        ${addressHtml}
        ${hoursHtml}
    `;

    lastFocusedElement =
        document.activeElement;

    elements.facilityModal.hidden =
        false;

    elements.facilityModal.classList.add(
        "open"
    );

    elements.startNavigationBtn.focus();
}

function closeFacilityDetail() {
    if (
        !elements.facilityModal ||
        elements.facilityModal.hidden
    ) {
        return;
    }

    elements.facilityModal.classList.remove(
        "open"
    );

    elements.facilityModal.hidden =
        true;

    if (
        lastFocusedElement &&
        typeof lastFocusedElement.focus ===
            "function"
    ) {
        lastFocusedElement.focus();
    }
}

function handleNavigationClick() {
    if (selectedFacility) {
        startNavigation(
            selectedFacility
        );
    }
}

/*======================================================================
    ナビ
======================================================================*/

function startNavigation(facility) {
    const destination =
        `${facility.lat},${facility.lng}`;

    const encodedName =
        encodeURIComponent(
            facility.name
        );

    const isAppleDevice =
        /iPhone|iPad|iPod|Macintosh/i.test(
            navigator.userAgent
        );

    const url = isAppleDevice
        ? (
            `https://maps.apple.com/` +
            `?daddr=${destination}` +
            `&q=${encodedName}` +
            `&dirflg=w`
        )
        : (
            `https://www.google.com/maps/dir/` +
            `?api=1` +
            `&destination=${destination}` +
            `&travelmode=walking`
        );

    const navigationWindow =
        window.open(
            url,
            "_blank",
            "noopener,noreferrer"
        );

    if (!navigationWindow) {
        window.location.href =
            url;
    }
}

/*======================================================================
    ボトムシート
======================================================================*/

function toggleSheet() {
    const isCollapsed =
        elements.sheet.classList.toggle(
            "collapsed"
        );

    elements.sheetHandle.setAttribute(
        "aria-expanded",
        String(!isCollapsed)
    );

    window.setTimeout(
        () => {
            if (map) {
                map.invalidateSize();
            }
        },
        320
    );
}

/*======================================================================
    共通UI
======================================================================*/

function setLoadingState(
    isVisible,
    title = "",
    message = ""
) {
    if (title) {
        elements.loadingTitle.textContent =
            title;
    }

    if (message) {
        elements.loadingMessage.textContent =
            message;
    }

    elements.loadingScreen.hidden =
        !isVisible;
}

function showMessage(message) {
    elements.messageArea.textContent =
        message;
}

function clearMessage() {
    elements.messageArea.textContent =
        "";
}

function showToast(message) {
    elements.toast.textContent =
        message;

    elements.toast.classList.add(
        "show"
    );

    window.clearTimeout(
        toastTimer
    );

    toastTimer =
        window.setTimeout(
            () => {
                elements.toast.classList.remove(
                    "show"
                );
            },
            2800
        );
}

/*======================================================================
    表示用ユーティリティ
======================================================================*/

function formatDistance(
    distanceMeters
) {
    if (distanceMeters < 1000) {
        const roundedDistance =
            Math.max(
                10,
                Math.round(
                    distanceMeters / 10
                ) * 10
            );

        return (
            `約${roundedDistance}m`
        );
    }

    return (
        `約${(
            distanceMeters / 1000
        ).toFixed(1)}km`
    );
}

function estimateWalkMinutes(
    distanceMeters
) {
    return Math.max(
        1,
        Math.ceil(
            distanceMeters / 80
        )
    );
}

function escapeHtml(value) {
    return String(value)
        .replace(
            /&/g,
            "&amp;"
        )
        .replace(
            /</g,
            "&lt;"
        )
        .replace(
            />/g,
            "&gt;"
        )
        .replace(
            /"/g,
            "&quot;"
        )
        .replace(
            /'/g,
            "&#039;"
        );
}