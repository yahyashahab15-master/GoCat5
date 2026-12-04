/* ============================================================
   GOCAT — COMPLETE JAVASCRIPT
   Supabase auth, feed, videos, Reels, posts, profiles, follows,
   comments, studio, history, chat and uploads.
   ============================================================ */

/* ---------- 01 SUPABASE CONFIG (unchanged) ---------- */

const SUPABASE_URL = "https://rfwgvsijxweyzwvuqslt.supabase.co";
const SUPABASE_KEY = "sb_publishable_LWIaOaxbzp19lV765vbbQg_kF5apL0O";

const VIDEO_BUCKET = "videos";
const POST_BUCKET = "post-media";
const CHAT_BUCKET = "chat-media";
const EXTERNAL_SHARE_DB_NAME = "gocat-share-inbox";
const MAX_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const CHAT_ALLOWED_TYPES = new Set(["image/jpeg","image/png","image/webp","image/gif","image/avif","video/mp4","video/webm","video/quicktime","audio/mpeg","audio/mp4","audio/ogg","audio/wav","audio/webm","application/pdf","text/plain","text/csv","application/msword","application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/vnd.ms-excel","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","application/vnd.ms-powerpoint","application/vnd.openxmlformats-officedocument.presentationml.presentation","application/zip","application/x-zip-compressed"]);

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const MAX_VIDEO_DURATION = 1200;
const PAGE_SIZE = 5;

// Supabase returns HTTP 402 for every API when the organisation's egress
// quota restriction is active. Keep a small per-tab circuit breaker so the UI
// does not hammer a blocked Auth/REST endpoint or keep reconnecting Realtime.
const SUPABASE_GUARD_KEY = "gocat_supabase_quota_retry_at";
let supabaseRetryAt = 0;
let supabaseServiceRestricted = false;
let supabaseProbeInFlight = false;
try {
    supabaseRetryAt = Number(sessionStorage.getItem(SUPABASE_GUARD_KEY) || 0) || 0;
    supabaseServiceRestricted = supabaseRetryAt > Date.now();
} catch {}

function renderSupabaseRestrictionBanner() {
    const app = document.getElementById("app");
    if (!app) return;
    const id = "gocatSupabaseRestrictionBanner";
    let banner = document.getElementById(id);
    if (!supabaseServiceRestricted) {
        banner?.remove();
        return;
    }
    if (!banner) {
        banner = document.createElement("div");
        banner.id = id;
        banner.setAttribute("role", "status");
        banner.style.cssText = "margin:10px auto;padding:12px 16px;max-width:1500px;border:1px solid rgba(220,165,75,.45);border-radius:14px;background:rgba(115,77,20,.18);color:inherit;font-size:13px;line-height:1.5;";
        app.prepend(banner);
    }
    banner.textContent = "GoCat's Supabase service is temporarily restricted because its cached-bandwidth quota was exceeded. Browsing may be limited; login, feeds, uploads and social actions will work again when Supabase restores service. GoCat is pausing repeated requests and will recheck occasionally.";
}

function makeRestrictedSupabaseResponse() {
    return new Response(JSON.stringify({
        code: "SUPABASE_USAGE_RESTRICTED",
        message: "Supabase is temporarily restricted by the project's cached egress quota."
    }), {
        status: 402,
        headers: { "Content-Type": "application/json" }
    });
}

function clearSupabaseRestriction() {
    supabaseServiceRestricted = false;
    supabaseRetryAt = 0;
    try { sessionStorage.removeItem(SUPABASE_GUARD_KEY); } catch {}
    renderSupabaseRestrictionBanner();
}

async function guardedSupabaseFetch(input, init) {
    const now = Date.now();
    const probing = supabaseServiceRestricted && now >= supabaseRetryAt;

    if (supabaseServiceRestricted && !probing) {
        return makeRestrictedSupabaseResponse();
    }
    if (probing && supabaseProbeInFlight) {
        return makeRestrictedSupabaseResponse();
    }
    if (probing) supabaseProbeInFlight = true;

    try {
        const response = await window.fetch(input, init);
        if (response.status === 402) {
            // Supabase uses 402 for service/billing restrictions. The project
            // logs confirmed this restriction affects Auth, REST and Realtime;
            // do not depend on response wording, which can vary by endpoint.
            supabaseServiceRestricted = true;
            supabaseRetryAt = Date.now() + 5 * 60 * 1000;
            try { sessionStorage.setItem(SUPABASE_GUARD_KEY, String(supabaseRetryAt)); } catch {}
            renderSupabaseRestrictionBanner();
        } else if (probing && response.status < 500) {
            clearSupabaseRestriction();
            // The probe request was allowed through. Re-fetch the sections that
            // were intentionally held back while this single request tested recovery.
            window.setTimeout(() => {
                if (typeof loadAllData === "function") {
                    loadAllData().then(() => {
                        if (typeof renderLivePage === "function") renderLivePage();
                    }).catch(error => console.warn("GoCat recovery refresh:", error.message || error));
                }
                if (typeof subscribeToLiveFeed === "function") subscribeToLiveFeed();
                if (typeof window.renderGoCatStories === "function") window.renderGoCatStories();
            }, 150);
        }
        return response;
    } catch (error) {
        if (probing) {
            supabaseRetryAt = Date.now() + 60 * 1000;
            try { sessionStorage.setItem(SUPABASE_GUARD_KEY, String(supabaseRetryAt)); } catch {}
        }
        throw error;
    } finally {
        if (probing) supabaseProbeInFlight = false;
    }
}

window.GoCatServiceGuard = {
    isSupabaseRestricted: () => supabaseServiceRestricted,
    canProbeSupabase: () => !supabaseServiceRestricted || Date.now() >= supabaseRetryAt
};

const db = window.supabase?.createClient
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
        global: { fetch: guardedSupabaseFetch }
    })
    : null;


/* ---------- 02 STATE ---------- */

let currentUser = null, currentProfile = null, isGoCatAdmin = false;
let pendingVerificationEmail = "";
let pendingRegistration = null;
const GOCAT_POLICY_VERSION = "2026-12-04";
let currentProfileUserId = null, currentCommentVideoId = null, currentCommentPostId = null, currentCommentParentId = null, currentChatUserId = null;
let followListProfileId = null, followListKind = "followers";
let followRequests = [];
let pendingFollowTargets = new Set();
let chatRealtimeChannel = null, commentRealtimeChannel = null, feedRealtimeChannel = null;
let currentChatMessages = [], currentChatReactions = [], chatSignedUrls = new Map(), selectedChatAttachment = null, pendingExternalShare = null;
let chatInboxPreviewUserId = null, chatInboxPreviewFetchedAt = 0, chatInboxPreviewPromise = null, chatInboxPreviewRefreshQueued = false;
let chatInboxPreviewMap = new Map();
let liveRefreshTimer = null, chatTypingTimer = null, feedRealtimeReady = false;
let activePlaybackVideoId = null, liveRenderPending = false;
let users = [], videos = [], posts = [], follows = [], followerOverrides = [], notifications = [], featuredCreators = [], weeklyCreatorLeaders = [];
let currentPage = "home", activeHomeTopic = "All", exploreMode = "videos", profileMode = "home";
let homeVisibleCycles = 1, exploreVisible = 6, postsVisible = 5, reelsVisible = 5;
let uploadMode = "video", selectedVideoFile = null, exportedReelFile = null;
let currentObjectURL = null, reelObserver = null, tusLibraryPromise = null;
let editorAudioContext = null, editorVideoSource = null, editorVideoGain = null, editorMusicObjectURL = null;
let settings = {
    theme: "dark", autoplay: true, muted: true, history: true,
    voiceCallSound: true, voiceCallMuteMicByDefault: false, voiceMessagePlaybackRate: 1
};


/* ---------- 03 ICONS ---------- */

const ICONS = {
    home: '<path d="M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
    shorts: '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10.5 9l4 3-4 3z"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.5 3-6 6.5-6s6.5 2.5 6.5 6"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2.2.7 3.5 2.7 3.5 6"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/>',
    post: '<path d="M5 3h14v18H5z"/><path d="M9 8h6M9 12h6M9 16h4"/>',
    message: '<path d="M4 5h16v11H9l-5 4z"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
    settings: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>',
    logout: '<path d="M9 4H5v16h4M16 8l4 4-4 4M20 12H9"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
    heart: '<path d="M12 20s-8-4.8-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6.2-8 11-8 11z"/>',
    share: '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.6M8.2 13.2l7.6 4.6"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5"/>',
    play: '<path d="M8 5v14l11-7z" fill="currentColor"/>',
    volume: '<path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6"/>',
    mute: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l4 6M21 9l-4 6"/>',
    upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
    scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.5 8L20 19M8.5 16L20 5"/>',
    effects: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>',
    text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    crop: '<path d="M6 2v14h14M2 6h14v14"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
    follow: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.5 3-6 6.5-6s6.5 2.5 6.5 6M19 8v6M16 11h6"/>',
    video: '<rect x="3" y="5" width="13" height="14" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>'
};

function icon(name) {
    return '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        (ICONS[name] || "") + "</svg>";
}

function hydrateIcons(root = document) {
    root.querySelectorAll("[data-icon]").forEach(el => {
        el.innerHTML = icon(el.dataset.icon);
    });
}


/* ---------- 04 HELPERS ---------- */

const $ = id => document.getElementById(id);

function listen(id, event, callback) {
    const element = $(id);
    if (element) element.addEventListener(event, callback);
}

function esc(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

const COUNT_SUFFIXES = [
    "", "K", "M", "B", "T", "Qa", "Qi", "Sx", "Sp", "Oc", "No", "Dc",
    "Ud", "Dd", "Td", "Qad", "Qid", "Sxd", "Spd", "Ocd", "Nod",
    "Vg", "UVg", "DVg", "TVg", "QaVg", "QiVg", "SxVg", "SpVg",
    "OcVg", "NoVg", "Tg", "UTg", "DTg", "TTg", "QaTg", "QiTg"
];

const compact = value => {
    const number = Number(value || 0);
    if (!Number.isFinite(number) || number <= 0) return "0";
    if (number < 1000) return Math.floor(number).toLocaleString("en");

    let tier = Math.floor(Math.log10(number) / 3);
    let scaled = number / Math.pow(1000, tier);

    // Promote rounded values such as 999.9K to 1M instead of showing 1000K.
    if (scaled >= 999.95 && tier + 1 < COUNT_SUFFIXES.length) {
        tier += 1;
        scaled = number / Math.pow(1000, tier);
    }

    if (tier < COUNT_SUFFIXES.length) {
        const digits = scaled < 100 ? 1 : 0;
        const label = new Intl.NumberFormat("en", { maximumFractionDigits: digits })
            .format(Number(scaled.toFixed(digits)));
        return label + COUNT_SUFFIXES[tier];
    }

    const exponent = Math.floor(Math.log10(number));
    const mantissa = number / Math.pow(10, exponent);
    return Number(mantissa.toFixed(1)).toString() + "e" + exponent;
};

function nameHue(name) {
    let h = 0;
    for (const ch of String(name || "?")) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return h;
}
const avatarBg = name =>
    `background:linear-gradient(135deg,hsl(${nameHue(name)} 60% 50%),hsl(${(nameHue(name) + 40) % 360} 60% 38%));color:#fff`;

function paintAvatar(id, name, avatarPath = "") {
    const el = $(id);
    if (!el) return;
    el.style.cssText = avatarBg(name);
    el.innerHTML = avatarPath
        ? `<img src="${esc(storageURL("profile-avatars", avatarPath))}" alt="" loading="lazy">`
        : esc(initial(name));
}

const initial = name => String(name || "?").trim().charAt(0).toUpperCase();
const getUser = id => {
    const key = id && typeof id === "object" ? id.id : id;
    if (key == null || String(key).trim() === "") return null;
    return users.find(user => String(user.id) === String(key)) || null;
};

function getCurrentAccountName() {
    const metadata = currentUser?.user_metadata || {};
    const emailName = String(currentUser?.email || "").split("@")[0].replace(/[._-]+/g, " ");
    const candidates = [
        currentProfile?.full_name,
        metadata.full_name,
        metadata.name,
        currentProfile?.username,
        metadata.username,
        emailName
    ];
    const name = candidates.find(value => typeof value === "string" && value.trim());
    return name ? name.trim() : "Creator";
}

function getUsername(id) {
    const key = id && typeof id === "object" ? id.id : id;
    if (key == null || String(key).trim() === "") return "Creator";

    if (currentProfile && String(currentProfile.id) === String(key)) {
        const ownName = String(currentProfile.username || "").trim();
        if (ownName) return ownName;
    }

    const user = getUser(key);
    const username = String(user?.username || "").trim();
    if (username) return username;

    if (currentUser && String(currentUser.id) === String(key)) {
        return getCurrentAccountName();
    }

    return "Creator";
}

const isOwnContent = id => !!currentUser && String(id) === String(currentUser.id);
const canManageContent = id => isOwnContent(id) || isGoCatAdmin;

function isFollowing(id) {
    return !!currentUser && follows.some(f =>
        String(f.follower_id) === String(currentUser.id) && String(f.following_id) === String(id));
}

function getPendingFollowRequest(userId) {
    if (!currentUser) return null;
    return followRequests.find(request =>
        String(request.requester_id) === String(currentUser.id) &&
        String(request.target_id) === String(userId) &&
        request.status === "pending"
    ) || null;
}

function followActionLabel(userId) {
    if (isFollowing(userId)) return "Following";
    if (getPendingFollowRequest(userId)) return "Requested";
    return getUser(userId)?.is_private ? "Request" : "Follow";
}

function getActualFollowerCount(userId) {
    return follows.filter(row => String(row.following_id) === String(userId)).length;
}

function getDisplayedFollowerCount(userId) {
    const override = followerOverrides.find(row => String(row.user_id) === String(userId));
    return override ? Number(override.follower_count) : getActualFollowerCount(userId);
}

const isReel = v => v?.is_short === true || v?.is_short === "true";
const hasLiked = item => !!currentUser && (item.likes || []).includes(String(currentUser.id));

function formatDate(value) {
    if (!value) return "Just now";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Just now";
    const s = Math.floor((Date.now() - date.getTime()) / 1000);
    if (s < 60) return "Just now";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m ago";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h ago";
    const d = Math.floor(h / 24);
    if (d < 30) return d + "d ago";
    return date.toLocaleDateString();
}

function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "00:00";
    return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

function safeJSON(key, fallback = []) {
    try {
        const saved = localStorage.getItem(key);
        return saved ? JSON.parse(saved) : fallback;
    } catch {
        return fallback;
    }
}

function showToast(message) {
    const toast = $("toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function showAuthMessage(message, success = false) {
    const el = $("authMessage");
    if (!el) return;
    el.textContent = message;
    el.dataset.success = success ? "true" : "false";
}

const showModal = id => {
    if (id === "uploadModal" && $("videoVisibility")) {
        $("videoVisibility").value = currentProfile?.default_video_visibility || "public";
    }
    $(id)?.classList.remove("hidden");
};
const hideModal = id => $(id)?.classList.add("hidden");

function storageURL(bucket, path) {
    if (!path || !db) return "";
    if (/^https?:\/\//i.test(String(path))) return path;
    return db.storage.from(bucket).getPublicUrl(path).data.publicUrl;
}
const getVideoURL = path => window.GoCatMedia?.isRemoteUrl(path) ? path : storageURL(VIDEO_BUCKET, path);
const getPostImageURL = path => window.GoCatMedia?.isRemoteUrl(path) ? path : storageURL(POST_BUCKET, path);

/* Insert a row whose text column might be "content" or "text". */
async function insertWithTextFallback(table, base, text, firstKey, secondKey) {
    let result = await db.from(table).insert({ ...base, [firstKey]: text });
    if (result.error && /column|schema cache/i.test(result.error.message || "")) {
        result = await db.from(table).insert({ ...base, [secondKey]: text });
    }
    return result;
}


/* ---------- 05 SETTINGS AND THEME ---------- */

const systemTheme = () => window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";

function loadSettings() {
    const saved = safeJSON("gocat_settings_v2", {});
    settings = {
        theme: saved.theme || systemTheme(),
        autoplay: saved.autoplay !== false,
        muted: saved.muted !== false,
        history: saved.history !== false,
        voiceCallSound: saved.voiceCallSound !== false,
        voiceCallMuteMicByDefault: saved.voiceCallMuteMicByDefault === true,
        voiceMessagePlaybackRate: [1, 1.25, 1.5, 2].includes(Number(saved.voiceMessagePlaybackRate))
            ? Number(saved.voiceMessagePlaybackRate) : 1
    };
}

function saveSettings() {
    try { localStorage.setItem("gocat_settings_v2", JSON.stringify(settings)); } catch {}
}

function applyTheme() {
    document.body.classList.toggle("light", settings.theme === "light");
    document.body.classList.toggle("dark", settings.theme !== "light");

    if ($("themeIcon")) $("themeIcon").innerHTML = icon(settings.theme === "dark" ? "sun" : "moon");
    if ($("themeLabel")) $("themeLabel").textContent = settings.theme === "dark" ? "Light appearance" : "Dark appearance";
    if ($("settingTheme")) $("settingTheme").value = settings.theme;
}

function applySettings() {
    loadSettings();
    applyTheme();
    if ($("settingAutoplay")) $("settingAutoplay").checked = settings.autoplay;
    if ($("settingMuted")) $("settingMuted").checked = settings.muted;
    if ($("settingHistory")) $("settingHistory").checked = settings.history;
    if ($("settingVoiceCallSound")) $("settingVoiceCallSound").checked = settings.voiceCallSound;
    if ($("settingVoiceCallMuteMic")) $("settingVoiceCallMuteMic").checked = settings.voiceCallMuteMicByDefault;
}

hydrateIcons();
applySettings();


/* ---------- 06 AUTHENTICATION ---------- */

const GOCAT_AUTH_REDIRECT_URL = "https://gocat.vercel.app/";

function isInstalledGoCatApp() {
    const installed = !!(
        window.matchMedia?.("(display-mode: standalone)")?.matches ||
        window.matchMedia?.("(display-mode: fullscreen)")?.matches ||
        navigator.standalone === true
    );
    if (installed) document.body.classList.add("gocat-installed-app");
    return installed;
}

function hasGoCatAuthReturn() {
    const query = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(String(window.location.hash || "").replace(/^#/, ""));
    return query.has("code") || query.has("gocatAuthCallback") ||
        query.get("type") === "recovery" || hash.has("access_token") ||
        hash.get("type") === "recovery" || hash.has("error") || hash.has("error_code");
}

function hasGoCatRecoveryReturn() {
    const query = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(String(window.location.hash || "").replace(/^#/, ""));
    return query.get("type") === "recovery" || hash.get("type") === "recovery";
}

function getGoCatAuthReturnError() {
    const query = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(String(window.location.hash || "").replace(/^#/, ""));
    const description = query.get("error_description") || hash.get("error_description");
    const code = query.get("error_code") || hash.get("error_code") || query.get("error") || hash.get("error");
    return description || (code ? "Google sign-in returned: " + code : "");
}

function isValidGoCatDateOfBirth(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    date.setHours(0, 0, 0, 0);
    const minDate = new Date(today.getFullYear() - 13, today.getMonth(), today.getDate());
    return date <= minDate;
}

function isGoCatStrongPassword(value) {
    return typeof value === "string" && value.length >= 8 &&
        /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
}

function openLoginScreen(message = "", success = false) {
    document.body.classList.add("gocat-auth-first");
    $("app")?.classList.remove("hidden");
    $("authScreen")?.classList.remove("hidden");
    $("loginForm")?.classList.remove("hidden");
    $("registerForm")?.classList.add("hidden");
    $("policyAcceptance")?.classList.add("hidden");
    $("resetPasswordForm")?.classList.add("hidden");
    $("resendSignupEmailBtn")?.classList.toggle("hidden", !pendingVerificationEmail);
    if ($("authTitle")) $("authTitle").textContent = "Welcome back";
    if ($("authSubtitle")) $("authSubtitle").textContent = "Log in to your GoCat account.";
    showAuthMessage(message, success);
    setTimeout(() => $("loginEmail")?.focus(), 60);
}

function openRegisterScreen() {
    document.body.classList.add("gocat-auth-first");
    $("app")?.classList.remove("hidden");
    $("authScreen")?.classList.remove("hidden");
    $("loginForm")?.classList.add("hidden");
    $("registerForm")?.classList.remove("hidden");
    $("policyAcceptance")?.classList.add("hidden");
    $("resetPasswordForm")?.classList.add("hidden");
    $("resendSignupEmailBtn")?.classList.add("hidden");
    if ($("authTitle")) $("authTitle").textContent = "Create your account";
    if ($("authSubtitle")) $("authSubtitle").textContent = "Join GoCat and find your community.";
    showAuthMessage("");
    const dob = $("registerDob");
    if (dob) {
        const today = new Date();
        const minDate = new Date(today.getFullYear() - 13, today.getMonth(), today.getDate());
        dob.max = [minDate.getFullYear(), String(minDate.getMonth()+1).padStart(2,"0"), String(minDate.getDate()).padStart(2,"0")].join("-");
    }
    setTimeout(() => $("registerFullName")?.focus(), 60);
}

async function openGoCatPoliciesScreen() {
    document.body.classList.add("gocat-auth-first");
    $("app")?.classList.remove("hidden");
    $("authScreen")?.classList.remove("hidden");
    $("loginForm")?.classList.add("hidden");
    $("registerForm")?.classList.add("hidden");
    $("resetPasswordForm")?.classList.add("hidden");
    $("policyAcceptance")?.classList.remove("hidden");
    $("resendSignupEmailBtn")?.classList.add("hidden");
    if ($("authTitle")) $("authTitle").textContent = "A few GoCat basics";
    if ($("authSubtitle")) $("authSubtitle").textContent = "Review the policies and accept all four points before using your account.";
    ["acceptGoCatTerms", "acceptGoCatPrivacy", "acceptGoCatGuidelines", "acceptGoCatAge"].forEach(id => {
        const input = $(id);
        if (input) input.checked = false;
    });

    const dobWrap = $("policyDobWrap");
    const dobInput = $("policyDateOfBirth");
    if (dobWrap && dobInput) {
        dobWrap.classList.add("hidden");
        if (pendingRegistration) {
            dobInput.value = pendingRegistration.dateOfBirth;
        } else if (currentUser) {
            try {
                const result = await db.from("gocat_account_private")
                    .select("date_of_birth")
                    .eq("user_id", String(currentUser.id))
                    .maybeSingle();
                if (result.error) throw result.error;
                if (result.data?.date_of_birth) {
                    dobInput.value = String(result.data.date_of_birth).slice(0, 10);
                } else {
                    dobWrap.classList.remove("hidden");
                    const today = new Date();
                    const minDate = new Date(today.getFullYear() - 13, today.getMonth(), today.getDate());
                    dobInput.max = [minDate.getFullYear(), String(minDate.getMonth()+1).padStart(2,"0"), String(minDate.getDate()).padStart(2,"0")].join("-");
                }
            } catch (error) {
                console.warn("Private date-of-birth check:", error.message || error);
                dobWrap.classList.remove("hidden");
            }
        }
    }
    showAuthMessage("");
}

function goBackFromPolicies() {
    if (pendingRegistration) {
        openRegisterScreen();
    } else if (currentUser) {
        signOutGoCat();
        showToast("Browsing as a guest. You can sign in again when you are ready to accept the policies.");
    } else {
        openLoginScreen();
    }
}

async function hasCurrentGoCatPolicyAcceptance() {
    if (!currentUser || !db) return false;
    const result = await db.from("gocat_policy_acceptances")
        .select("policy_version")
        .eq("user_id", String(currentUser.id))
        .eq("policy_version", GOCAT_POLICY_VERSION)
        .maybeSingle();
    if (result.error) throw result.error;
    return !!result.data;
}

async function saveCurrentGoCatPolicyAcceptance() {
    if (!currentUser || !db) throw new Error("Sign in before saving your policy acceptance.");
    const result = await db.from("gocat_policy_acceptances").insert({
        user_id: String(currentUser.id),
        policy_version: GOCAT_POLICY_VERSION,
        terms_accepted: true,
        privacy_accepted: true,
        community_guidelines_accepted: true,
        age_confirmed: true,
        accepted_at: new Date().toISOString()
    });
    if (result.error && result.error.code !== "23505") throw result.error;
}

function openPasswordResetScreen() {
    document.body.classList.add("gocat-auth-first");
    $("app")?.classList.remove("hidden");
    $("authScreen")?.classList.remove("hidden");
    $("loginForm")?.classList.add("hidden");
    $("registerForm")?.classList.add("hidden");
    $("policyAcceptance")?.classList.add("hidden");
    $("resetPasswordForm")?.classList.remove("hidden");
    $("resendSignupEmailBtn")?.classList.add("hidden");
    if ($("authTitle")) $("authTitle").textContent = "Choose a new password";
    if ($("authSubtitle")) $("authSubtitle").textContent = "Create a new password for your GoCat account.";
    showAuthMessage("");
    setTimeout(() => $("resetPassword")?.focus(), 60);
}

function closeAuthModal() {
    const policyStepOpen = $("policyAcceptance") && !$("policyAcceptance").classList.contains("hidden");
    if (currentUser && policyStepOpen) {
        signOutGoCat();
        showToast("You are browsing GoCat as a guest. Accept the policies next time to use your account.");
        return;
    }
    document.body.classList.remove("gocat-auth-first");
    $("authScreen")?.classList.add("hidden");
    showAuthMessage("");
}

function requireAuth(action = "continue") {
    if (currentUser) return true;
    openLoginScreen("Log in to " + action + ".");
    return false;
}

function openApp() {
    document.body.classList.remove("gocat-auth-first");
    $("authScreen")?.classList.add("hidden");
    $("app")?.classList.remove("hidden");
    updateUserInterface();
}

listen("showRegister", "click", openRegisterScreen);
listen("showLogin", "click", () => openLoginScreen());
listen("resetBackToLogin", "click", () => openLoginScreen());
listen("backToRegisterBtn", "click", goBackFromPolicies);
listen("authCloseBtn", "click", closeAuthModal);
listen("continueGuestBtn", "click", closeAuthModal);
document.querySelectorAll("[data-close-auth]").forEach(el => el.addEventListener("click", closeAuthModal));
listen("sidebarSignInBtn", "click", () => openLoginScreen());
document.addEventListener("click", event => {
    if (event.target.closest("[data-login-trigger]")) openLoginScreen();
    const toggle = event.target.closest("[data-password-toggle]");
    if (toggle) {
        const input = $(toggle.dataset.passwordToggle);
        if (input) {
            const reveal = input.type === "password";
            input.type = reveal ? "text" : "password";
            toggle.innerHTML = reveal
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 3 18 18"/><path d="M10.6 6.2A10.8 10.8 0 0 1 12 6c6.4 0 10 6 10 6a16 16 0 0 1-3 3.5"/><path d="M6.2 6.3C3.6 8 2 12 2 12s3.6 6 10 6c1.4 0 2.7-.3 3.8-.8"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
                : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.7"/></svg>';
            toggle.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
            toggle.setAttribute("aria-pressed", String(reveal));
        }
    }
});

listen("loginForm", "submit", async function (event) {
    event.preventDefault();
    const email = $("loginEmail")?.value.trim().toLowerCase() || "";
    const password = $("loginPassword")?.value || "";
    const button = this.querySelector('button[type="submit"]');
    if (!email || !password) return showAuthMessage("Enter your email address and password.");
    if (button) { button.disabled = true; button.textContent = "Logging in..."; }
    try {
        if (!db) throw new Error("Supabase did not load. Refresh the page.");
        const { data, error } = await db.auth.signInWithPassword({ email, password });
        if (error) throw error;
        pendingVerificationEmail = "";
        currentUser = data.user;
        await startGoCat();
    } catch (error) {
        console.error("Login error:", error);
        if (/email not confirmed|confirm your email/i.test(error.message || "")) {
            pendingVerificationEmail = email;
            showAuthMessage("Please confirm your email address first. Check your inbox or spam folder, then use Resend confirmation email.");
            $("resendSignupEmailBtn")?.classList.remove("hidden");
        } else {
            showAuthMessage(error.message || "Log in failed. Check your details and try again.");
        }
    } finally {
        if (button) { button.disabled = false; button.textContent = "Log in"; }
    }
});

listen("forgotPasswordBtn", "click", async function () {
    const email = $("loginEmail")?.value.trim().toLowerCase() || "";
    if (!email) return showAuthMessage("Enter your email address first, then tap Forgot password.");
    if (!db) return showAuthMessage("Supabase did not load. Refresh the page.");
    const button = this;
    button.disabled = true;
    button.textContent = "Sending...";
    try {
        const { error } = await db.auth.resetPasswordForEmail(email, { redirectTo: GOCAT_AUTH_REDIRECT_URL });
        if (error) throw error;
        showAuthMessage("If a GoCat account exists for that email, password reset instructions have been sent. Check your inbox and spam folder.", true);
    } catch (error) {
        console.error("Password reset request:", error);
        showAuthMessage(error.message || "Could not send the password reset email. Try again shortly.");
    } finally {
        button.disabled = false;
        button.textContent = "Forgot password?";
    }
});

listen("forgotEmailBtn", "click", function () {
    showAuthMessage("If you created your account with Google, use Continue with Google. Otherwise, search the inboxes you use for a GoCat signup or confirmation email. For privacy, GoCat cannot reveal an account email address from a username.");
});

listen("resendSignupEmailBtn", "click", async function () {
    if (!pendingVerificationEmail || !db) return showAuthMessage("Create an account first, then request a confirmation email.");
    const button = this;
    button.disabled = true;
    button.textContent = "Sending...";
    try {
        const { error } = await db.auth.resend({ type: "signup", email: pendingVerificationEmail });
        if (error) throw error;
        showAuthMessage("A new confirmation email has been requested. Check your inbox and spam folder.", true);
    } catch (error) {
        console.error("Resend confirmation email:", error);
        showAuthMessage(error.message || "Could not resend the confirmation email. Try again in a minute.");
    } finally {
        button.disabled = false;
        button.textContent = "Resend confirmation email";
    }
});

listen("googleLoginBtn", "click", async function () {
    if (!db) return showAuthMessage("GoCat account service did not load. Refresh and try again.");
    const button = this;
    button.disabled = true;
    const googleLabel = button.querySelector(".google-auth-label");
    if (googleLabel) googleLabel.textContent = "Opening Google…";
    try {
        // Supabase exposes which social providers are enabled through this public settings endpoint.
        // This lets GoCat show a precise setup message rather than appearing to do nothing.
        try {
            const settingsResponse = await guardedSupabaseFetch(SUPABASE_URL + "/auth/v1/settings", {
                headers: { apikey: SUPABASE_KEY }
            });
            if (settingsResponse.ok) {
                const authSettings = await settingsResponse.json();
                if (authSettings?.external && authSettings.external.google === false) {
                    throw new Error("Google provider is disabled in Supabase Auth. Enable Google and add the Google web OAuth Client ID and Secret.");
                }
            }
        } catch (settingsError) {
            if (/Google provider is disabled/i.test(settingsError.message || "")) throw settingsError;
            console.warn("GoCat could not read Supabase provider status before OAuth:", settingsError.message || settingsError);
        }

        const { error } = await db.auth.signInWithOAuth({
            provider: "google",
            options: {
                redirectTo: GOCAT_AUTH_REDIRECT_URL,
                queryParams: { prompt: "select_account" }
            }
        });
        if (error) throw error;
    } catch (error) {
        console.error("GoCat Google OAuth error:", error);
        const detail = String(error.message || "Please try again.");
        const providerUnavailable = /provider.*(not enabled|disabled)|unsupported provider|google.*not.*enabled/i.test(detail);
        showAuthMessage(providerUnavailable
            ? "Google sign-in is disabled in GoCat's Supabase Auth settings. Enable the Google provider and add its Google web OAuth Client ID and Secret."
            : "Google sign-in could not start: " + detail + " Check the Google provider and redirect URL settings in Supabase.");
        button.disabled = false;
        if (googleLabel) googleLabel.textContent = "Continue with Google";
    }
});

listen("registerForm", "submit", async function (event) {
    event.preventDefault();
    const fullName = $("registerFullName")?.value.trim().replace(/\s+/g, " ") || "";
    const username = $("registerUsername")?.value.trim().toLowerCase() || "";
    const dateOfBirth = $("registerDob")?.value || "";
    const email = $("registerEmail")?.value.trim().toLowerCase() || "";
    const password = $("registerPassword")?.value || "";
    const confirmPassword = $("registerConfirm")?.value || "";
    if (!db) return showAuthMessage("GoCat account service is not connected. Refresh and try again.");
    if (fullName.length < 2 || fullName.length > 80) return showAuthMessage("Enter your full name (2 to 80 characters).");
    if (!/^[a-z0-9._]{3,20}$/.test(username)) return showAuthMessage("Username must be 3–20 characters and use only letters, numbers, dots or underscores.");
    if (!isValidGoCatDateOfBirth(dateOfBirth)) return showAuthMessage("GoCat accounts require an age of at least 13, or a higher minimum age where local rules require it.");
    if (!isGoCatStrongPassword(password)) return showAuthMessage("Use at least 8 characters with an uppercase letter, a lowercase letter and a number.");
    if (password !== confirmPassword) return showAuthMessage("Passwords do not match.");

    const duplicate = await db.from("users").select("id").eq("username", username).maybeSingle();
    if (duplicate.error) return showAuthMessage("Could not check username availability: " + duplicate.error.message);
    if (duplicate.data) return showAuthMessage("That username is already taken. Choose another one.");

    pendingRegistration = { fullName, username, dateOfBirth, email, password };
    await openGoCatPoliciesScreen();
});

listen("acceptPoliciesBtn", "click", async function () {
    const accepted = [
        $("acceptGoCatTerms")?.checked,
        $("acceptGoCatPrivacy")?.checked,
        $("acceptGoCatGuidelines")?.checked,
        $("acceptGoCatAge")?.checked
    ];
    if (accepted.some(value => value !== true)) {
        return showAuthMessage("Please accept all four GoCat policy points before continuing.");
    }
    if (!db) return showAuthMessage("GoCat account service is not connected. Refresh and try again.");

    const registration = pendingRegistration;
    let dateOfBirth = registration?.dateOfBirth || "";
    const dobWrap = $("policyDobWrap");
    const dobInput = $("policyDateOfBirth");
    if (!registration && dobWrap && !dobWrap.classList.contains("hidden")) {
        dateOfBirth = dobInput?.value || "";
        if (!isValidGoCatDateOfBirth(dateOfBirth)) {
            return showAuthMessage("Enter a valid date of birth. GoCat requires users to be at least 13, or older where local rules require it.");
        }
    }

    const button = this;
    button.disabled = true;
    button.textContent = registration ? "Creating account…" : "Saving your choices…";
    try {
        if (registration) {
            const { data, error } = await db.auth.signUp({
                email: registration.email,
                password: registration.password,
                options: {
                    emailRedirectTo: GOCAT_AUTH_REDIRECT_URL,
                    data: {
                        username: registration.username,
                        full_name: registration.fullName,
                        date_of_birth: registration.dateOfBirth,
                        gocat_policy_version: GOCAT_POLICY_VERSION,
                        gocat_policy_accepted: true,
                        gocat_policy_accepted_at: new Date().toISOString()
                    }
                }
            });
            if (error) throw error;
            pendingRegistration = null;
            if (data.session && data.user) {
                pendingVerificationEmail = "";
                currentUser = data.user;
                await startGoCat();
                showToast("Welcome to GoCat! Your account is ready.");
            } else {
                pendingVerificationEmail = registration.email;
                openLoginScreen(
                    "Your account request is ready. Confirm the email we sent, then log in to open GoCat.",
                    true
                );
            }
            return;
        }

        if (!currentUser) throw new Error("Your GoCat session expired. Please log in and accept the policies again.");
        await ensureProfile();
        if (dateOfBirth) {
            const dobResult = await db.from("gocat_account_private").upsert({
                user_id: String(currentUser.id),
                date_of_birth: dateOfBirth,
                updated_at: new Date().toISOString()
            }, { onConflict: "user_id" });
            if (dobResult.error) throw dobResult.error;
        }
        await saveCurrentGoCatPolicyAcceptance();
        await startGoCat();
    } catch (error) {
        console.error("GoCat policy/account creation:", error);
        showAuthMessage(error.message || "GoCat could not save your policy acceptance. Please try again.");
    } finally {
        button.disabled = false;
        button.textContent = "Agree & continue";
    }
});

listen("resetPasswordForm", "submit", async function (event) {
    event.preventDefault();
    const password = $("resetPassword")?.value || "";
    const confirmPassword = $("resetPasswordConfirm")?.value || "";
    const button = this.querySelector('button[type="submit"]');
    if (!isGoCatStrongPassword(password)) return showAuthMessage("Use at least 8 characters with an uppercase letter, a lowercase letter and a number.");
    if (password !== confirmPassword) return showAuthMessage("The new passwords do not match.");
    if (button) { button.disabled = true; button.textContent = "Saving..."; }
    try {
        const { data, error } = await db.auth.updateUser({ password });
        if (error) throw error;
        currentUser = data.user || currentUser;
        showAuthMessage("Password updated. Opening your GoCat account...", true);
        await startGoCat();
        showToast("Your password has been updated.");
    } catch (error) {
        console.error("Password update:", error);
        showAuthMessage(error.message || "Could not update your password. Open the reset email link again and retry.");
    } finally {
        if (button) { button.disabled = false; button.textContent = "Save new password"; }
    }
});
/* ---------- 07 PROFILE, ADMIN, DATA LOADING ---------- */

async function loadMyVoiceCallPrivacy() {
    if (!currentUser) return;
    try {
        const result = await db.rpc("gocat_get_my_voice_call_privacy");
        if (result.error) throw result.error;
        currentProfile = {
            ...(currentProfile || {}),
            allow_voice_calls_from: result.data || "mutuals"
        };
    } catch (error) {
        console.warn("Voice-call privacy setting could not load:", error.message || error);
        currentProfile = { ...(currentProfile || {}), allow_voice_calls_from: "mutuals" };
    }
}

async function loadMyVoiceMessagePrivacy() {
    if (!currentUser) return;
    try {
        const result = await db.rpc("gocat_get_my_voice_message_privacy");
        if (result.error) throw result.error;
        currentProfile = {
            ...(currentProfile || {}),
            allow_voice_messages_from: result.data || "mutuals"
        };
    } catch (error) {
        console.warn("Voice-message privacy setting could not load:", error.message || error);
        currentProfile = { ...(currentProfile || {}), allow_voice_messages_from: "mutuals" };
    }
}

async function persistSignupDetails(profile, publicColumns) {
    let nextProfile = { ...(profile || {}) };
    const metadata = currentUser?.user_metadata || {};
    const fullName = String(metadata.full_name || metadata.name || "").trim().slice(0, 80);
    const dob = String(metadata.date_of_birth || "");

    if (fullName && !nextProfile.full_name) {
        const updated = await db.from("users").update({ full_name: fullName })
            .eq("id", String(currentUser.id)).select(publicColumns).maybeSingle();
        if (updated.error) throw updated.error;
        if (updated.data) nextProfile = { ...nextProfile, ...updated.data };
    }

    if (isValidGoCatDateOfBirth(dob)) {
        const saved = await db.from("gocat_account_private").upsert({
            user_id: String(currentUser.id),
            date_of_birth: dob,
            updated_at: new Date().toISOString()
        }, { onConflict: "user_id" });
        if (saved.error) throw saved.error;
        const cleared = await db.auth.updateUser({ data: { date_of_birth: null } });
        if (cleared.error) console.warn("GoCat private birth-date metadata cleanup:", cleared.error.message);
        else if (cleared.data?.user) currentUser = cleared.data.user;
    }
    return nextProfile;
}

async function ensureProfile() {
    const publicColumns = "id,username,full_name,bio,avatar_path,created_at,channel_theme,is_private,show_followers,show_following,allow_messages_from,allow_comments_from,show_activity_status,send_read_receipts,account_discoverable,default_video_visibility";
    const existing = await db.from("users").select(publicColumns).eq("id", currentUser.id).maybeSingle();
    if (existing.error) throw existing.error;

    if (existing.data) {
        currentProfile = await persistSignupDetails(existing.data, publicColumns);
        return;
    }

    const metadata = currentUser.user_metadata || {};
    const base = (metadata.username || (currentUser.email || "gocat_user").split("@")[0])
        .trim().replace(/\s+/g, "_").slice(0, 20) || "gocat_user";
    const fullName = String(metadata.full_name || metadata.name || "").trim().slice(0, 80);

    for (let attempt = 0; attempt < 4; attempt++) {
        const username = attempt === 0 ? base : base.slice(0, 14) + "_" + Math.random().toString(36).slice(2, 6);
        const insert = await db.from("users")
            .insert({ id: currentUser.id, username, full_name: fullName, email: currentUser.email, created_at: Date.now(), channel_theme: "emerald" })
            .select(publicColumns)
            .maybeSingle();

        if (!insert.error) {
            currentProfile = await persistSignupDetails(insert.data || { id: currentUser.id, username, full_name: fullName, created_at: Date.now() }, publicColumns);
            return;
        }
        if (!/duplicate|unique/i.test(insert.error.message || "")) throw insert.error;
        const again = await db.from("users").select(publicColumns).eq("id", currentUser.id).maybeSingle();
        if (again.error) throw again.error;
        if (again.data) { currentProfile = await persistSignupDetails(again.data, publicColumns); return; }
    }
    throw new Error("Could not create your profile.");
}
async function loadAdminStatus() {
    isGoCatAdmin = false;

    try {
        const result = await db.rpc("is_gocat_admin");
        if (result.error) {
            console.warn("Admin check skipped:", result.error.message);
            return;
        }
        isGoCatAdmin = result.data === true;
    } catch (error) {
        console.warn("Admin check skipped:", error.message);
    }
}

async function loadUsers() {
    // Public creator data only. Private fields such as email, password_hash,
    // and moderation flags are never selected by the public profile query.
    const result = await db
        .from("users")
        .select("id,username,full_name,bio,avatar_path,created_at,channel_theme,is_private,show_followers,show_following,allow_messages_from,allow_comments_from,show_activity_status,send_read_receipts,account_discoverable,default_video_visibility")
        .order("created_at", { ascending: false });

    if (result.error) throw result.error;

    users = result.data || [];

    if (currentProfile && !users.some(u => String(u.id) === String(currentProfile.id))) {
        users.unshift(currentProfile);
    }

    // Moderation status comes from a database function that verifies the
    // caller against public.gocat_admins before returning any status values.
    if (isGoCatAdmin) {
        const moderation = await db.rpc("gocat_admin_list_ban_status");
        if (moderation.error) {
            console.warn("Admin moderation status could not load:", moderation.error.message);
        } else {
            const bannedById = new Map(
                (moderation.data || []).map(row => [String(row.user_id), row.is_banned === true])
            );
            users = users.map(user => ({
                ...user,
                is_banned: bannedById.get(String(user.id)) === true
            }));
        }
    }

    if (currentUser) {
        const loadedProfile = users.find(u => String(u.id) === String(currentUser.id));
        if (loadedProfile) {
            // Voice privacy columns are deliberately not selectable from the
            // public users table. Keep the values loaded through the private
            // "my preference" RPCs when a normal feed refresh replaces the
            // current profile object.
            currentProfile = {
                ...loadedProfile,
                allow_voice_calls_from: currentProfile?.allow_voice_calls_from || "mutuals",
                allow_voice_messages_from: currentProfile?.allow_voice_messages_from || "mutuals"
            };
        }
    }
}

async function loadVideos() {
    const [videoResult, likeResult, commentResult] = await Promise.all([
        db.from("videos").select("*").order("created_at", { ascending: false }),
        db.from("likes").select("video_id,user_id"),
        db.from("comments").select("*").order("created_at", { ascending: true })
    ]);

    if (videoResult.error) throw videoResult.error;
    if (likeResult.error) throw likeResult.error;
    if (commentResult.error) throw commentResult.error;

    const allLikes = likeResult.data || [];
    const allComments = commentResult.data || [];

    videos = (videoResult.data || []).map(video => ({
        ...video,
        likes: allLikes.filter(l => String(l.video_id) === String(video.id)).map(l => String(l.user_id)),
        comments: allComments.filter(c => String(c.video_id) === String(video.id))
    }));
}

async function loadPagedRows(makeQuery, pageSize = 500) {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
        const result = await makeQuery().range(offset, offset + pageSize - 1);
        if (result.error) throw result.error;

        const page = result.data || [];
        rows.push(...page);
        if (page.length < pageSize) break;
    }
    return rows;
}

async function loadFollows() {
    const realFollows = await loadPagedRows(() => db.from("follows")
        .select("follower_id,following_id")
        .order("follower_id", { ascending: true })
        .order("following_id", { ascending: true }));
    follows = realFollows;

    try {
        followerOverrides = await loadPagedRows(() => db.from("gocat_follower_overrides")
            .select("user_id,follower_count")
            .order("user_id", { ascending: true }));
    } catch (error) {
        followerOverrides = [];
        console.warn("Follower display overrides could not load; using real follow counts:", error.message || error);
    }
}

async function loadFollowRequests() {
    if (!currentUser) { followRequests = []; return; }
    const columns = "id,requester_id,target_id,status,created_at";
    const [incoming, outgoing] = await Promise.all([
        db.from("gocat_follow_requests").select(columns)
            .eq("target_id", currentUser.id).eq("status", "pending"),
        db.from("gocat_follow_requests").select(columns)
            .eq("requester_id", currentUser.id).eq("status", "pending")
    ]);
    if (incoming.error) throw incoming.error;
    if (outgoing.error) throw outgoing.error;
    followRequests = [...(incoming.data || []), ...(outgoing.data || [])];
}

async function loadFeaturedCreators() {
    const result = await db.from("gocat_featured_creators")
        .select("user_id,featured_by,created_at,expires_at");
    if (result.error) {
        featuredCreators = [];
        console.warn("Featured creator placements could not load:", result.error.message);
        return;
    }
    featuredCreators = result.data || [];
}

async function loadWeeklyCreatorLeaderboard() {
    const result = await db.rpc("gocat_weekly_creator_leaderboard");
    if (result.error) {
        weeklyCreatorLeaders = [];
        console.warn("Weekly creator leaderboard could not load:", result.error.message);
        return;
    }
    weeklyCreatorLeaders = result.data || [];
}

function isFeaturedCreator(userId) {
    return featuredCreators.some(item =>
        String(item.user_id) === String(userId) &&
        (!item.expires_at || new Date(item.expires_at).getTime() > Date.now())
    );
}

async function loadPosts() {
    const result = await db.from("posts").select("*").order("created_at", { ascending: false });

    if (result.error) {
        console.warn("Posts table:", result.error.message);
        posts = [];
        return;
    }

    const [likesResult, commentsResult] = await Promise.all([
        db.from("post_likes").select("post_id,user_id"),
        db.from("post_comments").select("*").order("created_at", { ascending: true })
    ]);

    if (likesResult.error) console.warn("Post likes:", likesResult.error.message);
    if (commentsResult.error) console.warn("Post comments (run gocat-fixes.sql):", commentsResult.error.message);

    const allLikes = likesResult.data || [];
    const allComments = commentsResult.data || [];

    posts = (result.data || []).map(post => ({
        ...post,
        likes: allLikes.filter(l => String(l.post_id) === String(post.id)).map(l => String(l.user_id)),
        comments: allComments.filter(c => String(c.post_id) === String(post.id))
    }));
}

async function loadAllData() {
    if (supabaseServiceRestricted && Date.now() < supabaseRetryAt) {
        return ["Supabase service temporarily restricted by cached egress quota"];
    }
    // Load each area independently so one denied/temporarily unavailable table
    // cannot prevent the homepage and the other sections from appearing.
    const jobs = [
        ["creators", loadUsers],
        ["videos", loadVideos],
        ["follows", loadFollows],
        ["follow requests", loadFollowRequests],
        ["posts", loadPosts],
        ["featured creators", loadFeaturedCreators],
        ["weekly creator leaderboard", loadWeeklyCreatorLeaderboard]
    ];

    const results = await Promise.allSettled(jobs.map(([, load]) => load()));
    const failures = results
        .map((result, index) => result.status === "rejected"
            ? jobs[index][0] + ": " + (result.reason?.message || result.reason)
            : null)
        .filter(Boolean);

    if (failures.length) {
        console.warn("Some GoCat sections could not load:", failures.join(" | "));
    }
    return failures;
}

function renderLivePage() {
    renderSuggestedCreators();

    // Never replace a video element while the viewer is watching it.
    // Realtime changes are held until the clip ends or the viewer leaves the page.
    if (activePlaybackVideoId) {
        liveRenderPending = true;
        return;
    }

    liveRenderPending = false;
    if (currentPage === "home") renderHomeFeed();
    if (currentPage === "reels") renderReels();
    if (currentPage === "explore") renderExplore();
    if (currentPage === "following" && currentUser) renderFollowing();
    if (currentPage === "posts") renderPosts();
    if (currentPage === "profile") renderProfile();
    if (currentPage === "chats" && currentUser) {
        renderChatFriends();
        if (currentChatUserId) loadMessages();
    }
}

function queueLiveRefresh(delay = 450) {
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(async () => {
        if (!db || document.hidden) return;
        if (supabaseServiceRestricted && Date.now() < supabaseRetryAt) return;

        // View-count updates and other realtime events must not reset playback.
        if (activePlaybackVideoId) {
            liveRenderPending = true;
            return;
        }

        try { await loadAllData(); renderLivePage(); }
        catch (error) { console.warn("Live feed refresh:", error.message || error); }
    }, delay);
}

function subscribeToLiveFeed() {
    if (!db || supabaseServiceRestricted) return;
    if (feedRealtimeChannel) db.removeChannel(feedRealtimeChannel);
    const tables = ["videos", "likes", "comments", "posts", "post_likes", "post_comments", "follows", "gocat_featured_creators", "gocat_follower_overrides"];
    let channel = db.channel("gocat-live-feed");
    tables.forEach(table => {
        channel = channel.on("postgres_changes", { event: "*", schema: "public", table }, () => queueLiveRefresh());
    });
    ["watch_history", "gocat_notifications"].forEach(table => {
        channel = channel.on("postgres_changes", { event: "*", schema: "public", table }, () => {
            if (!currentUser) return;
            loadAccountPersistence().then(() => {
                if (currentPage === "history") renderHistory();
                if (currentPage === "notifications") renderNotifications();
            }).catch(error => console.warn("Account activity sync:", error.message));
        });
    });
    feedRealtimeChannel = channel.subscribe(status => { feedRealtimeReady = status === "SUBSCRIBED"; });
}

setInterval(() => {
    if (!feedRealtimeReady && !document.hidden && db &&
        !(supabaseServiceRestricted && Date.now() < supabaseRetryAt)) queueLiveRefresh(0);
}, 60000);
document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !(supabaseServiceRestricted && Date.now() < supabaseRetryAt)) queueLiveRefresh(80);
});


/* ---------- 08 START APP ---------- */

async function startGoCat() {
    try {
        if (!currentUser) throw new Error("No signed-in user was found.");

        const hasSavedAcceptance = await hasCurrentGoCatPolicyAcceptance();
        const metadata = currentUser.user_metadata || {};
        const acceptedDuringSignup =
            metadata.gocat_policy_version === GOCAT_POLICY_VERSION &&
            metadata.gocat_policy_accepted === true;

        if (!hasSavedAcceptance && !acceptedDuringSignup) {
            await openGoCatPoliciesScreen();
            return;
        }

        await ensureProfile();
        if (!hasSavedAcceptance) await saveCurrentGoCatPolicyAcceptance();

        await loadMyVoiceCallPrivacy();
        await loadMyVoiceMessagePrivacy();
        await loadAdminStatus();
        await loadAllData();
        currentProfileUserId = currentUser.id;
        await loadAccountPersistence();
        updateUserInterface();
        openApp();
        subscribeToLiveFeed();
        renderEverything();
        openPage("home");
        checkSharedVideoLink();
        activateIncomingShareInbox();
    } catch (error) {
        console.error("GoCat startup:", error);
        if (supabaseServiceRestricted) {
            await startGuestGoCat();
            renderSupabaseRestrictionBanner();
            return;
        }
        openApp();
        openLoginScreen("Could not load your GoCat account: " + (error.message || error));
    }
}

async function startGuestGoCat() {
    currentUser = null;
    currentProfile = null;
    currentProfileUserId = null;
    currentChatUserId = null;
    isGoCatAdmin = false;
    notifications = [];

    try {
        await loadAllData();
    } catch (error) {
        // Keep the public shell usable even if Supabase cannot be reached.
        console.error("Guest data startup:", error);
    }

    updateUserInterface();
    openApp();
    renderSupabaseRestrictionBanner();
    subscribeToLiveFeed();

    try {
        renderEverything();
    } catch (error) {
        console.error("GoCat first render:", error);
    }

    // Always select Home on first load, including partial/offline startup.
    try {
        openPage("home");
    } catch (error) {
        console.error("GoCat home navigation:", error);
        currentPage = "home";
        document.querySelectorAll(".page-section").forEach(section => {
            section.classList.toggle("hidden", section.id !== "page-home");
        });
    }

    checkSharedVideoLink();
    activateIncomingShareInbox();
}

function updateUserInterface() {
    const signedIn = !!currentUser;
    const username = signedIn ? getCurrentAccountName() : "Guest";
    if ($("welcomeName")) $("welcomeName").textContent = username;
    if ($("sidebarUsername")) $("sidebarUsername").textContent = username;
    if ($("settingsUsername")) $("settingsUsername").textContent = username;
    if ($("settingsEmail")) $("settingsEmail").textContent = signedIn ? (currentUser.email || "") : "Browsing without an account";
    paintAvatar("sidebarAvatar", username, currentProfile?.avatar_path || "");
    paintAvatar("settingsAvatar", username, currentProfile?.avatar_path || "");
    if ($("topProfileBtn")) {
        if (signedIn) {
            paintAvatar("topProfileBtn", username, currentProfile?.avatar_path || "");
            $("topProfileBtn").classList.remove("guest-signin-btn");
            $("topProfileBtn").setAttribute("aria-label", "Open your channel");
        } else {
            $("topProfileBtn").textContent = "Sign in";
            $("topProfileBtn").classList.add("guest-signin-btn");
            $("topProfileBtn").setAttribute("aria-label", "Sign in to GoCat");
        }
    }
    $("logoutBtn")?.classList.toggle("hidden", !signedIn);
    $("sidebarSignInBtn")?.classList.toggle("hidden", signedIn);
    $("settingsLogout")?.classList.toggle("hidden", !signedIn);
    $("adminNavBtn")?.classList.toggle("hidden", !isGoCatAdmin);
}


/* ---------- 09 CARDS ---------- */

const avatar = (name, cls = "", path = "") => `<span class="avatar ${cls}" style="${avatarBg(name)}">${path ? `<img src="${esc(storageURL("profile-avatars", path))}" alt="" loading="lazy">` : esc(initial(name))}</span>`;

const pill = (ic, label, attr, cls = "") =>
    `<button class="pill ${cls}" ${attr}>${icon(ic)}<span>${label}</span></button>`;

function videoCard(video) {
    const username = getUsername(video.owner_id);
    const liked = hasLiked(video);
    const following = isFollowing(video.owner_id);

    return `
        <article class="video-card">
            <div class="video-player-wrap">
                <video class="video-player" src="${esc(getVideoURL(video.storage_path))}"
                    ${video.thumbnail_path ? 'poster="' + esc(getVideoURL(video.thumbnail_path)) + '"' : ""}
                    controls playsinline preload="none" data-play-video="${esc(video.id)}"></video>
            </div>

            <div class="video-body">
                <button class="avatar-btn" data-profile-user="${esc(video.owner_id)}">${avatar(username, "", getUser(video.owner_id)?.avatar_path || "")}</button>

                <div class="video-text">
                    <h3>${esc(video.title)}</h3>
                    <div class="video-sub">
                        <button class="link-btn" data-profile-user="${esc(video.owner_id)}">${esc(username)}</button>
                    </div>
                    <div class="video-sub"><span>${compact(video.views)} views</span><span>${formatDate(video.created_at)}</span></div>
                </div>

                ${!isOwnContent(video.owner_id)
                    ? `<button class="follow-btn ${following ? "on" : ""}" data-follow-user="${esc(video.owner_id)}">${following ? "Following" : "Follow"}</button>`
                    : ""}
            </div>

            ${video.description ? `<p class="video-desc">${esc(video.description)}</p>` : ""}

            <div class="video-actions">
                ${pill("heart", video.likes?.length || 0, `data-like-video="${esc(video.id)}"`, liked ? "liked" : "")}
                ${pill("message", video.comments?.length || 0, `data-comments-video="${esc(video.id)}"`)}
                ${canManageContent(video.owner_id) ? pill("edit", "Edit", `data-edit-video="${esc(video.id)}"`) : ""}
                ${pill("share", "Share", `data-share-video="${esc(video.id)}"`)}
                ${canManageContent(video.owner_id) ? pill("trash", "Delete", `data-delete-video="${esc(video.id)}"`, "delete-btn") : ""}
            </div>
        </article>
    `;
}

function linkifyPostText(value) {
    const escaped = esc(value ?? "");
    return escaped.replace(/https?:\/\/[^\s<]+/gi, match => {
        let href = match;
        let trailing = "";
        while (/[),.!?;:]$/.test(href)) {
            trailing = href.slice(-1) + trailing;
            href = href.slice(0, -1);
        }
        if (!href) return match;
        return `<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>${trailing}`;
    });
}

function postCard(post) {
    const username = getUsername(post.user_id);
    const liked = hasLiked(post);
    const imageURL = getPostImageURL(post.media_path);
    const canEditThisPost = canManageContent(post.user_id);

    return `
        <article class="post-card" data-post-id="${esc(post.id)}">
            <div class="post-head">
                ${avatar(username, "", getUser(post.user_id)?.avatar_path || "")}
                <div class="post-meta">
                    <strong>${esc(username)}</strong>
                    <small>${formatDate(post.created_at)}</small>
                </div>
                ${canEditThisPost ? pill("edit", "Edit", `data-edit-post="${esc(post.id)}"`) : ""}
                ${canManageContent(post.user_id) ? pill("trash", "Delete", `data-delete-post="${esc(post.id)}"`, "delete-btn") : ""}
            </div>

            ${post.content ? `<p class="post-content">${linkifyPostText(post.content)}</p>` : ""}
            ${imageURL ? `<img class="post-image" src="${esc(imageURL)}" alt="Post image" loading="lazy">` : ""}

            <div class="post-actions">
                ${pill("heart", post.likes?.length || 0, `data-like-post="${esc(post.id)}"`, liked ? "liked" : "")}
                ${pill("message", post.comments?.length || 0, `data-comments-post="${esc(post.id)}"`)}
                ${pill("share", "Share", `data-share-post="${esc(post.id)}"`)}
            </div>
        </article>
    `;
}

function homeReelCard(video) {
    return `
        <article class="home-short-card">
            <button class="home-short-open" data-open-reel-id="${esc(video.id)}">
                <div class="home-short-thumb">
                    <video src="${esc(getVideoURL(video.storage_path))}"
                        ${video.thumbnail_path ? 'poster="' + esc(getVideoURL(video.thumbnail_path)) + '"' : ""}
                        muted playsinline preload="none"></video>
                    <div class="home-short-grad"></div>
                    <strong class="home-short-title">${esc(video.title)}</strong>
                </div>
                <div class="home-short-info"><small>${compact(video.views)} views</small></div>
            </button>
        </article>
    `;
}


/* ---------- 10 HOME FEED ---------- */

function getHomeFeedData() {
    const query = $("searchInput")?.value.trim().toLowerCase() || "";

    const matches = (item, type) => {
        if (!query) return true;
        const owner = type === "post" ? item.user_id : item.owner_id;
        return [item.title, item.description, item.content, getUsername(owner)]
            .join(" ").toLowerCase().includes(query);
    };

    const topicOK = v => activeHomeTopic === "All" || v.topic === activeHomeTopic;

    const score = video => {
        let points = isFollowing(video.owner_id) ? 4 : 0;
        const ageHours = (Date.now() - new Date(video.created_at).getTime()) / 3600000;
        points += Math.max(0, 4 - ageHours / 24);
        points += Math.min(Number(video.views || 0) / 100, 3);
        points += Math.min((video.likes?.length || 0) / 5, 2);
        return points;
    };

    return {
        regularVideos: videos.filter(v => !isReel(v) && topicOK(v) && matches(v, "video")).sort((a, b) => score(b) - score(a)),
        shorts: videos.filter(v => isReel(v) && topicOK(v) && matches(v, "video")).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
        communityPosts: posts.filter(p => matches(p, "post")).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    };
}

function buildHomeFeedCycles() {
    const data = getHomeFeedData();
    let vi = 0, si = 0, pi = 0;
    const cycles = [];

    while (vi < data.regularVideos.length || si < data.shorts.length || pi < data.communityPosts.length) {
        const sections = [];

        if (vi < data.regularVideos.length) {
            const group = data.regularVideos.slice(vi, vi + 4);
            vi += group.length;
            sections.push(`
                <section class="home-feed-section">
                    <div class="home-feed-video-grid">${group.map(videoCard).join("")}</div>
                </section>`);
        }

        if (si < data.shorts.length) {
            const group = data.shorts.slice(si, si + 4);
            si += group.length;
            sections.push(`
                <section class="home-feed-section">
                    <div class="home-feed-heading">
                        <div class="home-shelf-title">
                            <span class="shorts-logo">${icon("shorts")}</span>
                            <h2>Reels</h2>
                        </div>
                        <button class="text-btn" data-go-page="reels">See all</button>
                    </div>
                    <div class="home-shorts-shelf">${group.map(homeReelCard).join("")}</div>
                </section>`);
        }

        if (pi < data.communityPosts.length) {
            const group = data.communityPosts.slice(pi, pi + 2);
            pi += group.length;
            sections.push(`
                <section class="home-feed-section">
                    <div class="home-feed-heading">
                        <h2>From the community</h2>
                        <button class="text-btn" data-go-page="posts">View posts</button>
                    </div>
                    <div class="home-feed-post-grid">${group.map(postCard).join("")}</div>
                </section>`);
        }

        cycles.push(sections.join(""));
    }

    return cycles;
}

function renderHomeFeed() {
    const container = $("homeFeed");
    if (!container) return;

    const cycles = buildHomeFeedCycles();
    const visible = cycles.slice(0, homeVisibleCycles);
    container.innerHTML = visible.join("");

    const data = getHomeFeedData();
    const total = data.regularVideos.length + data.shorts.length + data.communityPosts.length;

    const shown = visible.reduce((sum, html) => {
        const found = html.match(/class="video-card"|class="post-card"|class="home-short-card"/g);
        return sum + (found ? found.length : 0);
    }, 0);

    $("homeEmpty")?.classList.toggle("hidden", total > 0);
    $("homeLoadMoreWrap")?.classList.toggle("hidden", homeVisibleCycles >= cycles.length);
    if ($("homeCount")) $("homeCount").textContent = "Showing " + shown + " of " + total;
}

listen("homeLoadMore", "click", () => { homeVisibleCycles += 1; renderHomeFeed(); });

document.querySelectorAll("[data-topic]").forEach(button => {
    button.addEventListener("click", function () {
        activeHomeTopic = this.dataset.topic;
        homeVisibleCycles = 1;
        document.querySelectorAll("[data-topic]").forEach(i => i.classList.remove("active"));
        this.classList.add("active");
        renderHomeFeed();
    });
});


/* ---------- 11 CREATORS AND FOLLOWS ---------- */

function renderSuggestedCreators() {
    const container = $("suggestedCreators");
    if (!container) return;

    const suggestions = users
        .filter(u => !isOwnContent(u.id) && !isFollowing(u.id) && u.account_discoverable !== false)
        .sort((a, b) => Number(isFeaturedCreator(b.id)) - Number(isFeaturedCreator(a.id)))
        .slice(0, 15);

    container.innerHTML = suggestions.length
        ? suggestions.map(user => `
            <div class="creator-card">
                ${avatar(user.username, "lg")}
                <div class="creator-info">
                    <strong>${esc(user.username)}</strong>
                    <small>${isFeaturedCreator(user.id) ? "✦ Featured creator" : "GoCat creator"}</small>
                </div>
                <button class="mini-follow" data-follow-user="${esc(user.id)}">${followActionLabel(user.id)}</button>
            </div>`).join("")
        : "<p class='muted-text'>You are following everyone here.</p>";
}

async function toggleFollow(userId) {
    if (!requireAuth("follow creators")) return;
    const targetId = String(userId || "").trim();
    if (!targetId || isOwnContent(targetId) || pendingFollowTargets.has(targetId)) return;

    pendingFollowTargets.add(targetId);
    document.querySelectorAll("[data-follow-user]").forEach(button => {
        if (String(button.dataset.followUser) === targetId) {
            button.disabled = true;
            button.setAttribute("aria-busy", "true");
        }
    });

    try {
        const existing = follows.some(f =>
            String(f.follower_id) === String(currentUser.id) && String(f.following_id) === targetId);
        const pending = getPendingFollowRequest(targetId);
        const target = getUser(targetId);

        if (existing) {
            const result = await db.from("follows").delete()
                .eq("follower_id", currentUser.id).eq("following_id", targetId);
            if (result.error) throw result.error;
            follows = follows.filter(f =>
                !(String(f.follower_id) === String(currentUser.id) && String(f.following_id) === targetId));
            showToast("Unfollowed " + getUsername(targetId));
        } else if (pending) {
            const result = await db.from("gocat_follow_requests").delete().eq("id", pending.id);
            if (result.error) throw result.error;
            followRequests = followRequests.filter(request => String(request.id) !== String(pending.id));
            showToast("Follow request cancelled");
        } else if (target?.is_private === true) {
            const result = await db.from("gocat_follow_requests").insert({
                requester_id: currentUser.id,
                target_id: targetId
            });
            if (result.error) throw result.error;
            await loadFollowRequests();
            showToast("Follow request sent to " + getUsername(targetId));
        } else {
            const result = await db.from("follows")
                .insert({ follower_id: currentUser.id, following_id: targetId });
            if (result.error) throw result.error;
            if (!follows.some(f =>
                String(f.follower_id) === String(currentUser.id) && String(f.following_id) === targetId)) {
                follows = [...follows, { follower_id: currentUser.id, following_id: targetId }];
            }
            addLocalNotification("follow", "You started following " + getUsername(targetId));
            showToast("Following " + getUsername(targetId));
        }

        renderEverything();
        renderSettings();
        if ($("followListModal") && !$("followListModal").classList.contains("hidden")) renderFollowList();
    } catch (error) {
        console.error(error);
        try {
            await Promise.all([loadFollows(), loadFollowRequests()]);
            renderEverything();
            renderSettings();
            if ($("followListModal") && !$("followListModal").classList.contains("hidden")) renderFollowList();
        } catch (syncError) {
            console.warn("Could not refresh follows after a failed action:", syncError.message || syncError);
        }
        showToast("Follow error: " + error.message);
    } finally {
        pendingFollowTargets.delete(targetId);
        document.querySelectorAll("[data-follow-user]").forEach(button => {
            if (String(button.dataset.followUser) === targetId) {
                button.disabled = false;
                button.removeAttribute("aria-busy");
            }
        });
    }
}


/* ---------- 12 LIKES AND COMMENTS ---------- */

async function toggleVideoLike(videoId) {
    if (!requireAuth("like videos")) return;
    const video = videos.find(v => String(v.id) === String(videoId));
    if (!video) return;

    video.likes = video.likes || [];
    const me = String(currentUser.id);
    const liked = video.likes.includes(me);

    try {
        const result = liked
            ? await db.from("likes").delete().eq("video_id", videoId).eq("user_id", currentUser.id)
            : await db.from("likes").insert({ video_id: videoId, user_id: currentUser.id });

        if (result.error) throw result.error;

        video.likes = liked ? video.likes.filter(id => id !== me) : [...video.likes, me];

        // Do not rebuild/re-rank the vertical feed after a Reel like. Updating
        // just this Reel keeps its video and scroll position stable.
        if (isReel(video)) {
            const likedNow = !liked;
            document.querySelectorAll("button[data-like-video]").forEach(button => {
                if (String(button.dataset.likeVideo) !== String(videoId)) return;
                button.classList.toggle("liked", likedNow);
                button.setAttribute("aria-pressed", String(likedNow));
                const count = button.closest(".reel-action-group")?.querySelector(".reel-count");
                if (count) count.textContent = String(video.likes.length);
            });
            return;
        }

        renderEverything();

    } catch (error) {
        console.error(error);
        showToast("Like error: " + error.message);
    }
}

async function openComments(videoId) {
    currentCommentVideoId = videoId;
    currentCommentPostId = null;
    currentCommentParentId = null;
    subscribeToComments();
    if ($("commentsModalTitle")) $("commentsModalTitle").textContent = "Video comments";
    if ($("commentsList")) $("commentsList").innerHTML = "<p class='muted-text'>Loading comments...</p>";
    $("commentForm")?.classList.toggle("hidden", !currentUser);
    $("commentGuestPrompt")?.classList.toggle("hidden", !!currentUser);
    showModal("commentsModal");
    await renderComments();
}

async function openPostComments(postId) {
    currentCommentPostId = postId;
    currentCommentVideoId = null;
    currentCommentParentId = null;
    subscribeToComments();
    if ($("commentsModalTitle")) $("commentsModalTitle").textContent = "Post comments";
    if ($("commentsList")) $("commentsList").innerHTML = "<p class='muted-text'>Loading comments...</p>";
    $("commentForm")?.classList.toggle("hidden", !currentUser);
    $("commentGuestPrompt")?.classList.toggle("hidden", !!currentUser);
    showModal("commentsModal");
    await renderComments();
}

async function renderComments() {
    if (!$("commentsList")) return;
    let result;
    if (currentCommentPostId !== null) {
        result = await db.from("post_comments").select("*").eq("post_id", String(currentCommentPostId)).order("created_at", { ascending: true });
    } else if (currentCommentVideoId !== null) {
        result = await db.from("comments").select("*").eq("video_id", currentCommentVideoId).order("created_at", { ascending: true });
    } else return;
    if (result.error) { $("commentsList").textContent = result.error.message; return; }
    const comments = result.data || [];
    const children = new Map();
    comments.forEach(item => {
        const key = item.parent_id ? String(item.parent_id) : "root";
        if (!children.has(key)) children.set(key, []);
        children.get(key).push(item);
    });
    const renderBranch = (parent, depth = 0) => (children.get(parent) || []).map(item => {
        const own = !!currentUser && String(item.user_id) === String(currentUser.id);
        const body = item.content ?? item.text ?? "";
        return `<article class="comment-item ${depth ? "comment-reply" : ""}" data-comment-id="${esc(item.id)}">
            <div class="comment-avatar">${getUser(item.user_id)?.avatar_path ? `<img src="${esc(storageURL("profile-avatars", getUser(item.user_id).avatar_path))}" alt="" loading="lazy">` : esc(initial(getUsername(item.user_id)))}</div>
            <div class="comment-main">
                <div class="comment-meta"><strong>${esc(getUsername(item.user_id))}</strong><small>${formatDate(item.created_at)}</small></div>
                <p>${esc(body)}</p>
                <div class="comment-tools"><button type="button" class="text-btn" data-reply-comment="${esc(item.id)}">Reply</button>${own ? `<button type="button" class="text-btn danger-text" data-delete-comment="${esc(item.id)}">Delete</button>` : ""}</div>
                <div class="comment-replies">${renderBranch(String(item.id), depth + 1)}</div>
            </div>
        </article>`;
    }).join("");
    $("commentsList").innerHTML = comments.length ? renderBranch("root") : "<p class='muted-text'>No comments yet. Start the conversation.</p>";
}

listen("commentForm", "submit", async function (event) {
    event.preventDefault();
    if (!requireAuth("comment or reply")) return;

    const text = $("commentInput")?.value.trim() || "";
    if (!text || (currentCommentVideoId === null && currentCommentPostId === null)) return;

    const button = this.querySelector('button[type="submit"]');
    if (button) button.disabled = true;

    try {
        let result;
        if (currentCommentPostId !== null) {
            result = await db.from("post_comments").insert({
                post_id: String(currentCommentPostId),
                user_id: currentUser.id,
                content: text,
                parent_id: currentCommentParentId,
                created_at: Date.now()
            });
        } else {
            result = await db.from("comments").insert({
                video_id: currentCommentVideoId,
                user_id: currentUser.id,
                text,
                parent_id: currentCommentParentId,
                created_at: Date.now()
            });
        }

        if (result.error) throw result.error;

        $("commentInput").value = "";
        currentCommentParentId = null;
        if ($("commentReplyingTo")) $("commentReplyingTo").textContent = "";
        if ($("commentInput")) $("commentInput").placeholder = "Add a comment";
        if (currentCommentPostId !== null) await loadPosts();
        else await loadVideos();

        await renderComments();
        renderEverything();
        showToast("Comment posted");
    } catch (error) {
        console.error("Comment error:", error);
        showToast("Comment error: " + error.message);
    } finally {
        if (button) button.disabled = false;
    }
});


function subscribeToComments() {
    if (commentRealtimeChannel) db.removeChannel(commentRealtimeChannel);
    const table = currentCommentPostId !== null ? "post_comments" : "comments";
    const key = currentCommentPostId !== null ? "post_id" : "video_id";
    const value = String(currentCommentPostId !== null ? currentCommentPostId : currentCommentVideoId);
    commentRealtimeChannel = db.channel("gocat-comments-" + table + "-" + value)
        .on("postgres_changes", { event: "*", schema: "public", table, filter: key + "=eq." + value }, () => renderComments())
        .subscribe();
}

async function deleteComment(commentId) {
    const table = currentCommentPostId !== null ? "post_comments" : "comments";
    const result = await db.from(table).delete().eq("id", commentId).eq("user_id", currentUser.id);
    if (result.error) return showToast("Could not delete comment: " + result.error.message);
    await renderComments();
    if (currentCommentPostId !== null) await loadPosts(); else await loadVideos();
    renderEverything();
}

function beginCommentReply(commentId) {
    currentCommentParentId = commentId;
    if ($("commentReplyingTo")) $("commentReplyingTo").textContent = "Replying to a comment · ";
    if ($("commentInput")) {
        $("commentInput").placeholder = "Write a reply...";
        $("commentInput").focus();
    }
}

/* ---------- 13 SHARE AND DELETE VIDEO ---------- */

async function shareVideo(videoId) {
    const url = location.origin + "/share/video/" + encodeURIComponent(videoId);

    try {
        if (navigator.share) {
            await navigator.share({ title: "GoCat video", text: "Watch this on GoCat.", url });
        } else if (navigator.clipboard) {
            await navigator.clipboard.writeText(url);
            showToast("Link copied");
        } else {
            showToast("Sharing is not supported here.");
        }
    } catch (error) {
        if (error.name !== "AbortError") showToast("Sharing failed.");
    }
}

function scrollToVideo(videoId) {
    setTimeout(() => {
        document.querySelector(`[data-play-video="${CSS.escape(String(videoId))}"]`)
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 300);
}

function scrollToPost(postId) {
    setTimeout(() => {
        document.querySelector(`[data-post-id="${CSS.escape(String(postId))}"]`)
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 300);
}

async function sharePost(postId) {
    const post = posts.find(item => String(item.id) === String(postId));
    if (!post) return showToast("That post could not be found.");
    const url = location.origin + "/share/post/" + encodeURIComponent(post.id);
    const title = (post.content || "A post on GoCat").trim().slice(0, 120);
    try {
        if (navigator.share) {
            await navigator.share({ title: title, text: "See this post on GoCat.", url });
        } else if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(url);
            showToast("Post link copied");
        } else {
            showToast("Sharing is not supported here.");
        }
    } catch (error) {
        if (error.name !== "AbortError") showToast("Sharing failed.");
    }
}

function checkSharedVideoLink() {
    const params = new URLSearchParams(location.search);
    const postId = params.get("post");
    if (postId) {
        const postIndex = posts.findIndex(item => String(item.id) === String(postId));
        if (postIndex < 0) return showToast("That GoCat post could not be found.");
        // Shared posts can be older than the first visible batch.
        postsVisible = Math.max(postsVisible, postIndex + 1);
        openPage("posts");
        scrollToPost(posts[postIndex].id);
        return;
    }

    const videoId = params.get("video");
    if (!videoId) return;
    const video = videos.find(v => String(v.id) === String(videoId));
    if (!video) return showToast("That video could not be found.");
    if (isReel(video)) openSpecificReel(video.id);
    else {
        openPage("home");
        scrollToVideo(video.id);
    }
}

async function editVideo(videoId) {
    const video = videos.find(item => String(item.id) === String(videoId));
    if (!video || !canManageContent(video.owner_id)) return;

    const isAdminEdit = isGoCatAdmin && String(video.owner_id) !== String(currentUser.id);
    const title = prompt(
        isAdminEdit ? "Edit " + getUsername(video.owner_id) + "'s video title:" : "Edit video title:",
        video.title || ""
    );
    if (title === null) return;
    if (!title.trim()) return showToast("A video needs a title.");

    const description = prompt("Edit video description:", video.description || "");
    if (description === null) return;
    const topic = prompt("Choose a topic (Gaming, Technology, Education, Sports, Music, Art, Cooking, Entertainment, Other):", video.topic || "Other");
    if (topic === null) return;
    const visibility = prompt("Who can watch this video? Enter public, followers, or private:", video.visibility || "public");
    if (visibility === null) return;
    const safeVisibility = ["public", "followers", "private"].includes(visibility.trim().toLowerCase())
        ? visibility.trim().toLowerCase()
        : null;
    if (!safeVisibility) return showToast("Choose public, followers, or private.");

    try {
        let query = db.from("videos").update({
            title: title.trim().slice(0, 100),
            description: description.trim().slice(0, 1000),
            topic: topic.trim().slice(0, 40) || "Other",
            visibility: safeVisibility
        }).eq("id", videoId);
        if (!isAdminEdit) query = query.eq("owner_id", currentUser.id);
        const result = await query.select("id").maybeSingle();
        if (result.error) throw result.error;
        if (!result.data) throw new Error("No video was updated. Check your video update policy.");

        await loadVideos();
        renderEverything();
        showToast(isAdminEdit ? "Creator video updated." : "Video updated.");
    } catch (error) {
        console.error("Video edit error:", error);
        showToast("Video edit failed: " + error.message);
    }
}

document.addEventListener("click", event => {
    const edit = event.target.closest("[data-edit-video]");
    if (!edit) return;
    event.preventDefault();
    editVideo(edit.dataset.editVideo);
});

async function deleteVideo(videoId) {
    const video = videos.find(v => String(v.id) === String(videoId));
    if (!video || !canManageContent(video.owner_id)) return;
    if (!confirm("Delete this video permanently?")) return;

    const result = await db.from("videos").delete().eq("id", videoId);
    if (result.error) return showToast("Delete failed: " + result.error.message);

    if (video.storage_path) {
        const removal = await db.storage.from(VIDEO_BUCKET).remove([video.storage_path]);
        if (removal.error) console.warn("Storage cleanup:", removal.error.message);
    }

    await loadVideos();
    renderEverything();
    showToast("Video deleted");
}


/* ---------- 14 SHORTS ---------- */

function renderReels() {
    const container = $("reelsFeed");
    if (!container) return;

    const allReels = videos.filter(isReel).sort((a, b) => {
        if (window.gocatFeedMode?.() === "latest") {
            return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
        }
        const rank = window.gocatRecommendationScore;
        return typeof rank === "function"
            ? rank(b, "video") - rank(a, "video")
            : new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    const page = allReels.slice(0, reelsVisible);

    if (!allReels.length) {
        container.innerHTML = `
            <div class="reel-empty">
                <div>
                    <h2>No Reels yet</h2>
                    <p>Be the first to publish one.</p>
                    <button class="primary-btn" data-create-short>Create Reel</button>
                </div>
            </div>`;
        $("reelsLoadMoreWrap")?.classList.add("hidden");
        return;
    }

    container.innerHTML = page.map(video => {
        const username = getUsername(video.owner_id);
        const liked = hasLiked(video);

        return `
            <article class="reel-item" data-reel-item="${esc(video.id)}">
                <video class="reel-video" src="${esc(getVideoURL(video.storage_path))}"
                    ${video.thumbnail_path ? 'poster="' + esc(getVideoURL(video.thumbnail_path)) + '"' : ""}
                    playsinline loop ${settings.muted ? "muted" : ""} preload="none"
                    data-play-video="${esc(video.id)}"></video>

                <button class="reel-sound-btn" data-reel-sound aria-label="Toggle sound">
                    ${icon(settings.muted ? "mute" : "volume")}
                </button>

                <div class="reel-shade"></div>

                <div class="reel-info">
                    <div class="reel-user-row">
                        <span class="reel-user-avatar" style="${avatarBg(username)}">${getUser(video.owner_id)?.avatar_path ? `<img src="${esc(storageURL("profile-avatars", getUser(video.owner_id).avatar_path))}" alt="" loading="lazy">` : esc(initial(username))}</span>
                        <button class="reel-username" data-profile-user="${esc(video.owner_id)}">@${esc(username)}</button>
                        ${!isOwnContent(video.owner_id)
                            ? `<button class="reel-follow" data-follow-user="${esc(video.owner_id)}">${isFollowing(video.owner_id) ? "Following" : "Follow"}</button>`
                            : ""}
                    </div>
                    <p class="reel-caption"><strong>${esc(video.title)}</strong></p>
                    ${video.description ? `<p class="reel-caption">${esc(video.description)}</p>` : ""}
                </div>

                <div class="reel-actions" aria-label="Reel actions">
                    <div class="reel-action-group">
                        <button class="reel-action ${liked ? "liked" : ""}" data-like-video="${esc(video.id)}" aria-label="Like" aria-pressed="${liked}">
                            <span class="reel-action-icon">${icon("heart")}</span><span class="reel-action-label">Like</span>
                        </button>
                        <span class="reel-count">${video.likes?.length || 0}</span>
                    </div>
                    <div class="reel-action-group">
                        <button class="reel-action" data-comments-video="${esc(video.id)}" aria-label="Comments">
                            <span class="reel-action-icon">${icon("message")}</span><span class="reel-action-label">Comments</span>
                        </button>
                        <span class="reel-count">${video.comments?.length || 0}</span>
                    </div>
                    <div class="reel-action-group">
                        <button class="reel-action" data-share-video="${esc(video.id)}" aria-label="Share">
                            <span class="reel-action-icon">${icon("share")}</span><span class="reel-action-label">Share</span>
                        </button>
                    </div>
                    ${canManageContent(video.owner_id)
                        ? `<div class="reel-action-group"><button class="reel-action" data-edit-video="${esc(video.id)}" aria-label="Edit"><span class="reel-action-icon">${icon("settings")}</span><span class="reel-action-label">Edit</span></button></div>`
                        : ""}
                    ${canManageContent(video.owner_id)
                        ? `<div class="reel-action-group"><button class="reel-action" data-delete-video="${esc(video.id)}" aria-label="Delete"><span class="reel-action-icon">${icon("trash")}</span><span class="reel-action-label">Delete</span></button></div>`
                        : ""}
                </div>          </article>`;
    }).join("");

    $("reelsLoadMoreWrap")?.classList.toggle("hidden", reelsVisible >= allReels.length);
    observeReels();
}

function applyReelAudioPreference(video) {
    if (!(video instanceof HTMLVideoElement)) return;
    video.defaultMuted = settings.muted;
    video.muted = settings.muted;
}

function updateReelSoundButtons() {
    document.querySelectorAll("[data-reel-sound]").forEach(button => {
        button.innerHTML = icon(settings.muted ? "mute" : "volume");
        button.setAttribute("aria-label", settings.muted ? "Turn Reels sound on" : "Mute Reels");
        button.title = settings.muted ? "Turn sound on for all Reels" : "Mute all Reels";
    });
}

function observeReels() {
    if (reelObserver) reelObserver.disconnect();
    document.querySelectorAll(".reel-video").forEach(applyReelAudioPreference);
    updateReelSoundButtons();

    const feed = $("reelsFeed");
    if (!feed || !("IntersectionObserver" in window)) return;

    reelObserver = new IntersectionObserver(entries => {
        entries.forEach(entry => {
            const video = entry.target;
            applyReelAudioPreference(video);
            if (entry.isIntersecting && settings.autoplay) video.play().catch(() => {});
            else video.pause();
        });
    }, { root: feed, threshold: 0.7 });

    feed.querySelectorAll(".reel-video").forEach(v => reelObserver.observe(v));
}

listen("reelsLoadMore", "click", () => { reelsVisible += PAGE_SIZE; renderReels(); });

function openSpecificReel(videoId) {
    const rankedReels = videos.filter(isReel).sort((a, b) => {
        if (window.gocatFeedMode?.() === "latest") {
            return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
        }
        const rank = window.gocatRecommendationScore;
        return typeof rank === "function"
            ? rank(b, "video") - rank(a, "video")
            : new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    const index = rankedReels.findIndex(v => String(v.id) === String(videoId));
    if (index >= 0) reelsVisible = Math.max(reelsVisible, index + 1);

    openPage("reels");

    setTimeout(() => {
        document.querySelector(`[data-reel-item="${CSS.escape(String(videoId))}"]`)
            ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 250);
}

listen("reelsFeed", "click", function (event) {
    const soundButton = event.target.closest("[data-reel-sound]");
    if (!soundButton) return;

    const video = soundButton.closest(".reel-item")?.querySelector(".reel-video");
    if (!video) return;

    settings.muted = !settings.muted;
    saveSettings();
    document.querySelectorAll(".reel-video").forEach(applyReelAudioPreference);
    updateReelSoundButtons();
    if ($("settingMuted")) $("settingMuted").checked = settings.muted;
    showToast(settings.muted ? "Reels muted" : "Reels sound on");
});


/* ---------- 15 EXPLORE ---------- */

function setExploreTab(mode) {
    exploreMode = mode;
    exploreVisible = 6;

    document.querySelectorAll("[data-explore-tab]").forEach(b => {
        b.classList.toggle("active", b.dataset.exploreTab === mode);
    });

    $("exploreVideos")?.classList.toggle("hidden", mode !== "videos" && mode !== "reels");
    $("explorePeople")?.classList.toggle("hidden", mode !== "people");
    $("explorePosts")?.classList.toggle("hidden", mode !== "posts");

    renderExplore();
}

document.querySelectorAll("[data-explore-tab]").forEach(button => {
    button.addEventListener("click", function () { setExploreTab(this.dataset.exploreTab); });
});

function updateExploreMore(total) {
    $("exploreLoadMoreWrap")?.classList.add("hidden");
    if ($("exploreCount")) {
        $("exploreCount").textContent = "Showing " + total;
    }
}


function renderWeeklyCreatorLeaderboard() {
    const container = $("weeklyCreatorsList");
    if (!container) return;

    if (!weeklyCreatorLeaders.length) {
        container.innerHTML = "<div class='weekly-creators-empty'>No weekly rankings yet. Publish great content and build your audience.</div>";
        return;
    }

    container.innerHTML = weeklyCreatorLeaders.map((creator, index) => {
        const username = creator.username || getUsername(creator.user_id);
        const views = Number(creator.weekly_views || 0);
        const videoCount = Number(creator.active_videos || 0);
        return `
            <button type="button" class="weekly-creator-row" data-profile-user="${esc(creator.user_id)}">
                <span class="weekly-creator-rank">${index + 1}</span>
                ${avatar(username, "md", creator.avatar_path || "")}
                <span class="weekly-creator-details">
                    <strong>${esc(username)}</strong>
                    <small>${compact(views)} views · ${videoCount} videos this week</small>
                </span>
                <span class="weekly-creator-arrow">View channel</span>
            </button>`;
    }).join("");
}

function renderExplore() {
    renderWeeklyCreatorLeaderboard();
    const query = $("searchInput")?.value.trim().toLowerCase() || "";

    const videoMatch = v => !query ||
        String(v.title || "").toLowerCase().includes(query) ||
        String(v.description || "").toLowerCase().includes(query) ||
        getUsername(v.owner_id).toLowerCase().includes(query);

    if (exploreMode === "videos" || exploreMode === "reels") {
        const wantReels = exploreMode === "reels";
        const found = videos
            .filter(v => isReel(v) === wantReels && videoMatch(v))
            .sort((a, b) => {
                const rank = window.gocatRecommendationScore;
                return typeof rank === "function"
                    ? rank(b, "video") - rank(a, "video")
                    : new Date(b.created_at || 0) - new Date(a.created_at || 0);
            });
        const container = $("exploreVideos");

        container.className = wantReels ? "shorts-grid" : "video-grid";
        container.innerHTML = found.length
            ? found.map(wantReels ? homeReelCard : videoCard).join("")
            : "<div class='empty-card' style='grid-column:1/-1'><h3>No results</h3><p>Try a different search.</p></div>";

        updateExploreMore(found.length);
        return;
    }

    if (exploreMode === "people") {
        const found = users.filter(u => !isOwnContent(u.id) && u.account_discoverable !== false && (!query ||
            String(u.username || "").toLowerCase().includes(query) ||
            String(u.bio || "").toLowerCase().includes(query)));

        $("explorePeople").innerHTML = found.map(user => `
            <div class="person-card">
                ${avatar(user.username)}
                <h3>${esc(user.username)}</h3>
                <p>${esc(user.bio || "GoCat creator")}</p>
                <button class="soft-btn" data-profile-user="${esc(user.id)}">View channel</button>
                <button class="${isFollowing(user.id) ? "soft-btn" : "primary-btn"}" data-follow-user="${esc(user.id)}">
                    ${isFollowing(user.id) ? "Following" : "Follow"}
                </button>
            </div>`).join("");

        updateExploreMore(found.length);
        return;
    }

    const found = posts.filter(p => !query ||
        String(p.content || "").toLowerCase().includes(query) ||
        getUsername(p.user_id).toLowerCase().includes(query))
        .sort((a, b) => {
            const rank = window.gocatRecommendationScore;
            return typeof rank === "function"
                ? rank(b, "post") - rank(a, "post")
                : new Date(b.created_at || 0) - new Date(a.created_at || 0);
        });

    $("explorePosts").innerHTML = found.map(postCard).join("");
    updateExploreMore(found.length);
}

listen("exploreLoadMore", "click", () => { exploreVisible += 6; renderExplore(); });


/* ---------- 16 FOLLOWING PAGE ---------- */

function renderFollowing() {
    if (!currentUser) {
        if ($("followingFeed")) $("followingFeed").innerHTML = "";
        $("followingEmpty")?.classList.remove("hidden");
        return;
    }
    const ids = follows
        .filter(f => String(f.follower_id) === String(currentUser.id))
        .map(f => String(f.following_id));

    const selected = videos.filter(v => ids.includes(String(v.owner_id)) && !isReel(v));

    if ($("followingFeed")) $("followingFeed").innerHTML = selected.map(videoCard).join("");
    $("followingEmpty")?.classList.toggle("hidden", selected.length > 0);
}


/* ---------- 17 UPLOAD MODAL ---------- */

function resetUploadForm() {
    $("uploadForm")?.reset();

    if ($("videoFile")) $("videoFile").value = "";
    if ($("selectedVideoName")) $("selectedVideoName").textContent = "";
    $("uploadProgress")?.classList.add("hidden");
    if ($("uploadProgressBar")) $("uploadProgressBar").style.width = "0%";
    if ($("uploadStatus")) $("uploadStatus").textContent = "";

    selectedVideoFile = null;
    exportedReelFile = null;
    window.GoCatStudioTools?.reset?.();
}

function setUploadMode(mode) {
    uploadMode = mode === "short" ? "short" : "video";

    document.querySelectorAll("[data-upload-mode]").forEach(b => {
        b.classList.toggle("active", b.dataset.uploadMode === uploadMode);
    });

    const isS = uploadMode === "short";
    if ($("uploadTitle")) $("uploadTitle").textContent = isS ? "Create a Reel" : "Upload video";
    if ($("uploadDescription")) $("uploadDescription").textContent = isS
        ? "Edit and publish a vertical video."
        : "Publish a video to your GoCat channel.";
    if ($("publishVideoBtn")) $("publishVideoBtn").textContent = isS ? "Publish Reel" : "Publish video";
}

function openUpload(mode = "video") {
    if (!requireAuth("upload videos and Reels")) return;
    resetUploadForm();
    setUploadMode(mode);
    showModal("uploadModal");
}

listen("uploadTopBtn", "click", () => openUpload("video"));
listen("createReelBtn", "click", () => openUpload("short"));

document.querySelectorAll("[data-upload-mode]").forEach(button => {
    button.addEventListener("click", function () {
        if (this.dataset.uploadMode !== uploadMode) setUploadMode(this.dataset.uploadMode);
    });
});

document.addEventListener("click", function (event) {
    const button = event.target.closest("[data-open-upload]");
    if (!button) return;
    openUpload(button.dataset.openUpload === "short" ? "short" : "video");
});


/* ---------- 18 VIDEO FILE SELECTION ---------- */

listen("videoFile", "change", function () {
    const input = this;
    const file = input.files?.[0];

    selectedVideoFile = null;
    exportedReelFile = null;
    if ($("selectedVideoName")) $("selectedVideoName").textContent = "";
    if (!file) return;

    const allowed = ["mp4", "mov", "webm", "m4v", "ogv", "ogg", "3gp", "mkv"];
    const ext = (file.name.split(".").pop() || "").toLowerCase();

    if (!(file.type.startsWith("video/") || allowed.includes(ext))) {
        showToast("Please select a supported video file.");
        input.value = "";
        return;
    }

    if (file.size > MAX_VIDEO_BYTES) {
        showToast("Maximum video size is 500 MB.");
        input.value = "";
        return;
    }

    const tempURL = URL.createObjectURL(file);
    const probe = document.createElement("video");
    probe.preload = "metadata";

    probe.onloadedmetadata = function () {
        const { duration, videoWidth: width, videoHeight: height } = probe;
        URL.revokeObjectURL(tempURL);

        if (!Number.isFinite(duration) || !width || !height) {
            showToast("Could not read video information.");
            input.value = "";
            return;
        }

        if (duration > MAX_VIDEO_DURATION) {
            showToast("GoCat videos can be up to 20 minutes.");
            input.value = "";
            return;
        }

        if (Math.max(width, height) > 3840 || Math.min(width, height) > 2160) {
            showToast("Maximum resolution is 4K UHD.");
            input.value = "";
            return;
        }

        selectedVideoFile = file;

        if ($("selectedVideoName")) {
            $("selectedVideoName").textContent =
                file.name + ", " + (file.size / 1048576).toFixed(2) + " MB, " + width + "x" + height;
        }

        if (uploadMode === "short") prepareReelEditor(file);
        showToast("Video ready");
    };

    probe.onerror = function () {
        URL.revokeObjectURL(tempURL);
        showToast("Your browser could not read this video format.");
        input.value = "";
    };

    probe.src = tempURL;
});


/* ---------- 19 SHORTS EDITOR PREVIEW ---------- */

function prepareReelEditor(file) {
    const preview = $("reelPreview");
    if (!preview) return;

    if (currentObjectURL) URL.revokeObjectURL(currentObjectURL);
    currentObjectURL = URL.createObjectURL(file);

    preview.src = currentObjectURL;
    preview.style.filter = "none";
    preview.style.transform = "none";
    preview.playbackRate = 1;

    if ($("editorProjectStatus")) $("editorProjectStatus").textContent = file.name;
    if ($("editorStatus")) $("editorStatus").textContent = "Choose your edits, then export your Reel.";
    ["previewTextOne", "previewTextTwo", "previewSticker"].forEach(id => { if ($(id)) $(id).textContent = ""; });

    showModal("editorModal");

    preview.onloadedmetadata = function () {
        const duration = preview.duration;

        if ($("trimStart")) { $("trimStart").value = 0; $("trimStart").max = duration; }
        if ($("trimEnd")) { $("trimEnd").value = duration.toFixed(1); $("trimEnd").max = duration; }
        if ($("trimStartRange")) { $("trimStartRange").max = Math.ceil(duration * 10); $("trimStartRange").value = 0; }
        if ($("trimEndRange")) { $("trimEndRange").max = Math.ceil(duration * 10); $("trimEndRange").value = Math.ceil(duration * 10); }
        if ($("timelineDuration")) $("timelineDuration").textContent = formatTime(duration);
        if ($("editorTimecode")) $("editorTimecode").textContent = "00:00 / " + formatTime(duration);

        updateEditorPreview();
    };
}

document.querySelectorAll("[data-editor-tab]").forEach(button => {
    button.addEventListener("click", function () {
        const tab = this.dataset.editorTab;
        document.querySelectorAll("[data-editor-tab]").forEach(i => i.classList.remove("active"));
        this.classList.add("active");
        document.querySelectorAll("[data-editor-panel]").forEach(p => {
            p.classList.toggle("hidden", p.dataset.editorPanel !== tab);
        });
    });
});

function getEditorFilter() {
    const filters = {
        none: "",
        warm: "sepia(.35) saturate(1.25)",
        cool: "hue-rotate(14deg) saturate(.95)",
        mono: "grayscale(1)",
        vivid: "saturate(1.6) contrast(1.08)",
        cinema: "contrast(1.18) saturate(1.12)",
        fade: "brightness(1.08) saturate(.75) contrast(.88)"
    };
    return filters[$("reelFilter")?.value] || "";
}

function updateEditorPreview() {
    const preview = $("reelPreview");
    if (!preview) return;

    const brightness = Number($("reelBrightness")?.value ?? 100);
    const contrast = Number($("reelContrast")?.value ?? 100);
    const saturation = Number($("reelSaturation")?.value ?? 100);
    const blur = Number($("reelBlur")?.value ?? 0);

    preview.style.filter = [
        getEditorFilter(),
        `brightness(${brightness}%)`, `contrast(${contrast}%)`,
        `saturate(${saturation}%)`, `blur(${blur}px)`
    ].filter(Boolean).join(" ");

    preview.style.transform = `rotate(${Number($("reelRotation")?.value || 0)}deg)`;
    preview.playbackRate = Number($("reelSpeed")?.value || 1);

    [["brightnessValue", brightness + "%"], ["contrastValue", contrast + "%"],
     ["saturationValue", saturation + "%"], ["blurValue", blur + "px"]]
        .forEach(([id, v]) => { if ($(id)) $(id).textContent = v; });

    if ($("previewTextOne")) {
        $("previewTextOne").textContent = $("reelOverlayText")?.value || "";
        if ($("reelTextSize")) $("previewTextOne").style.fontSize = Number($("reelTextSize").value) + "px";
        if ($("reelTextColor")) $("previewTextOne").style.color = $("reelTextColor").value;
    }
    if ($("previewTextTwo")) $("previewTextTwo").textContent = $("reelOverlayTextTwo")?.value || "";
    if ($("previewSticker")) $("previewSticker").textContent = $("reelSticker")?.value || "";

    if ($("editorOverlayPreview")) {
        const pos = $("reelTextPosition")?.value;
        $("editorOverlayPreview").style.justifyContent =
            pos === "top" ? "flex-start" : pos === "middle" ? "center" : "flex-end";
    }

    if ($("reelFraming")) {
        preview.style.objectFit = $("reelFraming").value === "contain" ? "contain" : "cover";
    }
}

["reelFilter", "reelBrightness", "reelContrast", "reelSaturation", "reelBlur", "reelSpeed",
 "reelTextPosition", "reelTextSize", "reelTextColor", "reelOverlayText", "reelOverlayTextTwo",
 "reelSticker", "reelFraming", "reelRotation"].forEach(id => {
    listen(id, "input", updateEditorPreview);
    listen(id, "change", updateEditorPreview);
});

function syncTrimInputs(changed) {
    const preview = $("reelPreview");
    if (!preview?.duration) return;

    let start = Number($("trimStart")?.value || 0);
    let end = Number($("trimEnd")?.value || preview.duration);

    if (changed === "start") {
        start = Math.max(0, Math.min(start, end - 0.1));
        if ($("trimStart")) $("trimStart").value = start.toFixed(1);
    }

    if (changed === "end") {
        end = Math.min(preview.duration, Math.max(end, start + 0.1));
        if ($("trimEnd")) $("trimEnd").value = end.toFixed(1);
    }

    if ($("trimStartRange")) $("trimStartRange").value = Math.round(start * 10);
    if ($("trimEndRange")) $("trimEndRange").value = Math.round(end * 10);
    if ($("timelineDuration")) $("timelineDuration").textContent = formatTime(end - start);
}

listen("trimStart", "input", () => syncTrimInputs("start"));
listen("trimEnd", "input", () => syncTrimInputs("end"));

listen("trimStartRange", "input", function () {
    if ($("trimStart")) $("trimStart").value = (Number(this.value) / 10).toFixed(1);
    syncTrimInputs("start");
});

listen("trimEndRange", "input", function () {
    if ($("trimEnd")) $("trimEnd").value = (Number(this.value) / 10).toFixed(1);
    syncTrimInputs("end");
});

listen("reelPreview", "timeupdate", function () {
    if (!this.duration) return;

    if ($("editorTimecode")) {
        $("editorTimecode").textContent = formatTime(this.currentTime) + " / " + formatTime(this.duration);
    }

    const start = Number($("trimStart")?.value || 0);
    const end = Number($("trimEnd")?.value || this.duration);
    const position = Math.max(0, Math.min(100, ((this.currentTime - start) / Math.max(0.1, end - start)) * 100));

    if ($("timelinePlayhead")) $("timelinePlayhead").style.left = position + "%";
    if (this.currentTime >= end) this.pause();
});

listen("editorPreviewPlay", "click", async function () {
    const preview = $("reelPreview");
    if (!preview) return;

    const start = Number($("trimStart")?.value || 0);
    const end = Number($("trimEnd")?.value || preview.duration);

    if (preview.paused) {
        if (preview.currentTime < start || preview.currentTime >= end) preview.currentTime = start;
        try { await preview.play(); } catch { showToast("Preview playback was blocked."); }
    } else {
        preview.pause();
    }
});

listen("reelPreview", "play", () => { if ($("editorPreviewPlay")) $("editorPreviewPlay").textContent = "Ⅱ"; });
listen("reelPreview", "pause", () => { if ($("editorPreviewPlay")) $("editorPreviewPlay").textContent = "▶"; });


/* ---------- 20 MUSIC ---------- */

listen("musicFile", "change", function () {
    const file = this.files?.[0];
    if (!file) return;

    if (!file.type.startsWith("audio/")) {
        showToast("Choose an audio file.");
        this.value = "";
        return;
    }

    if (editorMusicObjectURL) URL.revokeObjectURL(editorMusicObjectURL);
    editorMusicObjectURL = URL.createObjectURL(file);

    if ($("musicFileName")) $("musicFileName").textContent = file.name + ", " + (file.size / 1048576).toFixed(2) + " MB";
    showToast("Music selected");
});

listen("removeMusicBtn", "click", function () {
    if (editorMusicObjectURL) URL.revokeObjectURL(editorMusicObjectURL);
    editorMusicObjectURL = null;
    if ($("musicFile")) $("musicFile").value = "";
    if ($("musicFileName")) $("musicFileName").textContent = "";
    showToast("Music removed");
});

async function loadEditorMusic() {
    const file = $("musicFile")?.files?.[0];
    if (!file) return null;

    if (!editorAudioContext) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        editorAudioContext = new Ctx();
    }

    if (editorAudioContext.state === "suspended") await editorAudioContext.resume();

    return editorAudioContext.decodeAudioData(await file.arrayBuffer());
}


/* ---------- 21 EDITOR EXPORT ---------- */

function drawWrappedText(ctx, text, x, y, maxWidth, lineHeight) {
    let line = "", currentY = y;

    String(text || "").split(/\s+/).forEach(word => {
        const test = line ? line + " " + word : word;

        if (ctx.measureText(test).width > maxWidth && line) {
            ctx.strokeText(line, x, currentY);
            ctx.fillText(line, x, currentY);
            line = word;
            currentY += lineHeight;
        } else {
            line = test;
        }
    });

    if (line) {
        ctx.strokeText(line, x, currentY);
        ctx.fillText(line, x, currentY);
    }
}

function drawEditedFrame(ctx, preview, width, height) {
    const sw = preview.videoWidth, sh = preview.videoHeight;
    if (!sw || !sh) return;

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);

    const framing = $("reelFraming")?.value || "cover";
    const scale = framing === "contain"
        ? Math.min(width / sw, height / sh)
        : Math.max(width / sw, height / sh);

    const dw = sw * scale, dh = sh * scale;
    const rotation = Number($("reelRotation")?.value || 0) * Math.PI / 180;

    ctx.save();
    ctx.translate(width / 2, height / 2);
    ctx.rotate(rotation);

    ctx.filter = [
        getEditorFilter(),
        `brightness(${Number($("reelBrightness")?.value || 100) / 100})`,
        `contrast(${Number($("reelContrast")?.value || 100) / 100})`,
        `saturate(${Number($("reelSaturation")?.value || 100) / 100})`,
        `blur(${Number($("reelBlur")?.value || 0)}px)`
    ].filter(Boolean).join(" ");

    ctx.drawImage(preview, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
    ctx.filter = "none";

    const mainText = $("reelOverlayText")?.value.trim() || "";
    const secondText = $("reelOverlayTextTwo")?.value.trim() || "";
    const sticker = $("reelSticker")?.value || "";
    const color = $("reelTextColor")?.value || "#ffffff";
    const size = Number($("reelTextSize")?.value || 32);
    const position = $("reelTextPosition")?.value || "bottom";

    const textY = position === "top" ? height * 0.15 : position === "middle" ? height * 0.5 : height * 0.82;
    const ratio = width / 720;

    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    if (sticker) {
        ctx.font = `${64 * ratio}px Arial`;
        ctx.fillStyle = "#fff";
        ctx.fillText(sticker, width / 2, textY - 90 * ratio);
    }

    if (mainText) {
        ctx.font = `900 ${Math.round(size * ratio)}px Arial`;
        ctx.fillStyle = color;
        ctx.strokeStyle = "rgba(0,0,0,.85)";
        ctx.lineWidth = Math.max(3, width / 180);
        drawWrappedText(ctx, mainText, width / 2, textY, width * 0.82, size * 1.25 * ratio);
    }

    if (secondText) {
        ctx.font = `600 ${19 * ratio}px Arial`;
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = "rgba(0,0,0,.85)";
        ctx.lineWidth = Math.max(2, width / 260);
        drawWrappedText(ctx, secondText, width / 2, textY + size * 1.8 * ratio, width * 0.82, 25 * ratio);
    }

    ctx.restore();
}

async function buildEditorAudioMix(preview, canvasStream) {
    const Ctx = window.AudioContext || window.webkitAudioContext;

    if (!Ctx) {
        const fallback = preview.captureStream();
        fallback.getAudioTracks().forEach(t => canvasStream.addTrack(t));
        return { cleanup: () => fallback.getTracks().forEach(t => t.stop()) };
    }

    if (!editorAudioContext) editorAudioContext = new Ctx();
    if (editorAudioContext.state === "suspended") await editorAudioContext.resume();

    const destination = editorAudioContext.createMediaStreamDestination();

    if (!editorVideoSource) {
        editorVideoSource = editorAudioContext.createMediaElementSource(preview);
        editorVideoGain = editorAudioContext.createGain();
        editorVideoSource.connect(editorVideoGain);
        editorVideoGain.connect(editorAudioContext.destination);
    }

    editorVideoGain.gain.value = Number($("reelVolume")?.value ?? 100) / 100;
    editorVideoGain.connect(destination);

    let musicSource = null;

    if ($("musicFile")?.files?.[0]) {
        const buffer = await loadEditorMusic();

        if (buffer) {
            const musicGain = editorAudioContext.createGain();
            const target = Number($("musicVolume")?.value ?? 40) / 100;

            musicSource = editorAudioContext.createBufferSource();
            musicSource.buffer = buffer;
            musicSource.loop = true;
            musicGain.gain.value = target;
            musicSource.connect(musicGain);
            musicGain.connect(destination);

            const fadeIn = Number($("musicFadeIn")?.value || 0);
            if (fadeIn > 0) {
                musicGain.gain.setValueAtTime(0, editorAudioContext.currentTime);
                musicGain.gain.linearRampToValueAtTime(target, editorAudioContext.currentTime + fadeIn);
            }

            const fadeOut = Number($("musicFadeOut")?.value || 0);
            const clipDuration = Math.max(0, Number($("trimEnd")?.value || preview.duration) -
                Number($("trimStart")?.value || 0));
            if (fadeOut > 0 && clipDuration > fadeOut) {
                const fadeStart = editorAudioContext.currentTime + clipDuration - fadeOut;
                musicGain.gain.setValueAtTime(target, fadeStart);
                musicGain.gain.linearRampToValueAtTime(0, fadeStart + fadeOut);
            }

            musicSource.start(0);
        }
    }

    destination.stream.getAudioTracks().forEach(t => canvasStream.addTrack(t));

    return {
        cleanup: () => {
            try { musicSource?.stop(); } catch {}
            try { editorVideoGain.disconnect(destination); } catch {}
            destination.stream.getTracks().forEach(t => t.stop());
        }
    };
}

listen("exportReelBtn", "click", async function () {
    const button = this;
    const preview = $("reelPreview");

    if (!selectedVideoFile || !preview) return showToast("Choose a video first.");

    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
        return showToast("Your browser can't export video. Close the editor to upload the original.");
    }

    const start = Math.max(0, Number($("trimStart")?.value || 0));
    const end = Math.min(preview.duration, Number($("trimEnd")?.value || preview.duration));

    if (!Number.isFinite(end) || end <= start) return showToast("Choose a valid trim range.");

    const resolution = Number($("reelResolution")?.value || 720);
    const framing = $("reelFraming")?.value || "cover";
    const width = resolution;
    const height = framing === "square" ? resolution
        : framing === "landscape" ? Math.round(resolution * 9 / 16)
        : framing === "portrait4x5" ? Math.round(resolution * 5 / 4)
        : Math.round(resolution * 16 / 9);
    const fps = Number($("reelFrameRate")?.value || 30);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return showToast("Could not create video canvas.");

    const canvasStream = canvas.captureStream(fps);

    const mimeType = [
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/webm",
        "video/mp4;codecs=avc1.42E01E",
        "video/mp4"
    ].find(type => MediaRecorder.isTypeSupported(type));

    if (!mimeType) {
        canvasStream.getTracks().forEach(t => t.stop());
        return showToast("No supported export format found.");
    }

    button.disabled = true;
    button.textContent = "Exporting...";
    if ($("editorStatus")) $("editorStatus").textContent = "Preparing video and audio...";

    let audioMix = null, animationId = null, finished = false, recorder = null;
    const chunks = [];

    try {
        preview.pause();

        await new Promise((resolve, reject) => {
            if (Math.abs(preview.currentTime - start) < 0.05) return resolve();

            const onSeeked = () => { cleanup(); resolve(); };
            const onError = () => { cleanup(); reject(new Error("Could not seek to trim start.")); };
            const cleanup = () => {
                preview.removeEventListener("seeked", onSeeked);
                preview.removeEventListener("error", onError);
            };

            preview.addEventListener("seeked", onSeeked, { once: true });
            preview.addEventListener("error", onError, { once: true });
            preview.currentTime = start;
        });

        const qualityPreset = $("reelExportQuality")?.value === "high" ? "high" : "compact";
        const baseBitrate = resolution >= 1080
            ? (qualityPreset === "high" ? 7000000 : 4000000)
            : (qualityPreset === "high" ? 4000000 : 2300000);
        const targetBitrate = Math.round(baseBitrate * (fps >= 60 ? 1.5 : fps >= 30 ? 1 : 0.85));

        audioMix = await buildEditorAudioMix(preview, canvasStream);
        try {
            recorder = new MediaRecorder(canvasStream, { mimeType, videoBitsPerSecond: targetBitrate });
        } catch (bitrateError) {
            console.warn("GoCat export bitrate setting unavailable; using browser default:", bitrateError);
            recorder = new MediaRecorder(canvasStream, { mimeType });
        }

        recorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };

        const exportFinished = new Promise((resolve, reject) => {
            recorder.onstop = resolve;
            recorder.onerror = e => reject(e.error || new Error("Export failed."));
        });

        preview.playbackRate = Number($("reelSpeed")?.value || 1);

        const stopExport = () => {
            if (finished) return;
            finished = true;
            preview.pause();
            if (recorder?.state !== "inactive") recorder.stop();
        };

        const drawLoop = () => {
            if (finished) return;
            drawEditedFrame(ctx, preview, width, height);

            if (preview.currentTime >= end || preview.ended) return stopExport();
            animationId = requestAnimationFrame(drawLoop);
        };

        recorder.start(1000);
        await preview.play();

        if ($("editorStatus")) $("editorStatus").textContent = `Exporting ${resolution}p at ${fps} FPS · ${qualityPreset} file size...`;

        drawLoop();
        await exportFinished;

        if (!chunks.length) throw new Error("The exported video is empty.");

        const blob = new Blob(chunks, { type: mimeType });
        if (!blob.size) throw new Error("The exported video is empty.");

        const outputExtension = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
        exportedReelFile = new File([blob], "gocat-short." + outputExtension, {
            type: mimeType,
            lastModified: Date.now()
        });
        window.dispatchEvent(new CustomEvent("gocat:reel-export-ready", { detail: { file: exportedReelFile } }));

        if ($("selectedVideoName")) {
            $("selectedVideoName").textContent = exportedReelFile.name + ", " + (blob.size / 1048576).toFixed(2) + " MB";
        }

        const tooBig = blob.size > MAX_VIDEO_BYTES;
        if ($("editorStatus")) {
            $("editorStatus").textContent = tooBig
                ? "Export finished but exceeds 500 MB. Lower the resolution or frame rate."
                : "Your edited Reel is ready · " + (blob.size / 1048576).toFixed(1) + " MB" +
                  (selectedVideoFile?.size > blob.size
                    ? " · " + Math.round((1 - blob.size / selectedVideoFile.size) * 100) + "% smaller than source"
                    : "");
        }

        hideModal("editorModal");
        showToast(tooBig ? "Export exceeds 500 MB. Reduce export quality." : "Reel exported");

    } catch (error) {
        console.error("Export error:", error);
        if ($("editorStatus")) $("editorStatus").textContent = "Export failed: " + error.message;
        showToast("Export failed: " + error.message);

    } finally {
        finished = true;
        if (animationId) cancelAnimationFrame(animationId);
        preview.pause();
        audioMix?.cleanup();
        canvasStream.getTracks().forEach(t => t.stop());
        button.disabled = false;
        button.textContent = "Export Reel";
    }
});

function closeEditor() {
    $("reelPreview")?.pause();
    hideModal("editorModal");
}

listen("editorCloseBtn", "click", closeEditor);


/* ---------- 22 SUPABASE UPLOAD (TUS with safe fallback) ---------- */

function loadTusLibrary() {
    if (window.tus?.Upload) return Promise.resolve(true);

    if (!tusLibraryPromise) {
        tusLibraryPromise = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = "https://cdn.jsdelivr.net/npm/tus-js-client@4.3.1/dist/tus.min.js";
            script.onload = () => window.tus?.Upload ? resolve(true) : reject(new Error("TUS library is unavailable."));
            script.onerror = () => reject(new Error("Could not load upload library."));
            document.head.appendChild(script);
        }).catch(error => { tusLibraryPromise = null; throw error; });
    }

    return tusLibraryPromise;
}

async function standardUpload(file, path) {
    const result = await db.storage.from(VIDEO_BUCKET).upload(path, file, {
        // Video paths are unique and immutable, so let each browser reuse the file.
        cacheControl: "31536000",
        upsert: false,
        contentType: file.type || "video/mp4"
    });

    if (result.error) throw result.error;
    return result.data;
}

async function uploadVideoFile(file, path, progress) {
    if (!db) throw new Error("GoCat database is unavailable.");
    if (!file || !file.size) throw new Error("Invalid video file.");
    if (file.size > MAX_VIDEO_BYTES) throw new Error("Maximum video size is 500 MB.");

    if (!window.GoCatMedia?.uploadOrFallback) {
        throw new Error("GoCat media uploader did not load. Refresh the page and try again.");
    }

    const result = await window.GoCatMedia.uploadOrFallback(file, {
        purpose: uploadMode === "short" ? "reel" : "video",
        onProgress: progress
    }, async () => {
        const sessionResult = await db.auth.getSession();
        if (sessionResult.error) throw sessionResult.error;
        const session = sessionResult.data.session;
        if (!session?.access_token) throw new Error("Your session expired. Sign in again.");

        progress(0);
        try {
            await loadTusLibrary();
        } catch (error) {
            console.warn("TUS unavailable, using standard upload:", error.message);
            await standardUpload(file, path);
            progress(100);
            return { provider: "supabase", path };
        }

        const projectId = new URL(SUPABASE_URL).hostname.split(".")[0];
        const endpoint = `https://${projectId}.storage.supabase.co/storage/v1/upload/resumable`;

        try {
            await new Promise((resolve, reject) => {
                const upload = new window.tus.Upload(file, {
                    endpoint,
                    retryDelays: [0, 3000, 5000, 10000],
                    headers: { authorization: "Bearer " + session.access_token, apikey: SUPABASE_KEY },
                    uploadDataDuringCreation: true,
                    removeFingerprintOnSuccess: true,
                    chunkSize: 6 * 1024 * 1024,
                    metadata: {
                        bucketName: VIDEO_BUCKET,
                        objectName: path,
                        contentType: file.type || "video/mp4",
                        cacheControl: "31536000"
                    },
                    onError: reject,
                    onProgress: (done, total) => progress(Math.max(0, Math.min(99, Math.round(done / total * 100)))),
                    onSuccess: () => { progress(100); resolve(); }
                });
                upload.start();
            });
            return { provider: "supabase", path };
        } catch (tusError) {
            console.warn("TUS upload failed, retrying with standard upload:", tusError);
            progress(0);
            await standardUpload(file, path);
            progress(100);
            return { provider: "supabase", path };
        }
    });

    if (result.provider === "vercel-blob") {
        return { provider: "vercel-blob", path: result.url, pathname: result.pathname };
    }
    return result;
}


/* Create a lightweight preview image from the selected local video.
   This is best-effort: publishing must still work when a browser codec cannot
   decode a particular file or canvas thumbnail export is unavailable. */
async function generateVideoThumbnail(file, preferredTime = null) {
    if (!file || !(file instanceof Blob) || !file.size || !String(file.type || "").startsWith("video/")) return null;

    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";

    const waitFor = (eventName, timeoutMs = 10000, isReady = null) => new Promise((resolve, reject) => {
        if (typeof isReady === "function" && isReady()) return resolve();
        let timer = null;
        const cleanup = () => {
            if (timer) clearTimeout(timer);
            video.removeEventListener(eventName, onSuccess);
            video.removeEventListener("error", onError);
        };
        const onSuccess = () => { cleanup(); resolve(); };
        const onError = () => { cleanup(); reject(new Error("The browser could not read this video.")); };
        video.addEventListener(eventName, onSuccess, { once: true });
        video.addEventListener("error", onError, { once: true });
        timer = setTimeout(() => {
            cleanup();
            reject(new Error("Video preview generation timed out."));
        }, timeoutMs);
        // Check again after attaching listeners to close the readyState race.
        if (typeof isReady === "function" && isReady()) onSuccess();
    });

    try {
        const metadataReady = waitFor("loadedmetadata", 15000, () => video.readyState >= 1 && video.videoWidth > 0);
        video.src = objectUrl;
        video.load();
        await metadataReady;

        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        const hasPreferredTime = preferredTime !== null && preferredTime !== undefined && preferredTime !== "";
        const requestedTime = hasPreferredTime ? Number(preferredTime) : NaN;
        const targetTime = duration > 0
            ? Math.max(0, Math.min(duration - Math.min(0.08, duration / 10), Number.isFinite(requestedTime)
                ? requestedTime
                : duration * 0.15))
            : 0;

        if (targetTime > 0.03) {
            try {
                const seeked = waitFor("seeked", 12000, () => Math.abs(video.currentTime - targetTime) < 0.04 && video.readyState >= 2);
                video.currentTime = targetTime;
                await seeked;
            } catch (seekError) {
                // Some containers can decode the opening frame but cannot seek
                // reliably. Keep the opening frame instead of losing the poster.
                console.warn("GoCat thumbnail seek skipped; using the first frame:", seekError?.message || seekError);
                try {
                    const firstFrame = waitFor("seeked", 6000, () => video.currentTime < 0.04 && video.readyState >= 2);
                    video.currentTime = 0;
                    await firstFrame;
                } catch (firstFrameError) {
                    console.warn("GoCat first-frame seek also skipped:", firstFrameError?.message || firstFrameError);
                }
            }
        }

        await waitFor("loadeddata", 12000, () => video.readyState >= 2);
        const width = video.videoWidth || 0;
        const height = video.videoHeight || 0;
        if (!width || !height) throw new Error("This video has no readable preview frame.");

        const scale = Math.min(1, 1280 / width, 720 / height);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Canvas preview is unavailable.");
        context.drawImage(video, 0, 0, canvas.width, canvas.height);

        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.84));
        if (!blob || !blob.size) throw new Error("The preview image could not be generated.");
        return new File([blob], "gocat-video-thumbnail.jpg", {
            type: "image/jpeg",
            lastModified: Date.now()
        });
    } finally {
        video.pause();
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(objectUrl);
    }
}

/* ---------- 23 PUBLISH VIDEO OR SHORT ---------- */

async function insertVideoRecord(record) {
    const data = { created_at: Date.now(), ...record };
    let result = await db.from("videos").insert({ id: crypto.randomUUID(), ...data });

    // If "id" is an auto-number column the UUID is rejected, so retry without it.
    if (result.error && /uuid|integer|bigint|identity|invalid input/i.test(result.error.message || "")) {
        result = await db.from("videos").insert(data);
    }

    return result;
}

listen("uploadForm", "submit", async function (event) {
    event.preventDefault();

    const file = exportedReelFile || selectedVideoFile;

    if (!file) return showToast("Select a video first.");
    if (file.size > MAX_VIDEO_BYTES) return showToast("Your video must be smaller than 500 MB.");
    if (!currentUser) return showToast("Please sign in before uploading.");

    const title = $("videoTitle")?.value.trim() || "";
    const description = $("videoDescription")?.value.trim() || "";
    const topic = $("videoTopic")?.value || "Other";

    if (!title) return showToast("Add a video title.");

    const button = $("publishVideoBtn");
    if (!button) return;

    button.disabled = true;
    button.textContent = "Uploading...";

    $("uploadProgress")?.classList.remove("hidden");
    if ($("uploadProgressBar")) $("uploadProgressBar").style.width = "0%";
    if ($("uploadStatus")) $("uploadStatus").textContent = "Preparing upload...";

    const ext = (file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
    const path = currentUser.id + "/" + Date.now() + "-" + Math.random().toString(36).slice(2, 10) + "." + ext;
    const mode = uploadMode;

    let uploaded = false;
    let uploadedProvider = "supabase";
    let uploadedPath = path;
    let uploadedThumbnailPath = null;
    let uploadedThumbnailProvider = "supabase";
    let thumbnailGenerationError = "";

    try {
        const uploadResult = await uploadVideoFile(file, path, percent => {
            if ($("uploadProgressBar")) $("uploadProgressBar").style.width = percent + "%";
            if ($("uploadStatus")) $("uploadStatus").textContent = "Uploading: " + percent + "%";
        });

        uploaded = true;
        uploadedProvider = uploadResult.provider || "supabase";
        uploadedPath = uploadResult.path || path;

        // Public preview images use the same Blob-first route as other public media.
        // Fall back to Supabase only when the Blob uploader is not configured.
        try {
            const chosenThumbnailTime = window.GoCatThumbnailTime;
            const thumbnailFile = await generateVideoThumbnail(file, chosenThumbnailTime);
            if (thumbnailFile) {
                const thumbnailObjectPath = currentUser.id + "/thumbnails/" +
                    Date.now() + "-" + Math.random().toString(36).slice(2, 9) + ".jpg";
                const thumbnailAsset = await window.GoCatMedia.uploadOrFallback(
                    thumbnailFile,
                    { purpose: "post" },
                    async () => {
                        const thumbnailUpload = await db.storage.from(VIDEO_BUCKET).upload(
                            thumbnailObjectPath,
                            thumbnailFile,
                            { cacheControl: "31536000", contentType: "image/jpeg", upsert: false }
                        );
                        if (thumbnailUpload.error) throw thumbnailUpload.error;
                        return { provider: "supabase", path: thumbnailUpload.data?.path || thumbnailObjectPath };
                    }
                );
                uploadedThumbnailProvider = thumbnailAsset.provider || "supabase";
                uploadedThumbnailPath = uploadedThumbnailProvider === "vercel-blob"
                    ? thumbnailAsset.url
                    : thumbnailAsset.path;
            }
        } catch (thumbnailError) {
            thumbnailGenerationError = String(thumbnailError?.message || thumbnailError || "Thumbnail could not be generated.");
            console.warn("GoCat video thumbnail skipped:", thumbnailError);
        }

        if ($("uploadStatus")) $("uploadStatus").textContent = "Saving details...";

        const insert = await insertVideoRecord({
            owner_id: currentUser.id,
            title,
            description,
            topic,
            storage_path: uploadedPath,
            thumbnail_path: uploadedThumbnailPath,
            views: 0,
            is_short: mode === "short",
            visibility: ["public", "followers", "private"].includes($("videoVisibility")?.value)
                ? $("videoVisibility").value
                : (currentProfile?.default_video_visibility || "public")
        });

        if (insert.error) throw insert.error;

        await loadVideos();

        homeVisibleCycles = 1;
        reelsVisible = Math.max(reelsVisible, PAGE_SIZE);

        addLocalNotification("video", (mode === "short" ? "Reel" : "Video") + " published: " + title);
        renderEverything();

        hideModal("uploadModal");
        resetUploadForm();
        showToast((mode === "short" ? "Reel published" : "Video published") +
            (thumbnailGenerationError
                ? ". Thumbnail was not created — use Generate thumbnails on Home to retry."
                : ""));

    } catch (error) {
        console.error("VIDEO UPLOAD ERROR:", error);

        // Remove local-storage uploads if the database record could not be saved.
        if (uploaded && uploadedProvider === "supabase") {
            const removal = await db.storage.from(VIDEO_BUCKET).remove([uploadedPath]);
            if (removal.error) console.error("Could not remove failed upload:", removal.error);
        }
        if (uploadedThumbnailPath && uploadedThumbnailProvider === "supabase") {
            const removal = await db.storage.from(VIDEO_BUCKET).remove([uploadedThumbnailPath]);
            if (removal.error) console.error("Could not remove failed thumbnail:", removal.error);
        }

        let message = error?.message || error?.error_description || "Unknown upload error.";

        if (/row-level security|policy|not authorized|unauthorized/i.test(message)) {
            message += " (Check your Supabase storage and table policies.)";
        } else if (/bucket not found/i.test(message)) {
            message += " (Create a public bucket named \"" + VIDEO_BUCKET + "\".)";
        }

        if ($("uploadStatus")) $("uploadStatus").textContent = message;
        showToast("Upload failed: " + message);

    } finally {
        button.disabled = false;
        button.textContent = uploadMode === "short" ? "Publish Reel" : "Publish video";
    }
});


/* ---------- 24 POSTS ---------- */

listen("postImage", "change", function () {
    if ($("postImageName")) $("postImageName").textContent = this.files?.[0]?.name || "";
});

listen("createPostForm", "submit", async function (event) {
    event.preventDefault();
    if (!requireAuth("publish posts")) return;

    const content = $("postContent")?.value.trim() || "";
    const imageFile = $("postImage")?.files?.[0];

    if (!content && !imageFile) return showToast("Write something or add an image.");
    if (imageFile && !imageFile.type.startsWith("image/")) return showToast("Please select an image.");

    const button = this.querySelector('button[type="submit"]');
    if (button) { button.disabled = true; button.textContent = "Posting..."; }

    let storagePath = null;

    try {
        if (imageFile) {
            const fallbackPath = currentUser.id + "/" + Date.now() + "-" + imageFile.name.replace(/[^a-zA-Z0-9._-]/g, "_");
            const asset = await window.GoCatMedia.uploadOrFallback(imageFile, {
                purpose: "post"
            }, async () => {
                const upload = await db.storage.from(POST_BUCKET).upload(fallbackPath, imageFile, {
                    upsert: false, contentType: imageFile.type, cacheControl: "31536000"
                });
                if (upload.error) throw upload.error;
                return { provider: "supabase", path: fallbackPath };
            });
            storagePath = asset.provider === "vercel-blob" ? asset.url : asset.path;
        }

        // posts.created_at is TIMESTAMPTZ in the live database.
        // Let its DEFAULT now() populate the value instead of sending Date.now().
        const result = await db.from("posts").insert({
            user_id: currentUser.id,
            content,
            media_path: storagePath,
            visibility: ["public", "followers", "private"].includes($("postVisibility")?.value)
                ? $("postVisibility").value
                : (currentProfile?.default_video_visibility || "public")
        });
        if (result.error) throw result.error;

        $("postContent").value = "";
        $("postImage").value = "";
        if ($("postImageName")) $("postImageName").textContent = "";

        await loadPosts();
        addLocalNotification("post", "You published a post");
        renderEverything();
        showToast("Post published");

    } catch (error) {
        console.error("Post error:", error);

        if (storagePath && !window.GoCatMedia?.isRemoteUrl(storagePath)) {
            const removal = await db.storage.from(POST_BUCKET).remove([storagePath]);
            if (removal.error) console.warn("Post cleanup:", removal.error);
        }

        showToast("Post failed: " + error.message);

    } finally {
        if (button) { button.disabled = false; button.textContent = "Post"; }
    }
});

async function togglePostLike(postId) {
    if (!requireAuth("like posts")) return;
    const post = posts.find(p => String(p.id) === String(postId));
    if (!post) return;

    post.likes = post.likes || [];
    const me = String(currentUser.id);
    const liked = post.likes.includes(me);

    try {
        const result = liked
            ? await db.from("post_likes").delete().eq("post_id", postId).eq("user_id", currentUser.id)
            : await db.from("post_likes").insert({ post_id: postId, user_id: currentUser.id });

        if (result.error) throw result.error;

        post.likes = liked ? post.likes.filter(id => id !== me) : [...post.likes, me];
        renderEverything();

    } catch (error) {
        showToast("Like failed: " + error.message);
    }
}

async function editPost(postId) {
    const post = posts.find(p => String(p.id) === String(postId));
    if (!post || !canManageContent(post.user_id)) return;

    const isAdminEdit = isGoCatAdmin && String(post.user_id) !== String(currentUser.id);
    const editedContent = prompt(
        isAdminEdit ? "Edit " + getUsername(post.user_id) + "'s public post:" : "Edit your post:",
        post.content || ""
    );
    if (editedContent === null) return;

    const content = editedContent.trim();
    if (!content && !post.media_path) {
        showToast("A post needs text or an image.");
        return;
    }

    try {
        let query = db.from("posts").update({ content }).eq("id", postId);
        if (!isAdminEdit) query = query.eq("user_id", currentUser.id);
        const result = await query.select("id").maybeSingle();

        if (result.error) throw result.error;
        if (!result.data) throw new Error("No post was updated. Check your Supabase UPDATE policy.");

        await loadPosts();
        renderEverything();
        showToast(isAdminEdit ? "Creator post updated." : "Post updated");
    } catch (error) {
        console.error("Post edit error:", error);
        showToast("Edit failed: " + error.message);
    }
}

async function deletePost(postId) {
    const post = posts.find(p => String(p.id) === String(postId));
    if (!post || !canManageContent(post.user_id)) return;
    if (!confirm("Delete this post permanently?")) return;

    try {
        const result = await db.from("posts").delete().eq("id", postId);
        if (result.error) throw result.error;

        if (post.media_path && !window.GoCatMedia?.isRemoteUrl(post.media_path)) {
            const removal = await db.storage.from(POST_BUCKET).remove([post.media_path]);
            if (removal.error) console.warn("Media cleanup:", removal.error);
        }

        await loadPosts();
        renderEverything();
        showToast("Post deleted");

    } catch (error) {
        showToast("Delete failed: " + error.message);
    }
}

function renderPosts() {
    const container = $("postsFeed");
    if (!container) return;
    $("guestPostPrompt")?.classList.toggle("hidden", !!currentUser);
    $("createPostForm")?.classList.toggle("hidden", !currentUser);
    const audience = $("postVisibility");
    if (audience && !audience.dataset.initialized) {
        audience.value = currentProfile?.default_video_visibility || "public";
        audience.dataset.initialized = "true";
    }

    container.innerHTML = posts.length
        ? posts.slice(0, postsVisible).map(postCard).join("")
        : "<div class='empty-card'><h3>No posts yet</h3><p>Share the first update.</p></div>";

    $("postsLoadMoreWrap")?.classList.toggle("hidden", postsVisible >= posts.length);
}

listen("postsLoadMore", "click", () => { postsVisible += PAGE_SIZE; renderPosts(); });


/* ---------- 25 PROFILE ---------- */

function openOtherProfile(userId) {
    hideModal("followListModal");
    currentProfileUserId = userId;
    profileMode = "home";
    openPage("profile");
}

function renderProfile() {
    const profileId = currentProfileUserId || currentUser?.id;
    if (!profileId) return;
    const profile = getUser(profileId) ||
        (String(currentProfile?.id) === String(profileId) ? currentProfile : null);

    if (!profile) return;

    const own = isOwnContent(profileId);
    const privateRestricted = !own && profile.is_private === true && !isFollowing(profileId);

    if ($("profileUsername")) $("profileUsername").textContent = profile.username || getUsername(profileId);
    if ($("profileFullName")) {
        $("profileFullName").textContent = profile.full_name || "";
        $("profileFullName").classList.toggle("hidden", !profile.full_name);
    }
    if ($("profileChannelHeader")) $("profileChannelHeader").dataset.channelTheme = profile.channel_theme || "emerald";
    if ($("profileEmail")) $("profileEmail").textContent = own ? (currentUser?.email || "") : "";
    if ($("profileBio")) $("profileBio").textContent = profile.bio || "Welcome to GoCat.";
    paintAvatar("profileAvatar", profile.username, profile.avatar_path || "");

    if ($("profileActionBtn")) {
        $("profileActionBtn").textContent = own ? "Edit channel" : followActionLabel(profileId);
        $("profileActionBtn").onclick = function () {
            if (own) {
                $("editUsername").value = profile.username || "";
                $("editFullName").value = profile.full_name || "";
                $("editBio").value = profile.bio || "";
                if ($("editAvatarFile")) $("editAvatarFile").value = "";
                if ($("editChannelTheme")) $("editChannelTheme").value = profile.channel_theme || "emerald";
                if ($("editAvatarName")) $("editAvatarName").textContent = profile.avatar_path ? "Current photo saved" : "No photo selected";
                showModal("editProfileModal");
            } else {
                toggleFollow(profileId);
            }
        };
    }

    const mine = videos.filter(v => String(v.owner_id) === String(profileId));
    const regular = mine.filter(v => !isReel(v));
    const reels = mine.filter(isReel);
    const myPosts = posts.filter(p => String(p.user_id) === String(profileId));

    const set = (id, value) => { if ($(id)) $(id).textContent = value; };
    set("profileVideoCount", regular.length);
    set("profileShortCount", reels.length);
    const followersVisible = own || (!privateRestricted && profile.show_followers !== false);
    const followingVisible = own || (!privateRestricted && profile.show_following !== false);
    set("profileFollowerCount", followersVisible ? compact(getDisplayedFollowerCount(profileId)) : "Hidden");
    set("profileFollowingCount", followingVisible
        ? compact(follows.filter(f => String(f.follower_id) === String(profileId)).length)
        : "Hidden");
    if ($("profileFollowersOpen")) $("profileFollowersOpen").hidden = !followersVisible;
    if ($("profileFollowingOpen")) $("profileFollowingOpen").hidden = !followingVisible;
    set("profilePostCount", myPosts.length);

    const none = text => `<div class="empty-card"><p>${text}</p></div>`;
    const privateNotice = $("profilePrivateNotice");
    if (privateNotice) {
        privateNotice.classList.toggle("hidden", !privateRestricted);
        privateNotice.textContent = getPendingFollowRequest(profileId)
            ? "This account is private. Your follow request is waiting for approval."
            : "This account is private. Follow this creator to see their videos, Reels, posts and Stories.";
    }
    if (privateRestricted) {
        ["profileHome", "profileReels", "profileVideos", "profilePosts"].forEach(id => {
            if ($(id)) $(id).innerHTML = none("This creator's content is private.");
        });
        renderProfileTab(profileMode);
        return;
    }

    if ($("profileHome")) {
        $("profileHome").innerHTML = `
            <div class="section-heading"><h2>Latest videos</h2></div>
            ${regular.length ? `<div class="video-grid">${regular.slice(0, 3).map(videoCard).join("")}</div>` : none("No videos yet.")}
            <div class="section-heading"><h2>Latest Reels</h2></div>
            ${reels.length ? `<div class="shorts-grid">${reels.slice(0, 6).map(homeReelCard).join("")}</div>` : none("No Reels yet.")}
            <div class="section-heading"><h2>Community posts</h2></div>
            <div class="posts-column">${myPosts.length ? myPosts.slice(0, 3).map(postCard).join("") : none("No posts yet.")}</div>`;
    }

    if ($("profileReels")) $("profileReels").innerHTML = reels.length ? `<div class="shorts-grid">${reels.map(homeReelCard).join("")}</div>` : none("No Reels yet.");
    if ($("profileVideos")) $("profileVideos").innerHTML = regular.length ? `<div class="video-grid">${regular.map(videoCard).join("")}</div>` : none("No videos yet.");
    if ($("profilePosts")) $("profilePosts").innerHTML = `<div class="posts-column">${myPosts.length ? myPosts.map(postCard).join("") : none("No posts yet.")}</div>`;

    renderProfileTab(profileMode);
}


function openFollowList(kind) {
    const profileId = currentProfileUserId || currentUser?.id;
    if (!profileId) return;

    followListProfileId = String(profileId);
    followListKind = kind === "following" ? "following" : "followers";

    const profile = getUser(followListProfileId);
    const username = profile?.username || getUsername(followListProfileId);
    const isFollowers = followListKind === "followers";

    if ($("followListTitle")) $("followListTitle").textContent = isFollowers ? "Followers" : "Following";
    if ($("followListSubtitle")) $("followListSubtitle").textContent = "@" + username;
    if ($("followListSearch")) $("followListSearch").value = "";

    renderFollowList();
    showModal("followListModal");
}

function renderFollowList() {
    const body = $("followListBody");
    if (!body || !followListProfileId) return;

    const isFollowers = followListKind === "followers";
    const listProfile = getUser(followListProfileId) ||
        (String(currentProfile?.id) === String(followListProfileId) ? currentProfile : null);
    const privateListBlocked = !isOwnContent(followListProfileId) && (
        listProfile?.is_private === true && !isFollowing(followListProfileId) ||
        (isFollowers && listProfile?.show_followers === false) ||
        (!isFollowers && listProfile?.show_following === false)
    );
    if (privateListBlocked) {
        body.innerHTML = '<div class="follow-list-empty"><strong>This list is private.</strong><span>The creator has limited who can see this list.</span></div>';
        return;
    }
    const ids = [...new Set(follows
        .filter(f => isFollowers
            ? String(f.following_id) === String(followListProfileId)
            : String(f.follower_id) === String(followListProfileId))
        .map(f => String(isFollowers ? f.follower_id : f.following_id))
    )];

    const query = ($("followListSearch")?.value || "").trim().toLowerCase();
    const people = ids
        .map(id => getUser(id))
        .filter(Boolean)
        .filter(user => !query || [user.username, user.bio].join(" ").toLowerCase().includes(query))
        .sort((a, b) => String(a.username || "").localeCompare(String(b.username || "")));

    if (!people.length) {
        const message = query
            ? "No creators match your search."
            : isFollowers
                ? "This creator has no followers yet."
                : "This creator is not following anyone yet.";
        body.innerHTML = `<div class="follow-list-empty"><strong>${esc(message)}</strong><span>Creator connections will appear here.</span></div>`;
        return;
    }

    body.innerHTML = people.map(user => {
        const username = user.username || getUsername(user.id);
        const following = isFollowing(user.id);
        const action = isOwnContent(user.id)
            ? '<span class="follow-list-you">You</span>'
            : `<button type="button" class="${following ? "soft-btn" : "primary-btn"} follow-list-action" data-follow-user="${esc(user.id)}">${followActionLabel(user.id)}</button>`;

        return `
            <div class="follow-list-row">
                <button type="button" class="follow-list-person" data-profile-user="${esc(user.id)}">
                    ${avatar(username, "lg", user.avatar_path || "")}
                    <span class="follow-list-copy">
                        <strong>${esc(username)}</strong>
                        <small>${esc(user.bio || "GoCat creator")}</small>
                    </span>
                </button>
                ${action}
            </div>`;
    }).join("");
}

listen("profileFollowersOpen", "click", () => openFollowList("followers"));
listen("profileFollowingOpen", "click", () => openFollowList("following"));
listen("followListSearch", "input", renderFollowList);

function renderProfileTab(tab) {
    profileMode = tab;

    document.querySelectorAll("[data-profile-tab]").forEach(b => {
        b.classList.toggle("active", b.dataset.profileTab === tab);
    });

    Object.entries({ home: "profileHome", reels: "profileReels", videos: "profileVideos", posts: "profilePosts" })
        .forEach(([name, id]) => $(id)?.classList.toggle("hidden", name !== tab));
}

document.querySelectorAll("[data-profile-tab]").forEach(button => {
    button.addEventListener("click", function () { renderProfileTab(this.dataset.profileTab); });
});

listen("editProfileForm", "submit", async function (event) {
    event.preventDefault();

    const username = $("editUsername")?.value.trim().toLowerCase() || "";
    const fullName = $("editFullName")?.value.trim().replace(/\s+/g, " ") || "";
    const bio = $("editBio")?.value.trim() || "";
    const channelTheme = $("editChannelTheme")?.value || "emerald";
    const avatarFile = $("editAvatarFile")?.files?.[0];

    if (username.length < 3) return showToast("Username must have at least 3 characters.");
    if (fullName.length > 80) return showToast("Your full name must be 80 characters or fewer.");
    if (avatarFile && (!avatarFile.type.startsWith("image/") || avatarFile.size > 2 * 1024 * 1024)) {
        return showToast("Choose a JPG, PNG or WebP image under 2 MB.");
    }

    try {
        let avatarPath = currentProfile?.avatar_path || null;
        if (avatarFile) {
            const fallbackAvatarPath = currentUser.id + "/avatar-" + Date.now() + "." +
                (avatarFile.type.split("/")[1] || "jpg").replace("jpeg", "jpg");
            const blobImageTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
            if (blobImageTypes.includes(avatarFile.type) && window.GoCatMedia?.uploadOrFallback) {
                const avatarAsset = await window.GoCatMedia.uploadOrFallback(
                    avatarFile,
                    { purpose: "post" },
                    async () => {
                        const upload = await db.storage.from("profile-avatars").upload(
                            fallbackAvatarPath,
                            avatarFile,
                            { upsert: true, contentType: avatarFile.type, cacheControl: "31536000" }
                        );
                        if (upload.error) throw upload.error;
                        return { provider: "supabase", path: upload.data?.path || fallbackAvatarPath };
                    }
                );
                avatarPath = avatarAsset.provider === "vercel-blob" ? avatarAsset.url : avatarAsset.path;
            } else {
                const upload = await db.storage.from("profile-avatars").upload(
                    fallbackAvatarPath,
                    avatarFile,
                    { upsert: true, contentType: avatarFile.type, cacheControl: "31536000" }
                );
                if (upload.error) throw upload.error;
                avatarPath = upload.data?.path || fallbackAvatarPath;
            }
        }
        const result = await db.from("users").update({ username, full_name: fullName, bio, avatar_path: avatarPath, channel_theme: channelTheme })
            .eq("id", currentUser.id).select("id,username,full_name,bio,avatar_path,created_at,channel_theme,is_private,show_followers,show_following,allow_messages_from,allow_comments_from,show_activity_status,send_read_receipts,account_discoverable,default_video_visibility").single();
        if (result.error) throw result.error;

        currentProfile = { ...(currentProfile || {}), ...(result.data || {}) };
        await loadAllData();
        currentProfileUserId = currentUser.id;

        renderEverything();
        updateUserInterface();
        hideModal("editProfileModal");
        showToast("Channel updated");

    } catch (error) {
        showToast("Profile update failed: " + error.message);
    }
});


/* ---------- 26 CREATOR STUDIO ---------- */

async function renderStudio() {
    if (!currentUser) return;
    const mine = isGoCatAdmin ? videos : videos.filter(v => isOwnContent(v.owner_id));

    const set = (id, value) => { if ($(id)) $(id).textContent = value; };
    set("studioVideos", mine.length);
    set("studioViews", mine.reduce((s, v) => s + Number(v.views || 0), 0).toLocaleString());
    set("studioLikes", mine.reduce((s, v) => s + (v.likes?.length || 0), 0).toLocaleString());
    set("studioFollowers", follows.filter(f => String(f.following_id) === String(currentUser.id)).length.toLocaleString());

    const container = $("studioContent");
    if (!container) return;

    container.innerHTML = mine.length
        ? mine.map(video => `
            <div class="studio-content-item">
                <div class="studio-content-thumb">
                    ${video.thumbnail_path
                        ? '<img src="' + esc(getVideoURL(video.thumbnail_path)) + '" alt="' + esc(video.title || "Video thumbnail") + '" loading="lazy">'
                        : '<video src="' + esc(getVideoURL(video.storage_path)) + '#t=0.1" muted preload="metadata"></video>'}
                </div>
                <div class="studio-content-details">
                    <strong>${esc(video.title)}</strong>
                    <small>${isReel(video) ? "Reel" : "Video"}, ${Number(video.views || 0)} views, ${video.likes?.length || 0} likes</small>
                    <small>By ${esc(getUsername(video.owner_id))}, ${formatDate(video.created_at)}</small>
                </div>
                <div class="studio-content-actions">
                    <button class="soft-btn" data-studio-watch="${esc(video.id)}">View</button>
                    <button class="danger-outline-btn" data-delete-video="${esc(video.id)}">Delete</button>
                </div>
            </div>`).join("")
        : `<div class="empty-card" style="border:0">
                <h3>No uploads yet</h3>
                <p>Your published videos and Reels will appear here.</p>
                <button class="primary-btn" data-open-upload="video">Upload video</button>
           </div>`;

    const chart = $("studioViewsChart");
    if (!chart) return;
    if (!mine.length) {
        chart.textContent = "Publish a video or Reel to start collecting view analytics.";
        set("studioAnalyticsTotal", "0");
        set("studioAnalyticsSummary", "");
        return;
    }

    const dates = Array.from({ length: 14 }, (_, index) =>
        new Date(Date.now() - (13 - index) * 86400000).toISOString().slice(0, 10)
    );
    try {
        const { data, error } = await db.from("video_views")
            .select("video_id,view_date")
            .in("video_id", mine.map(video => String(video.id)))
            .gte("view_date", dates[0])
            .lte("view_date", dates[13]);
        if (error) throw error;

        const counts = new Map(dates.map(date => [date, 0]));
        (data || []).forEach(row => {
            const date = String(row.view_date);
            if (counts.has(date)) counts.set(date, counts.get(date) + 1);
        });
        const values = dates.map(date => counts.get(date) || 0);
        const total = values.reduce((sum, value) => sum + value, 0);
        const peak = Math.max(1, ...values);
        chart.innerHTML = `<div class="studio-chart-bars" role="list">${dates.map((date, index) => {
            const value = values[index];
            const height = value ? Math.max(8, Math.round(value / peak * 100)) : 3;
            const label = new Date(date + "T00:00:00").toLocaleDateString(undefined, { weekday: "short" });
            const accessibleDate = new Date(date + "T00:00:00").toLocaleDateString();
            return `<div class="studio-chart-day" role="listitem" aria-label="${accessibleDate}: ${value} tracked views">
                <strong>${value || ""}</strong>
                <div class="studio-chart-track"><span style="height:${height}%"></span></div>
                <small>${label}</small>
            </div>`;
        }).join("")}</div>`;
        set("studioAnalyticsTotal", total.toLocaleString() + " views");
        const average = (total / 14).toFixed(1);
        const busiest = Math.max(...values);
        set("studioAnalyticsSummary", total
            ? "Daily average: " + average + " · Best day: " + busiest + " tracked views"
            : "No signed-in views have been recorded for your content in the last 14 days.");
    } catch (error) {
        console.warn("Creator analytics:", error.message);
        chart.textContent = "View trend data is temporarily unavailable.";
        set("studioAnalyticsTotal", "—");
        set("studioAnalyticsSummary", "Your overall view totals are still shown above.");
    }
}


/* ---------- 27 WATCH HISTORY AND VIEWS ---------- */

const getHistoryKey = () => "gocat_watch_history_" + (currentUser ? currentUser.id : "guest");

function getWatchHistory() {
    const saved = safeJSON(getHistoryKey(), []);
    return Array.isArray(saved) ? saved : [];
}

function saveWatchHistory(history) {
    try { localStorage.setItem(getHistoryKey(), JSON.stringify(history.slice(0, 300))); } catch {}
}

function addToWatchHistory(videoId) {
    if (!settings.history) return;

    const watchedAt = new Date().toISOString();
    const history = getWatchHistory().filter(i => String(i.id) !== String(videoId));
    history.unshift({ id: String(videoId), watched_at: watchedAt });
    saveWatchHistory(history);

    if (currentUser && db) {
        db.from("watch_history").upsert({
            user_id: String(currentUser.id),
            video_id: String(videoId),
            watched_at: watchedAt
        }, { onConflict: "user_id,video_id" }).then(({ error }) => {
            if (error) console.warn("Cloud watch history could not sync:", error.message);
        }).catch(error => console.warn("Cloud watch history sync:", error.message));
    }
}

function renderHistory() {
    const items = getWatchHistory()
        .map(entry => {
            const video = videos.find(v => String(v.id) === String(entry.id));
            return video ? { video, watched_at: entry.watched_at } : null;
        })
        .filter(Boolean);

    $("historyEmpty")?.classList.toggle("hidden", items.length > 0);

    const container = $("historyFeed");
    if (!container) return;

    container.innerHTML = items.map(({ video, watched_at }) => `
        <article class="history-item">
            <div class="history-thumb">
                <video src="${esc(getVideoURL(video.storage_path))}#t=0.1" muted preload="metadata"></video>
            </div>
            <div class="history-details">
                <h3>${esc(video.title)}</h3>
                <p>${esc(getUsername(video.owner_id))}</p>
                <p>${formatDate(watched_at)}, ${isReel(video) ? "Reel" : "Video"}</p>
            </div>
            <button class="icon-btn" data-remove-history="${esc(video.id)}" aria-label="Remove">${icon("close")}</button>
        </article>`).join("");
}

function removeHistoryItem(videoId) {
    saveWatchHistory(getWatchHistory().filter(i => String(i.id) !== String(videoId)));
    if (currentUser && db) {
        db.from("watch_history").delete()
            .eq("user_id", String(currentUser.id))
            .eq("video_id", String(videoId))
            .then(({ error }) => { if (error) console.warn("Cloud history removal:", error.message); });
    }
    renderHistory();
}

async function clearHistory() {
    if (!confirm("Clear all watch history for this account on every device?")) return;
    saveWatchHistory([]);
    renderHistory();
    if (currentUser && db) {
        const { error } = await db.from("watch_history").delete().eq("user_id", String(currentUser.id));
        if (error) {
            console.warn("Cloud history clear:", error.message);
            showToast("This device was cleared, but cloud history could not be cleared: " + error.message);
            return;
        }
    }
    showToast("Watch history cleared on your account");
}

listen("clearHistoryBtn", "click", clearHistory);
listen("settingsClearHistory", "click", clearHistory);

async function registerVideoView(videoId) {
    if (!currentUser || !videoId) return;
    const today = new Date().toISOString().slice(0, 10);
    const key = "gocat_viewed_daily_" + currentUser.id;
    const viewed = safeJSON(key, {});
    if (viewed[String(videoId)] === today) return;
    const result = await db.from("video_views").insert({ video_id: String(videoId), user_id: String(currentUser.id) });
    if (result.error) {
        if (result.error.code === "23505") {
            viewed[String(videoId)] = today;
            try { localStorage.setItem(key, JSON.stringify(viewed)); } catch {}
        } else {
            console.warn("View tracking:", result.error.message);
        }
        return;
    }
    viewed[String(videoId)] = today;
    try { localStorage.setItem(key, JSON.stringify(viewed)); } catch {}
    const video = videos.find(v => String(v.id) === String(videoId));
    if (video) video.views = Number(video.views || 0) + 1;
    renderStudio();
    document.querySelectorAll("[data-play-video='" + CSS.escape(String(videoId)) + "']").forEach(el => {
        const card = el.closest(".video-card");
        const viewLabel = card?.querySelector(".video-sub span");
        if (viewLabel) viewLabel.textContent = compact(video?.views || 0) + " views";
    });
}

document.addEventListener("play", function (event) {
    const element = event.target;
    if (!(element instanceof HTMLVideoElement)) return;

    const videoId = element.dataset.playVideo;
    if (!videoId) return;

    activePlaybackVideoId = String(videoId);
    addToWatchHistory(videoId);
    if (currentUser) registerVideoView(videoId);
}, true);

document.addEventListener("ended", function (event) {
    const element = event.target;
    if (!(element instanceof HTMLVideoElement)) return;
    const videoId = element.dataset.playVideo;
    if (!videoId || String(videoId) !== activePlaybackVideoId) return;

    activePlaybackVideoId = null;
    if (liveRenderPending) queueLiveRefresh(0);
}, true);


/* ---------- 28 MESSAGES ---------- */

function getDirectMessageBlockReason(userId) {
    if (!currentUser) return "Sign in to send messages.";
    const target = users.find(user => String(user.id) === String(userId));
    if (!target) return "This account could not be found. Refresh GoCat and try again.";

    const setting = target.allow_messages_from || "mutuals";
    if (setting === "everyone") return "";
    if (setting === "nobody") return "This account is not accepting direct messages.";

    const iFollowThem = isFollowing(target.id);
    const theyFollowMe = follows.some(row =>
        String(row.follower_id) === String(target.id) &&
        String(row.following_id) === String(currentUser.id)
    );

    if (setting === "followers" && !theyFollowMe) {
        return "This account only accepts messages from people it follows. It needs to follow you first.";
    }
    if (setting === "mutuals" && !(iFollowThem && theyFollowMe)) {
        return "Mutual followers only: you and this account must follow each other before messaging.";
    }
    return "";
}

async function canMessageUser(userId) {
    try {
        const result = await db.rpc("gocat_can_message_user", { p_target_id: String(userId) });
        if (!result.error) return result.data === true;
        console.warn("GoCat message privacy pre-check:", result.error.message);
    } catch (error) {
        console.warn("GoCat message privacy pre-check:", error.message || error);
    }
    return !getDirectMessageBlockReason(userId);
}

function getMutualFriends() {
    if (!currentUser) return [];
    const me = String(currentUser.id);
    return users.filter(user => {
        if (String(user.id) === me) return false;
        const setting = user.allow_messages_from || "mutuals";
        if (setting === "everyone") return true;
        if (setting === "nobody") return false;
        const iFollowThem = isFollowing(user.id);
        const theyFollowMe = follows.some(row =>
            String(row.follower_id) === String(user.id) && String(row.following_id) === me
        );
        // "People you follow" means the recipient follows the sender.
        if (setting === "followers") return theyFollowMe;
        return iFollowThem && theyFollowMe;
    });
}


function openIncomingShareDatabase() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("This browser cannot open GoCat's share inbox."));
        const request = window.indexedDB.open(EXTERNAL_SHARE_DB_NAME, 1);
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains("incoming")) {
                request.result.createObjectStore("incoming", { keyPath: "id" });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("Could not open GoCat's share inbox."));
    });
}

async function readIncomingShareRecord() {
    const database = await openIncomingShareDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction("incoming", "readonly");
        const request = transaction.objectStore("incoming").get("latest");
        let record = null;
        request.onsuccess = () => { record = request.result || null; };
        transaction.oncomplete = () => { database.close(); resolve(record); };
        transaction.onerror = () => { database.close(); reject(transaction.error || new Error("Could not read the share inbox.")); };
    });
}

async function removeIncomingShareRecord() {
    const database = await openIncomingShareDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction("incoming", "readwrite");
        transaction.objectStore("incoming").delete("latest");
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onerror = () => { database.close(); reject(transaction.error || new Error("Could not clear the share inbox.")); };
    });
}

function incomingShareMessage(record) {
    const title = String(record.title || "").trim();
    const text = String(record.text || "").trim();
    const url = String(record.url || "").trim();
    const parts = [];
    if (title && text && !text.toLowerCase().includes(title.toLowerCase())) parts.push(title);
    if (text) parts.push(text);
    if (url && !text.includes(url)) parts.push(url);
    return parts.join("\n").slice(0, 10000);
}

async function activateIncomingShareInbox() {
    const params = new URLSearchParams(window.location.search);
    if (params.has("gocatShareInboxError")) {
        params.delete("gocatShareInboxError");
        const cleanUrl = window.location.pathname + (params.toString() ? "?" + params.toString() : "") + window.location.hash;
        window.history.replaceState({}, "", cleanUrl);
        showToast("GoCat could not receive that share. Try opening GoCat and attaching the file from your device.");
        return;
    }

    try {
        if (!pendingExternalShare) pendingExternalShare = await readIncomingShareRecord();
        if (!pendingExternalShare) return;

        const draft = pendingExternalShare;
        if (draft.error) {
            await removeIncomingShareRecord();
            pendingExternalShare = null;
            return showToast(draft.error);
        }

        if (draft.file && !draft.fileObject) {
            const blob = draft.file;
            const file = new File([blob], draft.fileName || "shared-file", {
                type: draft.fileType || blob.type || "",
                lastModified: Number(draft.fileLastModified || Date.now())
            });
            if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
                await removeIncomingShareRecord();
                pendingExternalShare = null;
                return showToast("This file is larger than GoCat's current 50 MB per-file limit.");
            }
            if (!chatFileTypeAllowed(file)) {
                await removeIncomingShareRecord();
                pendingExternalShare = null;
                return showToast("This file type is not supported in GoCat chat yet. Try a photo, video, audio file, PDF, ZIP or Office document.");
            }
            draft.fileObject = file;
        }

        if (!currentUser) {
            showToast("Your shared item is saved. Sign in to send it in a GoCat chat.");
            return;
        }

        if (params.has("gocatShareInbox")) {
            params.delete("gocatShareInbox");
            const cleanUrl = window.location.pathname + (params.toString() ? "?" + params.toString() : "") + window.location.hash;
            window.history.replaceState({}, "", cleanUrl);
        }

        openPage("chats");
        showToast(draft.notice || "Shared item received. Choose a mutual follower, then tap Send.");
    } catch (error) {
        console.warn("GoCat incoming share:", error);
        showToast("GoCat could not open the shared item. You can still attach it from your device.");
    }
}

function applyPendingExternalShare() {
    if (!pendingExternalShare || !currentChatUserId) return;

    const message = incomingShareMessage(pendingExternalShare);
    const input = $("messageInput");
    if (input && message) input.value = message;

    const file = pendingExternalShare.fileObject || null;
    if (file) {
        selectedChatAttachment = file;
        if ($("chatAttachmentPreview")) $("chatAttachmentPreview").classList.remove("hidden");
        if ($("chatAttachmentName")) $("chatAttachmentName").textContent =
            file.name + " · " + (file.size / 1048576).toFixed(2) + " MB";
        if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Shared item ready · Review it before sending";
    }

    pendingExternalShare.applied = true;
    showToast("Shared item ready for " + getUsername(currentChatUserId) + ". Review it, then tap Send.");
}

async function uploadChatAttachment(file, path, onProgress) {
    const directUpload = async () => {
        const result = await db.storage.from(CHAT_BUCKET).upload(path, file, {
            cacheControl: "3600",
            contentType: file.type || "application/octet-stream",
            upsert: false
        });
        if (result.error) throw result.error;
        if (onProgress) onProgress(100);
        return result.data || { path };
    };

    if (file.size <= 6 * 1024 * 1024) return directUpload();

    const sessionResult = await db.auth.getSession();
    if (sessionResult.error) throw sessionResult.error;
    const session = sessionResult.data.session;
    if (!session?.access_token) throw new Error("Your session expired. Sign in again.");

    try {
        await loadTusLibrary();
    } catch (error) {
        console.warn("Chat TUS uploader unavailable; using standard upload:", error.message);
        return directUpload();
    }

    const projectId = new URL(SUPABASE_URL).hostname.split(".")[0];
    const endpoint = "https://" + projectId + ".storage.supabase.co/storage/v1/upload/resumable";

    try {
        await new Promise((resolve, reject) => {
            const upload = new window.tus.Upload(file, {
                endpoint,
                retryDelays: [0, 3000, 5000, 10000],
                headers: { authorization: "Bearer " + session.access_token, apikey: SUPABASE_KEY },
                uploadDataDuringCreation: true,
                removeFingerprintOnSuccess: true,
                chunkSize: 6 * 1024 * 1024,
                metadata: {
                    bucketName: CHAT_BUCKET,
                    objectName: path,
                    contentType: file.type || "application/octet-stream",
                    cacheControl: "3600"
                },
                onError: reject,
                onProgress: (done, total) => {
                    if (onProgress) onProgress(Math.max(0, Math.min(99, Math.round(done / total * 100))));
                },
                onSuccess: resolve
            });
            upload.start();
        });
        if (onProgress) onProgress(100);
        return { path };
    } catch (error) {
        console.warn("Chat resumable upload failed; retrying with standard upload:", error);
        return directUpload();
    }
}

function formatChatInboxTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
        return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
    if (date.getFullYear() === now.getFullYear()) {
        return date.toLocaleDateString([], { month: "short", day: "numeric" });
    }
    return date.toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" });
}

function getChatInboxPreview(message) {
    if (!message) return "Start a conversation";
    const text = String(message.content ?? message.text ?? "").replace(/\\s+/g, " ").trim();
    if (text) return text.length > 58 ? text.slice(0, 56).trimEnd() + "…" : text;
    const name = String(message.attachment_name || "");
    const mime = String(message.attachment_mime || "").toLowerCase();
    if (/^gocat-voice-note-/i.test(name)) return "Voice message";
    if (mime.startsWith("image/")) return "Photo";
    if (mime.startsWith("video/")) return "Video";
    if (mime.startsWith("audio/")) return "Audio message";
    if (message.attachment_path || name) return name || "File attachment";
    return "Message";
}

function paintChatInboxPreviews() {
    const container = $("chatFriends");
    if (!container || !currentUser) return;
    const buttons = Array.from(container.querySelectorAll(".chat-friend"));
    buttons.forEach(button => {
        const peerId = String(button.dataset.chatUser || "");
        const item = chatInboxPreviewMap.get(peerId);
        const preview = button.querySelector("[data-chat-preview]");
        const time = button.querySelector("[data-chat-time]");
        const unread = button.querySelector("[data-chat-unread]");
        const sentState = button.querySelector("[data-chat-sent-state]");
        if (!item || !item.last) {
            if (preview) preview.textContent = "Start a conversation";
            if (time) time.textContent = "";
            if (unread) unread.hidden = true;
            if (sentState) sentState.hidden = true;
            button.classList.remove("has-unread");
            return;
        }

        const mine = String(item.last.sender_id) === String(currentUser.id);
        if (preview) preview.textContent = (mine ? "You: " : "") + getChatInboxPreview(item.last);
        if (time) time.textContent = formatChatInboxTime(item.last.created_at);
        if (sentState) {
            sentState.hidden = !mine;
            sentState.textContent = item.last.is_read ? "✓✓" : "✓";
            sentState.classList.toggle("seen", item.last.is_read === true);
            sentState.setAttribute("aria-label", item.last.is_read ? "Seen" : "Sent");
        }

        const showUnread = item.unread > 0 && currentProfile?.send_read_receipts !== false;
        button.classList.toggle("has-unread", showUnread);
        if (unread) {
            unread.hidden = !showUnread;
            unread.textContent = item.unread > 99 ? "99+" : String(item.unread);
            unread.setAttribute("aria-label", showUnread ? item.unread + " unread messages" : "");
        }
    });

    buttons.sort((a, b) => {
        const aItem = chatInboxPreviewMap.get(String(a.dataset.chatUser || ""));
        const bItem = chatInboxPreviewMap.get(String(b.dataset.chatUser || ""));
        const aTime = aItem?.last ? new Date(aItem.last.created_at).getTime() : 0;
        const bTime = bItem?.last ? new Date(bItem.last.created_at).getTime() : 0;
        return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
    });
    buttons.forEach(button => container.appendChild(button));
}

async function refreshChatInboxPreviews(force = false) {
    if (!currentUser || !db) return;
    const userId = String(currentUser.id);
    if (chatInboxPreviewUserId !== userId) {
        chatInboxPreviewUserId = userId;
        chatInboxPreviewFetchedAt = 0;
        chatInboxPreviewMap = new Map();
    }
    if (!force && Date.now() - chatInboxPreviewFetchedAt < 12000) {
        paintChatInboxPreviews();
        return;
    }
    if (chatInboxPreviewPromise) {
        if (force) chatInboxPreviewRefreshQueued = true;
        return chatInboxPreviewPromise;
    }

    chatInboxPreviewPromise = (async () => {
        const result = await db.from("messages")
            .select("*")
            .or("sender_id.eq." + userId + ",recipient_id.eq." + userId)
            .order("created_at", { ascending: false })
            .limit(250);
        if (result.error) {
            console.warn("GoCat inbox previews could not load:", result.error.message);
            return;
        }
        if (!currentUser || String(currentUser.id) !== userId) return;

        const previews = new Map();
        (result.data || []).forEach(message => {
            const sender = String(message.sender_id || "");
            const recipient = String(message.recipient_id || "");
            const peerId = sender === userId ? recipient : sender;
            if (!peerId || peerId === userId) return;
            if (!previews.has(peerId)) previews.set(peerId, { last: message, unread: 0 });
            const entry = previews.get(peerId);
            if (recipient === userId && message.is_read !== true) entry.unread += 1;
        });
        chatInboxPreviewMap = previews;
        chatInboxPreviewFetchedAt = Date.now();
        paintChatInboxPreviews();
    })().catch(error => {
        console.warn("GoCat inbox preview refresh failed:", error?.message || error);
    });

    try {
        await chatInboxPreviewPromise;
    } finally {
        chatInboxPreviewPromise = null;
        if (chatInboxPreviewRefreshQueued) {
            chatInboxPreviewRefreshQueued = false;
            refreshChatInboxPreviews(true);
        }
    }
}

function renderChatFriends() {
    const container = $("chatFriends");
    if (!container) return;

    const count = $("chatThreadCount");
    if (!currentUser) {
        if (count) count.textContent = "0";
        container.innerHTML = `
            <div class="chat-list-empty">
                <span class="chat-list-empty-icon">✉</span>
                <strong>Your inbox is waiting</strong>
                <p>Sign in to message creators who follow you back.</p>
                <button class="soft-btn" type="button" data-login-trigger>Sign in</button>
            </div>`;
        return;
    }

    const search = $("chatSearch")?.value.trim().toLowerCase() || "";
    const friends = getMutualFriends().filter(user =>
        String(user.username || "").toLowerCase().includes(search)
    );

    if (count) count.textContent = String(friends.length);

    container.innerHTML = friends.length
        ? friends.map(user => `
            <button class="chat-friend ${String(currentChatUserId) === String(user.id) ? "active" : ""}"
                data-chat-user="${esc(user.id)}" aria-label="Open chat with ${esc(user.username)}">
                <span class="chat-friend-avatar" style="${avatarBg(user.username)}">
                    ${user.avatar_path
                        ? `<img src="${esc(storageURL("profile-avatars", user.avatar_path))}" alt="" loading="lazy">`
                        : esc(initial(user.username))}
                </span>
                <span class="chat-friend-copy">
                    <span class="chat-friend-line">
                        <strong>${esc(user.username)}</strong>
                        <time class="chat-friend-time" data-chat-time></time>
                    </span>
                    <span class="chat-friend-preview-line">
                        <small class="chat-friend-preview" data-chat-preview>Start a conversation</small>
                        <span class="chat-friend-sent-state" data-chat-sent-state hidden></span>
                        <span class="chat-friend-unread" data-chat-unread hidden></span>
                    </span>
                </span>
                <span class="chat-friend-arrow" aria-hidden="true">›</span>
            </button>`).join("")
        : `
            <div class="chat-list-empty">
                <span class="chat-list-empty-icon">◎</span>
                <strong>No conversations found</strong>
                <p>People can message you according to your privacy settings.</p>
            </div>`;
    paintChatInboxPreviews();
    refreshChatInboxPreviews();
}

async function openChat(userId) {
    if (!requireAuth("chat")) return;
    if (!await canMessageUser(userId)) {
        return showToast(getDirectMessageBlockReason(userId) ||
            "This account's message privacy settings do not allow this chat.");
    }

    currentChatUserId = String(userId);
    // A direct chat must clear any previous group context before voice controls
    // calculate their target. Do this here as well as in the group-chat wrapper
    // so every caller of openChat gets the same reliable state.
    if (typeof currentChatConversationId !== "undefined") currentChatConversationId = null;
    if (typeof currentChatGroup !== "undefined") currentChatGroup = null;
    resetChatAttachmentSelection();
    if (chatRealtimeChannel) db.removeChannel(chatRealtimeChannel);
    const channelName = "gocat-chat-" + [String(currentUser.id), String(userId)].sort().join("-");
    chatRealtimeChannel = db.channel(channelName, { config: { presence: { key: String(currentUser.id) } } })
        .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, payload => {
            const row = payload.new || payload.old || {};
            if ([String(row.sender_id), String(row.recipient_id)].includes(String(currentUser.id)) &&
                [String(row.sender_id), String(row.recipient_id)].includes(String(currentChatUserId))) loadMessages();
        })
        .on("presence", { event: "sync" }, () => {
            const state = chatRealtimeChannel.presenceState();
            const online = !!state[String(userId)]?.length;
            const targetProfile = getUser(userId);
            if ($("chatPresence")) {
                $("chatPresence").textContent = targetProfile?.show_activity_status === false
                    ? "Activity status hidden"
                    : (online ? "Online" : "Offline");
            }
        })
        .on("postgres_changes", { event: "*", schema: "public", table: "message_reactions" }, payload => {
            const row = payload.new || payload.old || {};
            if (currentChatMessages.some(message => String(message.id) === String(row.message_id))) loadMessages();
        })
        .on("broadcast", { event: "typing" }, event => {
            const info = event.payload || {};
            if (String(info.userId) === String(currentUser.id)) return;
            if ($("chatTypingStatus")) $("chatTypingStatus").textContent = info.typing ? (getUsername(userId) + " is typing…") : "";
            clearTimeout(chatTypingTimer);
            if (info.typing) chatTypingTimer = setTimeout(() => {
                if ($("chatTypingStatus")) $("chatTypingStatus").textContent = "";
            }, 2200);
        })
        .subscribe(async status => {
            if (status === "SUBSCRIBED" && currentProfile?.show_activity_status !== false) {
                await chatRealtimeChannel.track({
                    userId: String(currentUser.id),
                    username: currentProfile?.username || "Creator",
                    online_at: new Date().toISOString()
                });
            }
        });

    const chatUser = users.find(user => String(user.id) === String(userId));
    if ($("chatTitle")) $("chatTitle").textContent = getUsername(userId);
    if ($("chatHeaderAvatar")) {
        $("chatHeaderAvatar").innerHTML = chatUser?.avatar_path
            ? `<img src="${esc(storageURL("profile-avatars", chatUser.avatar_path))}" alt="">`
            : esc(initial(chatUser?.username || getUsername(userId)));
    }
    if ($("chatPresence")) $("chatPresence").textContent =
        chatUser?.show_activity_status === false ? "Activity status hidden" : "Connecting…";
    if ($("chatTypingStatus")) $("chatTypingStatus").textContent = "";
    if ($("messageInput")) $("messageInput").disabled = false;
    if ($("sendMessageBtn")) $("sendMessageBtn").disabled = false;
    if ($("chatAttachBtn")) $("chatAttachBtn").disabled = false;
    // Explicitly refresh voice controls after the DM composer is enabled.
    // MutationObservers remain as a backup, not the only way to enable them.
    window.GoCatVoiceNotes?.syncButtonState?.();
    window.GoCatVoiceCalls?.refreshButton?.();
    renderChatFriends();
    await loadMessages();
    // Recheck once messages/state have finished rendering (including empty chats).
    window.GoCatVoiceNotes?.syncButtonState?.();
    window.GoCatVoiceCalls?.refreshButton?.();
    applyPendingExternalShare();
}

function chatAttachmentMarkup(message, signedUrl) {
    if (!message.attachment_path) return "";
    const name = esc(message.attachment_name || "Shared attachment");
    const mime = String(message.attachment_mime || "");
    const size = Number(message.attachment_size || 0);
    const sizeLabel = size ? (size / 1048576 < 1
        ? Math.max(1, Math.round(size / 1024)) + " KB"
        : (size / 1048576).toFixed(1) + " MB") : "File";
    if (!signedUrl) {
        return '<div class="chat-file-card"><span>▧</span><div><strong>' + name +
            '</strong><small>Attachment link unavailable. Refresh the conversation.</small></div></div>';
    }
    const safeUrl = esc(signedUrl);
    if (mime.startsWith("image/")) {
        return '<a class="chat-image-attachment" href="' + safeUrl + '" target="_blank" rel="noopener noreferrer">' +
            '<img src="' + safeUrl + '" alt="' + name + '" loading="lazy">' +
            '<span>' + name + ' · ' + sizeLabel + '</span></a>';
    }
    if (mime.startsWith("video/")) {
        return '<div class="chat-media-attachment"><video controls playsinline preload="metadata" src="' + safeUrl + '"></video>' +
            '<a href="' + safeUrl + '" target="_blank" rel="noopener noreferrer">' + name + ' · ' + sizeLabel + '</a></div>';
    }
    if (mime.startsWith("audio/")) {
        const isVoiceNote = /^gocat-voice-note-/i.test(String(message.attachment_name || ""));
        if (isVoiceNote) {
            const heights = [7,11,16,9,19,13,23,15,10,20,25,14,9,18,13,8,21,24,15,10,17,12,7,11,19,14,8,13,17,10,6,12];
            const waveform = heights.map(height =>
                '<span class="gocat-waveform-bar" style="--bar-height:' + height + 'px"></span>'
            ).join("");
            return '<div class="chat-audio-attachment gocat-voice-message">' +
                '<div class="gocat-voice-player" data-gocat-voice-player>' +
                    '<button type="button" class="gocat-voice-play" data-gocat-voice-toggle aria-label="Play voice message">▶</button>' +
                    '<div class="gocat-voice-track">' +
                        '<div class="gocat-voice-waveform" data-gocat-voice-waveform aria-label="Voice message audio waveform">' + waveform + '</div>' +
                        '<div class="gocat-voice-time-row"><time data-gocat-voice-current>0:00</time><time data-gocat-voice-duration>0:00</time></div>' +
                    '</div>' +
                    '<audio class="gocat-voice-audio" hidden preload="metadata" playsinline data-gocat-voice-audio src="' + safeUrl + '" aria-label="Voice message audio"></audio>' +
                '</div>' +
                '<small class="chat-audio-status" data-chat-audio-status>Loading voice message…</small>' +
                '<a class="chat-audio-download" href="' + safeUrl + '" download="' + name + '">Download audio</a>' +
            '</div>';
        }
        return '<div class="chat-audio-attachment">' +
            '<strong>' + name + '</strong>' +
            '<audio controls preload="metadata" playsinline data-gocat-audio-player="true" src="' + safeUrl + '" aria-label="Play audio attachment"></audio>' +
            '<small class="chat-audio-status" data-chat-audio-status>Loading audio…</small>' +
            '<a class="chat-audio-download" href="' + safeUrl + '" download="' + name + '">Download audio</a></div>';
    }
    return '<a class="chat-file-card" href="' + safeUrl + '" target="_blank" rel="noopener noreferrer">' +
        '<span>↧</span><div><strong>' + name + '</strong><small>' + sizeLabel + ' · Open file</small></div></a>';
}


function formatGoCatVoiceTime(value) {
    const seconds = Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function updateGoCatVoicePlayer(player) {
    if (!player) return;
    const audio = player.querySelector("[data-gocat-voice-audio]");
    if (!audio) return;
    const button = player.querySelector("[data-gocat-voice-toggle]");
    const current = player.querySelector("[data-gocat-voice-current]");
    const duration = player.querySelector("[data-gocat-voice-duration]");
    const bars = Array.from(player.querySelectorAll(".gocat-waveform-bar"));
    const total = Number.isFinite(audio.duration) ? audio.duration : 0;
    const progress = total > 0 ? Math.max(0, Math.min(1, audio.currentTime / total)) : 0;
    bars.forEach((bar, index) => bar.classList.toggle("is-played", index / Math.max(1, bars.length) <= progress));
    if (current) current.textContent = formatGoCatVoiceTime(audio.currentTime);
    if (duration) duration.textContent = formatGoCatVoiceTime(total);
    if (button) {
        button.textContent = audio.paused ? "▶" : "Ⅱ";
        button.setAttribute("aria-label", audio.paused ? "Play voice message" : "Pause voice message");
        player.classList.toggle("is-playing", !audio.paused);
    }
}

document.addEventListener("click", async event => {
    const button = event.target.closest("[data-gocat-voice-toggle]");
    if (!button) return;
    const player = button.closest("[data-gocat-voice-player]");
    const audio = player?.querySelector("[data-gocat-voice-audio]");
    if (!audio) return;
    try {
        if (audio.paused) {
            document.querySelectorAll("[data-gocat-voice-audio]").forEach(other => {
                if (other !== audio) other.pause();
            });
            await audio.play();
        } else {
            audio.pause();
        }
        updateGoCatVoicePlayer(player);
    } catch (error) {
        const status = player.querySelector("[data-chat-audio-status]");
        if (status) status.textContent = "Could not play this voice message. Try Download audio.";
        console.warn("GoCat voice-message playback:", error?.message || error);
    }
});

["loadedmetadata", "durationchange", "timeupdate", "play", "playing", "pause", "ended", "error"].forEach(eventName => {
    document.addEventListener(eventName, event => {
        const audio = event.target;
        if (!(audio instanceof HTMLAudioElement) || !audio.matches("[data-gocat-voice-audio]")) return;
        const player = audio.closest("[data-gocat-voice-player]");
        updateGoCatVoicePlayer(player);
        const status = player?.querySelector("[data-chat-audio-status]");
        if (!status) return;
        if (eventName === "error") status.textContent = "This browser could not decode the audio. Try Download audio.";
        else if (eventName === "playing") status.textContent = "Playing voice message";
        else if (eventName === "ended") status.textContent = "Voice message finished";
        else if (eventName === "loadedmetadata" && Number.isFinite(audio.duration)) status.textContent = "Voice message";
    }, true);
});

const CHAT_REACTION_OPTIONS = ["👍", "❤️", "😂", "😮", "🎉", "🔥", "👏", "🙌"];

function chatMessageReactionMarkup(messageId) {
    const rows = currentChatReactions.filter(row => String(row.message_id) === String(messageId));
    const groups = CHAT_REACTION_OPTIONS.map(emoji => {
        const matches = rows.filter(row => row.emoji === emoji);
        if (!matches.length) return "";
        const mine = matches.some(row => String(row.user_id) === String(currentUser?.id));
        return '<button type="button" class="chat-reaction-chip ' + (mine ? "is-mine" : "") +
            '" data-chat-react-message="' + esc(messageId) + '" data-chat-react-emoji="' + emoji +
            '" aria-label="React with ' + emoji + ', ' + matches.length + ' reactions"><span>' +
            emoji + '</span><strong>' + matches.length + '</strong></button>';
    }).join("");
    const picker = '<details class="chat-reaction-picker"><summary aria-label="Add a reaction" title="Add reaction">＋</summary>' +
        '<div class="chat-reaction-options">' + CHAT_REACTION_OPTIONS.map(emoji =>
            '<button type="button" data-chat-react-message="' + esc(messageId) +
            '" data-chat-react-emoji="' + emoji + '" aria-label="React with ' + emoji + '">' + emoji + '</button>'
        ).join("") + '</div></details>';
    return '<div class="chat-reactions">' + groups + picker + '</div>';
}

async function loadMessages() {
    if (!currentUser || !currentChatUserId) return;
    const container = $("chatMessages");
    if (!container) return;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
    const filter =
        "and(sender_id.eq." + currentUser.id + ",recipient_id.eq." + currentChatUserId + ")," +
        "and(sender_id.eq." + currentChatUserId + ",recipient_id.eq." + currentUser.id + ")";
    const result = await db.from("messages").select("*").or(filter).order("created_at", { ascending: true }).limit(200);
    if (result.error) {
        console.error(result.error);
        container.innerHTML = '<div class="chat-empty-state"><span class="chat-empty-icon">!</span>' +
            '<strong>Messages could not load</strong><p>Check the messages table and its access policies, then try again.</p></div>';
        return;
    }

    const messages = result.data || [];
    currentChatMessages = messages;
    currentChatReactions = [];
    if (messages.length) {
        const reactionsResult = await db.from("message_reactions")
            .select("message_id,user_id,emoji")
            .in("message_id", messages.map(message => message.id));
        if (reactionsResult.error) {
            console.warn("GoCat chat reactions could not load:", reactionsResult.error.message);
        } else {
            currentChatReactions = reactionsResult.data || [];
        }
    }
    chatSignedUrls = new Map();
    const attachmentPaths = Array.from(new Set(messages
        .map(message => message.attachment_path)
        .filter(path => typeof path === "string" && path.trim())));

    if (attachmentPaths.length) {
        const signed = await db.storage.from(CHAT_BUCKET).createSignedUrls(attachmentPaths, 3600);
        if (signed.error) {
            console.warn("Chat attachment links could not be created:", signed.error.message);
        } else {
            (signed.data || []).forEach(item => {
                if (item.path && item.signedUrl) chatSignedUrls.set(item.path, item.signedUrl);
            });
        }
    }

    let previousChatDay = "";
    container.innerHTML = messages.length ? messages.map(message => {
        const sentAt = new Date(message.created_at);
        const dayKey = Number.isNaN(sentAt.getTime()) ? "unknown" : sentAt.toDateString();
        let dayDivider = "";
        if (dayKey !== previousChatDay) {
            let dayLabel = "Earlier";
            if (!Number.isNaN(sentAt.getTime())) {
                const today = new Date();
                const yesterday = new Date(today);
                yesterday.setDate(yesterday.getDate() - 1);
                dayLabel = sentAt.toDateString() === today.toDateString()
                    ? "Today"
                    : (sentAt.toDateString() === yesterday.toDateString()
                        ? "Yesterday"
                        : sentAt.toLocaleDateString([], { month: "long", day: "numeric", year: sentAt.getFullYear() === today.getFullYear() ? undefined : "numeric" }));
            }
            dayDivider = '<div class="chat-day-divider"><span>' + esc(dayLabel) + '</span></div>';
            previousChatDay = dayKey;
        }
        const mine = String(message.sender_id) === String(currentUser.id);
        const body = esc(message.content ?? message.text ?? "").replace(/\n/g, "<br>");
        const file = chatAttachmentMarkup(message, chatSignedUrls.get(message.attachment_path));
        const searchable = esc([message.content ?? message.text ?? "", message.attachment_name || ""].join(" "));
        const shareButton = '<button type="button" class="chat-bubble-share" data-chat-share-message="' +
            esc(message.id) + '" title="Share this message outside GoCat">Share ↗</button>';
        const copyButton = body
            ? '<button type="button" class="chat-bubble-share" data-chat-copy-message="' + esc(message.id) + '" title="Copy message text">Copy</button>'
            : "";
        return dayDivider + '<article class="chat-bubble ' + (mine ? "mine" : "") + '" data-chat-message-search="' + searchable + '">' +
            (body ? '<div class="chat-message-body">' + body + '</div>' : "") +
            file +
            chatMessageReactionMarkup(message.id) +
            '<div class="chat-bubble-footer"><time>' + (Number.isNaN(sentAt.getTime()) ? "" : sentAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) + " " +
            (mine ? (message.is_read ? "· Seen" : "· Sent") : "") + '</time>' + copyButton + shareButton + '</div></article>';
    }).join("") : '<div class="chat-empty-state"><span class="chat-empty-icon">✦</span>' +
        '<strong>Start the conversation</strong><p>Send a message, photo, video, audio clip or document. Only you and this creator can see this chat.</p></div>';

    if (nearBottom) container.scrollTop = container.scrollHeight;

    const unread = currentProfile?.send_read_receipts === false ? [] : messages.filter(message =>
        String(message.recipient_id) === String(currentUser.id) && !message.is_read
    ).map(message => message.id);

    if (unread.length) {
        const readResult = await db.from("messages").update({
            is_read: true,
            read_at: new Date().toISOString()
        }).in("id", unread).eq("recipient_id", currentUser.id);
        if (readResult.error) console.warn("Read receipts:", readResult.error.message);
    }
    refreshChatInboxPreviews(true);
}

async function toggleChatMessageReaction(messageId, emoji) {
    if (!currentUser || !currentChatUserId) return;
    if (!CHAT_REACTION_OPTIONS.includes(emoji)) return;
    if (!currentChatMessages.some(message => String(message.id) === String(messageId))) return;

    const existing = currentChatReactions.find(row =>
        String(row.message_id) === String(messageId) &&
        String(row.user_id) === String(currentUser.id) &&
        row.emoji === emoji
    );
    const result = existing
        ? await db.from("message_reactions").delete()
            .eq("message_id", messageId).eq("user_id", currentUser.id).eq("emoji", emoji)
        : await db.from("message_reactions").insert({
            message_id: messageId,
            user_id: String(currentUser.id),
            emoji
        });

    if (result.error) {
        showToast("Reaction could not be saved: " + result.error.message);
        return;
    }
    await loadMessages();
}

document.addEventListener("click", event => {
    const button = event.target.closest("[data-chat-react-message]");
    if (!button) return;
    event.preventDefault();
    toggleChatMessageReaction(button.dataset.chatReactMessage, button.dataset.chatReactEmoji);
});

function resetChatAttachmentSelection() {
    selectedChatAttachment = null;
    if ($("chatAttachmentFile")) $("chatAttachmentFile").value = "";
    if ($("chatAttachmentPreview")) $("chatAttachmentPreview").classList.add("hidden");
    if ($("chatAttachmentName")) $("chatAttachmentName").textContent = "";
    if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Files from this device or other apps · Max 50 MB";
    window.GoCatVoiceNotes?.clearPreview();
}

function chatFileTypeAllowed(file) {
    const mime = String(file && file.type || "").toLowerCase();
    const extension = String(file && file.name || "").split(".").pop().toLowerCase();
    if (mime && CHAT_ALLOWED_TYPES.has(mime)) return true;
    if (mime) return false;
    return ["jpg","jpeg","png","webp","gif","avif","mp4","webm","mov","mp3","m4a","ogg","wav","pdf","txt","csv","zip","doc","docx","xls","xlsx","ppt","pptx"]
        .includes(extension);
}

listen("chatAttachBtn", "click", () => {
    if (!requireAuth("send an attachment")) return;
    if (!currentChatUserId) return showToast("Choose a conversation first.");
    $("chatAttachmentFile")?.click();
});

listen("chatAttachmentFile", "change", function () {
    const file = this.files?.[0] || null;
    window.GoCatVoiceNotes?.clearPreview();
    selectedChatAttachment = null;
    if (!file) return resetChatAttachmentSelection();
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
        resetChatAttachmentSelection();
        return showToast("Chat attachments must be 50 MB or smaller on the current GoCat storage plan.");
    }
    if (!chatFileTypeAllowed(file)) {
        resetChatAttachmentSelection();
        return showToast("This file type is not supported in GoCat chat.");
    }
    selectedChatAttachment = file;
    if ($("chatAttachmentPreview")) $("chatAttachmentPreview").classList.remove("hidden");
    if ($("chatAttachmentName")) $("chatAttachmentName").textContent =
        file.name + " · " + (file.size / 1048576).toFixed(2) + " MB";
    if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Attachment ready to send.";
});

listen("chatClearAttachment", "click", resetChatAttachmentSelection);

async function shareChatMessageOutside(messageId) {
    if (!currentUser || !currentChatUserId) return;
    const message = currentChatMessages.find(item => String(item.id) === String(messageId));
    if (!message) return showToast("That message is no longer loaded.");

    let shareText = String(message.content || "").trim();
    let shareUrl = "";
    if (message.attachment_path) {
        if (!confirm("This creates a temporary link that anyone with the link can open for up to one hour. Continue?")) return;
        const signed = await db.storage.from(CHAT_BUCKET).createSignedUrl(message.attachment_path, 3600);
        if (signed.error) return showToast("Could not create a sharing link: " + signed.error.message);
        shareUrl = signed.data && signed.data.signedUrl || "";
        if (!shareUrl) return showToast("GoCat could not create the sharing link.");
        shareText = [shareText, message.attachment_name || "GoCat attachment"].filter(Boolean).join("\n");
    }

    if (!shareText && !shareUrl) return showToast("There is nothing to share.");
    const title = "A message from " + getUsername(message.sender_id) + " on GoCat";
    const data = {
        title: title,
        text: shareText || "Shared from GoCat",
        ...(shareUrl ? { url: shareUrl } : {})
    };

    try {
        if (navigator.share) {
            await navigator.share(data);
            return;
        }
    } catch (error) {
        if (error && error.name === "AbortError") return;
    }

    const copyValue = [shareText, shareUrl].filter(Boolean).join("\n");
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(copyValue);
        } else {
            const field = document.createElement("textarea");
            field.value = copyValue;
            field.setAttribute("readonly", "");
            field.style.position = "fixed";
            field.style.opacity = "0";
            document.body.appendChild(field);
            field.select();
            const copied = document.execCommand("copy");
            field.remove();
            if (!copied) throw new Error("Copy is not available in this browser.");
        }
        showToast("Message copied. Paste it into another app.");
    } catch (error) {
        showToast("Could not share this message: " + error.message);
    }
}

document.addEventListener("click", event => {
    const shareButton = event.target.closest("[data-chat-share-message]");
    if (!shareButton) return;
    event.preventDefault();
    shareChatMessageOutside(shareButton.dataset.chatShareMessage);
});

listen("chatSearch", "input", renderChatFriends);
listen("messageInput", "input", function () {
    if (!chatRealtimeChannel || !currentChatUserId || !currentUser) return;
    chatRealtimeChannel.send({ type: "broadcast", event: "typing", payload: { userId: String(currentUser.id), typing: !!this.value.trim() } });
});
listen("messageInput", "keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        $("chatForm")?.requestSubmit();
    }
});
document.querySelectorAll("[data-chat-emoji]").forEach(button => {
    button.addEventListener("click", () => {
        if (!requireAuth("chat")) return;
        const input = $("messageInput");
        if (!input) return;
        input.value += button.dataset.chatEmoji || "";
        input.focus();
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
});

listen("chatForm", "submit", async function (event) {
    event.preventDefault();
    if (!requireAuth("send messages")) return;

    const text = $("messageInput")?.value.trim() || "";
    const file = selectedChatAttachment || $("chatAttachmentFile")?.files?.[0] || null;
    if (!text && !file) return showToast("Write a message or attach a file.");
    if (!currentChatUserId) return showToast("Choose a conversation first.");
    if (!await canMessageUser(currentChatUserId)) {
        return showToast(getDirectMessageBlockReason(currentChatUserId) ||
            "This account's message privacy settings do not allow this chat.");
    }
    if (file && file.size > MAX_CHAT_ATTACHMENT_BYTES) {
        return showToast("Chat attachments must be 50 MB or smaller.");
    }
    if (file && !chatFileTypeAllowed(file)) {
        return showToast("This file type is not supported in GoCat chat.");
    }

    const button = $("sendMessageBtn");
    if (button) button.disabled = true;
    if ($("chatAttachBtn")) $("chatAttachBtn").disabled = true;

    let uploadedPath = null;
    try {
        const row = {
            sender_id: String(currentUser.id),
            recipient_id: String(currentChatUserId),
            content: text
        };

        if (file) {
            if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Uploading attachment…";
            const extension = (file.name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
            const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || ("attachment." + extension);
            const path = String(currentUser.id) + "/" + Date.now() + "-" +
                Math.random().toString(36).slice(2, 9) + "-" + safeName;
            const upload = await uploadChatAttachment(file, path, percentage => {
                if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Uploading attachment… " + percentage + "%";
            });
            uploadedPath = upload && upload.path || path;
            row.attachment_path = uploadedPath;
            row.attachment_name = file.name.slice(0, 180);
            row.attachment_mime = file.type || "application/octet-stream";
            row.attachment_size = file.size;
            if ($("chatUploadStatus")) $("chatUploadStatus").textContent = "Sending message…";
        }

        const result = await db.from("messages").insert(row);
        if (result.error) throw result.error;

        if (pendingExternalShare?.applied) {
            try { await removeIncomingShareRecord(); } catch (shareError) { console.warn("Shared draft cleanup:", shareError); }
            pendingExternalShare = null;
        }
        $("messageInput").value = "";
        resetChatAttachmentSelection();
        await loadMessages();
        if (chatRealtimeChannel) chatRealtimeChannel.send({
            type: "broadcast", event: "typing",
            payload: { userId: String(currentUser.id), typing: false }
        });

    } catch (error) {
        if (uploadedPath) {
            const removal = await db.storage.from(CHAT_BUCKET).remove([uploadedPath]);
            if (removal.error) console.warn("Chat attachment cleanup failed:", removal.error.message);
        }
        showToast("Message failed: " + error.message);

    } finally {
        if (button) button.disabled = false;
        if ($("chatAttachBtn")) $("chatAttachBtn").disabled = false;
        if ($("chatUploadStatus") && !selectedChatAttachment) {
            $("chatUploadStatus").textContent = "Files from this device or other apps · Max 50 MB";
        }
    }
});

/* ---------- 29 NOTIFICATIONS ---------- */

async function loadAccountPersistence() {
    if (!currentUser || !db) return;

    const userId = String(currentUser.id);
    const [historyResult, notificationResult] = await Promise.all([
        db.from("watch_history").select("video_id,watched_at")
            .eq("user_id", userId).order("watched_at", { ascending: false }).limit(300),
        db.from("gocat_notifications").select("id,icon,message,created_at,is_read")
            .eq("user_id", userId).order("created_at", { ascending: false }).limit(100)
    ]);

    if (historyResult.error) console.warn("Cloud history load:", historyResult.error.message);
    if (notificationResult.error) console.warn("Cloud notifications load:", notificationResult.error.message);

    if (!historyResult.error) {
        const cloudRows = historyResult.data || [];
        const known = new Map(cloudRows.map(row => [String(row.video_id), row]));
        const localRows = getWatchHistory().filter(row =>
            row && row.id && videos.some(video => String(video.id) === String(row.id))
        );

        for (const row of localRows) {
            const key = String(row.id);
            const cloud = known.get(key);
            if (!cloud || new Date(row.watched_at || 0).getTime() > new Date(cloud.watched_at || 0).getTime()) {
                const merged = { user_id: userId, video_id: key, watched_at: row.watched_at || new Date().toISOString() };
                known.set(key, merged);
                const { error } = await db.from("watch_history").upsert(merged, { onConflict: "user_id,video_id" });
                if (error) console.warn("Legacy watch history migration:", error.message);
            }
        }

        const mergedHistory = Array.from(known.values())
            .sort((a, b) => new Date(b.watched_at) - new Date(a.watched_at))
            .slice(0, 300)
            .map(row => ({ id: String(row.video_id), watched_at: row.watched_at }));
        saveWatchHistory(mergedHistory);
    }

    if (notificationResult.error) {
        notifications = safeJSON("gocat_notifications_" + userId, []);
    } else {
        const cloudRows = notificationResult.data || [];
        const known = new Set(cloudRows.map(row => String(row.id)));
        const localRows = safeJSON("gocat_notifications_" + userId, []);
        for (const item of localRows.slice(0, 100)) {
            if (!item?.id || known.has(String(item.id))) continue;
            const { error } = await db.from("gocat_notifications").insert({
                id: item.id,
                user_id: userId,
                icon: item.icon || "bell",
                message: item.text || "",
                created_at: item.created_at || new Date().toISOString(),
                is_read: !!item.is_read
            });
            if (error && error.code !== "23505") console.warn("Legacy notification migration:", error.message);
        }

        const byId = new Map();
        cloudRows.forEach(item => byId.set(String(item.id), {
            id: String(item.id), icon: item.icon || "bell",
            text: item.message || "", created_at: item.created_at, is_read: !!item.is_read
        }));
        localRows.forEach(item => {
            if (item?.id && !byId.has(String(item.id))) byId.set(String(item.id), item);
        });
        notifications = Array.from(byId.values())
            .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
            .slice(0, 100);
        try { localStorage.setItem("gocat_notifications_" + userId, JSON.stringify(notifications)); } catch {}
    }
}

function addLocalNotification(iconName, text) {
    if (!currentUser) return;

    const item = {
        id: crypto.randomUUID(),
        icon: iconName,
        text,
        created_at: new Date().toISOString(),
        is_read: false
    };
    notifications.unshift(item);
    notifications = notifications.slice(0, 100);
    try { localStorage.setItem("gocat_notifications_" + currentUser.id, JSON.stringify(notifications)); } catch {}

    if (db) {
        db.from("gocat_notifications").insert({
            id: item.id,
            user_id: String(currentUser.id),
            icon: iconName,
            message: text,
            created_at: item.created_at,
            is_read: false
        }).then(({ error }) => {
            if (error) console.warn("Cloud notification could not sync:", error.message);
        }).catch(error => console.warn("Cloud notification sync:", error.message));
    }
}

function renderNotifications() {
    const container = $("notificationList");
    if (!container) return;

    container.innerHTML = notifications.length
        ? notifications.map(item => `
            <div class="notification-item">
                <div class="notification-icon">${icon(item.icon)}</div>
                <div>
                    <p>${esc(item.text)}</p>
                    <small>${formatDate(item.created_at)}</small>
                </div>
            </div>`).join("")
        : "<div class='empty-card'><h3>Nothing new</h3><p>Your activity will show up here.</p></div>";
}

listen("clearNotificationsBtn", "click", async function () {
    if (!currentUser) return;
    notifications = [];
    try { localStorage.setItem("gocat_notifications_" + currentUser.id, "[]"); } catch {}
    renderNotifications();
    const { error } = await db.from("gocat_notifications").delete().eq("user_id", String(currentUser.id));
    if (error) showToast("Notifications cleared here, but cloud sync failed: " + error.message);
});



/* ---------- OWNER ADMIN PANEL ---------- */
async function renderAdminPanel() {
    if (!currentUser || !isGoCatAdmin) {
        showToast("This page is only available to the GoCat owner.");
        return openPage("home");
    }
    if ($("adminUserCount")) $("adminUserCount").textContent = users.length.toLocaleString();
    if ($("adminVideoCount")) $("adminVideoCount").textContent = videos.length.toLocaleString();
    if ($("adminPostCount")) $("adminPostCount").textContent = posts.length.toLocaleString();
    if ($("adminFollowerCount")) $("adminFollowerCount").textContent = follows.length.toLocaleString();
    if ($("adminFeaturedCount")) {
        $("adminFeaturedCount").textContent = featuredCreators.filter(item =>
            !item.expires_at || new Date(item.expires_at).getTime() > Date.now()
        ).length.toLocaleString();
    }

    const search = ($("adminUserSearch")?.value || "").trim().toLowerCase();
    const list = $("adminUserList");
    if (!list) return;
    const shown = users.filter(user => (user.username || "").toLowerCase().includes(search));

    list.innerHTML = shown.map(user => {
        const banned = !!user.is_banned;
        const followerCount = getDisplayedFollowerCount(user.id);
        const realFollowerCount = getActualFollowerCount(user.id);
        const hasFollowerOverride = followerOverrides.some(row => String(row.user_id) === String(user.id));
        const followingCount = follows.filter(row => String(row.follower_id) === String(user.id)).length;
        const uploadCount = videos.filter(video => String(video.owner_id) === String(user.id)).length;
        const creatorPostCount = posts.filter(post => String(post.user_id) === String(user.id)).length;
        const featured = isFeaturedCreator(user.id);

        return '<div class="admin-user-row" data-admin-user-row="' + esc(user.id) + '">' +
            '<div class="admin-user-main"><strong>' + esc(user.username || "Creator") + '</strong>' +
            '<small>' + (banned ? "Suspended" : "Active") + (featured ? " · ✦ Featured" : "") + '</small>' +
            '<small>' + followerCount.toLocaleString() + ' followers shown' +
                (hasFollowerOverride ? ' · ' + realFollowerCount.toLocaleString() + ' real follows' : '') +
                ' · ' + followingCount.toLocaleString() + ' following</small>' +
            '<small>' + uploadCount.toLocaleString() + ' videos/Reels · ' +
                creatorPostCount.toLocaleString() + ' posts</small></div>' +
            '<div class="admin-user-actions">' +
            '<button class="soft-btn" data-admin-set-followers="' + esc(user.id) + '">Set follower count</button>' +
            (hasFollowerOverride ? '<button class="soft-btn" data-admin-reset-followers="' + esc(user.id) + '">Reset to real</button>' : '') +
            '<button class="soft-btn" data-admin-open-profile="' + esc(user.id) + '">View channel</button>' +
            '<button class="soft-btn" data-admin-edit-user="' + esc(user.id) + '">Edit profile</button>' +
            (featured
                ? '<button class="soft-btn" data-admin-feature-user="' + esc(user.id) + '" data-feature-state="true">Unfeature</button>'
                : '<button class="soft-btn" data-admin-feature-user="' + esc(user.id) + '" data-feature-state="false">Feature</button>') +
            (String(user.id) === String(currentUser.id) ? "" :
                '<button class="' + (banned ? "soft-btn" : "danger-outline-btn") +
                '" data-admin-ban-user="' + esc(user.id) + '" data-ban-state="' +
                (banned ? "true" : "false") + '">' + (banned ? "Unban" : "Ban") + '</button>') +
            '</div></div>';
    }).join("") || '<p class="muted-text">No creators match that search.</p>';
}
listen("adminRefreshBtn", "click", async () => {
    if (!isGoCatAdmin) return;
    try { await loadAllData(); renderAdminPanel(); showToast("Admin data refreshed"); }
    catch (error) { showToast("Refresh failed: " + error.message); }
});
listen("adminUserSearch", "input", renderAdminPanel);

document.addEventListener("click", async event => {
    const setButton = event.target.closest("[data-admin-set-followers]");
    const resetButton = event.target.closest("[data-admin-reset-followers]");
    if (!setButton && !resetButton) return;
    if (!currentUser || !isGoCatAdmin) return showToast("Admin access required.");

    const userId = (setButton || resetButton).dataset.adminSetFollowers
        || (setButton || resetButton).dataset.adminResetFollowers;
    const user = users.find(item => String(item.id) === String(userId));
    if (!user) return showToast("Creator was not found.");

    try {
        if (resetButton) {
            const result = await db.rpc("gocat_admin_clear_follower_count", {
                target_user_id: String(user.id)
            });
            if (result.error) throw result.error;
        } else {
            const currentValue = getDisplayedFollowerCount(user.id);
            const raw = prompt(
                "Set the displayed follower total for @" + (user.username || "creator") +
                ". Enter a whole number from 0 to 2,147,483,647. Actual follows stay unchanged.",
                String(currentValue)
            );
            if (raw === null) return;
            const cleaned = raw.trim();
            if (!/^\d+$/.test(cleaned)) {
                return showToast("Enter a whole number such as 1250.");
            }
            const total = Number(cleaned);
            if (!Number.isSafeInteger(total) || total > 2147483647) {
                return showToast("Choose a number between 0 and 2,147,483,647.");
            }
            const result = await db.rpc("gocat_admin_set_follower_count", {
                target_user_id: String(user.id),
                target_count: total
            });
            if (result.error) throw result.error;
        }

        await loadFollows();
        renderEverything();
        renderAdminPanel();
        showToast(resetButton
            ? "Follower display reset to real follows."
            : "Displayed follower total updated for @" + (user.username || "creator") + ".");
    } catch (error) {
        console.error(error);
        showToast("Follower total update failed: " + error.message);
    }
});

document.addEventListener("click", async event => {
    const edit = event.target.closest("[data-admin-edit-user]");
    const ban = event.target.closest("[data-admin-ban-user]");
    if (!edit && !ban) return;
    if (!isGoCatAdmin) return showToast("Admin access required.");
    if (edit) {
        const user = users.find(u => String(u.id) === String(edit.dataset.adminEditUser));
        if (!user) return;
        const username = prompt("Edit creator username:", user.username || "");
        if (username === null) return;
        const bio = prompt("Edit creator bio:", user.bio || "");
        if (bio === null) return;
        try {
            const result = await db.from("users").update({ username: username.trim(), bio: bio.trim() }).eq("id", user.id);
            if (result.error) throw result.error;
            await loadUsers(); renderEverything(); renderAdminPanel();
            showToast("Creator profile updated.");
        } catch (error) { showToast("Profile update failed: " + error.message); }
    }
    if (ban) {
        const user = users.find(u => String(u.id) === String(ban.dataset.adminBanUser));
        if (!user) return;
        const shouldBan = ban.dataset.banState !== "true";
        const reason = shouldBan ? prompt("Reason for suspending " + user.username + " (optional):", "Community guidelines") : null;
        if (shouldBan && reason === null) return;
        if (!confirm((shouldBan ? "Suspend " : "Restore ") + user.username + "?")) return;
        try {
            const result = await db.rpc("gocat_admin_set_ban", { target_user_id: String(user.id), should_ban: shouldBan, reason });
            if (result.error) throw result.error;
            await loadUsers(); renderAdminPanel();
            showToast(shouldBan ? "Creator suspended." : "Creator restored.");
        } catch (error) { showToast("Moderation failed: " + error.message); }
    }
});


document.addEventListener("click", async event => {
    const openProfile = event.target.closest("[data-admin-open-profile]");
    const featureButton = event.target.closest("[data-admin-feature-user]");
    if (!openProfile && !featureButton) return;
    if (!currentUser || !isGoCatAdmin) return showToast("Admin access required.");

    if (openProfile) {
        currentProfileUserId = openProfile.dataset.adminOpenProfile;
        openPage("profile");
        return;
    }

    const userId = String(featureButton.dataset.adminFeatureUser || "");
    const shouldRemove = featureButton.dataset.featureState === "true";
    const user = users.find(item => String(item.id) === userId);
    if (!user) return;
    const username = user.username || "this creator";
    if (!confirm((shouldRemove ? "Remove " : "Feature ") + username +
        (shouldRemove ? " from GoCat discovery?" : " in GoCat discovery?"))) return;

    try {
        const result = shouldRemove
            ? await db.from("gocat_featured_creators").delete().eq("user_id", userId)
            : await db.from("gocat_featured_creators").insert({
                user_id: userId,
                featured_by: String(currentUser.id)
            });
        if (result.error) throw result.error;
        await loadFeaturedCreators();
        renderSuggestedCreators();
        renderAdminPanel();
        showToast(shouldRemove ? "Creator removed from Featured." : "Creator featured in discovery.");
    } catch (error) {
        showToast("Featured status could not be changed: " + error.message);
    }
});


/* ---------- 30 RENDERING AND NAVIGATION ---------- */

function renderEverything() {
    renderHomeFeed();
    renderReels();
    renderExplore();
    renderFollowing();
    renderSuggestedCreators();
    renderPosts();
    renderProfile();
    renderNotifications();
    renderChatFriends();
    renderStudio();
    renderHistory();
}

const allowedPages = ["home", "reels", "explore", "following", "history", "posts", "communities", "chats", "notifications", "studio", "profile", "settings", "admin"];

function closeSidebar() {
    $("sidebar")?.classList.remove("open");
    $("sidebarScrim")?.classList.remove("show");
    $("mobileMenuBtn")?.setAttribute("aria-expanded", "false");
}

function openPage(page) {
    if (!allowedPages.includes(page)) return;
    const privatePages = ["following", "chats", "notifications", "studio"];
    if (privatePages.includes(page) && !requireAuth("open " + page)) return;
    if (page === "profile" && !currentProfileUserId) {
        if (!currentUser) return requireAuth("open your channel");
        currentProfileUserId = currentUser.id;
    }

    const previousPage = currentPage;
    const hadPendingLiveRefresh = liveRenderPending;

    if (previousPage !== page) {
        // Stop hidden-page playback and release any refresh that was deferred for it.
        document.getElementById("page-" + previousPage)?.querySelectorAll("video").forEach(video => video.pause());
        activePlaybackVideoId = null;
        liveRenderPending = false;
    } else if (activePlaybackVideoId) {
        // Clicking the already-open navigation item must not restart the current video.
        closeSidebar();
        return;
    }

    currentPage = page;

    document.querySelectorAll(".page-section").forEach(s => s.classList.toggle("hidden", s.id !== "page-" + page));
    document.querySelectorAll("[data-page]").forEach(b => {
        if (b.classList.contains("nav-link") || b.classList.contains("mobile-nav-btn")) {
            b.classList.toggle("active", b.dataset.page === page);
        }
    });

    closeSidebar();
    renderCurrentPage();
    if (previousPage !== page && hadPendingLiveRefresh) queueLiveRefresh(0);
    window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderCurrentPage() {
    const map = {
        home: renderHomeFeed, reels: renderReels, explore: renderExplore, following: renderFollowing,
        history: renderHistory, posts: renderPosts, communities: () => window.renderGoCatCommunities?.(),
        chats: renderChatFriends, notifications: renderNotifications, studio: renderStudio, profile: renderProfile, settings: renderSettings
    };
    map[currentPage]?.();
    if (currentPage === "admin") renderAdminPanel();
}

document.addEventListener("click", function (event) {
    const nav = event.target.closest("[data-page]");
    if (!nav) return;
    event.preventDefault();
    if (nav.dataset.page === "profile" && currentUser && !currentProfileUserId) {
        currentProfileUserId = currentUser.id;
        profileMode = "home";
    }
    openPage(nav.dataset.page);
});

listen("topProfileBtn", "click", function () {
    if (!currentUser) return openLoginScreen();
    currentProfileUserId = currentUser.id;
    profileMode = "home";
    openPage("profile");
});

listen("mobileMenuBtn", "click", () => {
    const isOpen = $("sidebar")?.classList.toggle("open") || false;
    $("sidebarScrim")?.classList.toggle("show", isOpen);
    $("mobileMenuBtn")?.setAttribute("aria-expanded", String(isOpen));
});
listen("sidebarScrim", "click", closeSidebar);


/* ---------- 31 SEARCH, THEME, SETTINGS, REFRESH ---------- */

listen("searchInput", "input", function () {
    $("clearSearch")?.classList.toggle("hidden", !this.value.trim());

    homeVisibleCycles = 1;
    exploreVisible = 6;

    if (currentPage === "home") renderHomeFeed();
    if (currentPage === "explore") renderExplore();
});

listen("clearSearch", "click", function () {
    if ($("searchInput")) $("searchInput").value = "";
    this.classList.add("hidden");

    homeVisibleCycles = 1;
    exploreVisible = 6;

    renderHomeFeed();
    renderExplore();
});

listen("themeBtn", "click", function () {
    settings.theme = settings.theme === "dark" ? "light" : "dark";
    saveSettings();
    applyTheme();
});

const privacyPreferenceFields = new Set([
    "is_private", "account_discoverable", "show_followers", "show_following",
    "allow_messages_from", "allow_comments_from", "allow_voice_calls_from", "allow_voice_messages_from", "show_activity_status",
    "send_read_receipts", "default_video_visibility"
]);

async function savePrivacyPreference(field, value, label) {
    if (!currentUser || !privacyPreferenceFields.has(field)) {
        showToast("Sign in to change account privacy settings.");
        renderSettings();
        return;
    }
    const controls = [
        "settingPrivateAccount", "settingDiscoverable", "settingShowFollowers",
        "settingShowFollowing", "settingMessagePrivacy", "settingCommentPrivacy",
        "settingActivityStatus", "settingReadReceipts", "settingDefaultVideoVisibility",
        "settingVoiceCallPrivacy", "settingVoiceMessagePrivacy"
    ];
    controls.forEach(id => { if ($(id)) $(id).disabled = true; });
    try {
        if (field === "allow_voice_calls_from" || field === "allow_voice_messages_from") {
            const voiceUpdate = { [field]: value };
            const voiceResult = await db.from("users")
                .update(voiceUpdate)
                .eq("id", currentUser.id);
            if (voiceResult.error) throw voiceResult.error;
            currentProfile = { ...(currentProfile || {}), ...voiceUpdate };
            renderSettings();
            showToast((label || "Voice privacy") + " saved.");
            return;
        }
        const result = await db.from("users").update({ [field]: value })
            .eq("id", currentUser.id).select("id,username,full_name,bio,avatar_path,created_at,channel_theme,is_private,show_followers,show_following,allow_messages_from,allow_comments_from,show_activity_status,send_read_receipts,account_discoverable,default_video_visibility").single();
        if (result.error) throw result.error;
        currentProfile = { ...(currentProfile || {}), ...(result.data || {}) };
        users = users.map(user => String(user.id) === String(currentUser.id)
            ? { ...user, ...(result.data || {}) }
            : user);
        await loadAllData();
        renderEverything();
        renderSettings();
        if (field === "show_activity_status" && currentChatUserId) {
            const chatUserId = currentChatUserId;
            if (chatRealtimeChannel) await db.removeChannel(chatRealtimeChannel);
            chatRealtimeChannel = null;
            await openChat(chatUserId);
        }
        showToast((label || "Privacy setting") + " saved.");
    } catch (error) {
        console.error("GoCat privacy setting:", error);
        showToast("Could not save privacy setting: " + (error.message || error));
        renderSettings();
    } finally {
        controls.forEach(id => { if ($(id)) $(id).disabled = !currentUser; });
    }
}

function renderFollowRequests() {
    const list = $("settingsFollowRequestsList");
    if (!list) return;
    if (!currentUser) {
        list.innerHTML = '<p class="privacy-request-empty">Sign in to manage follow requests.</p>';
        return;
    }
    const incoming = followRequests.filter(request => String(request.target_id) === String(currentUser.id));
    const outgoing = followRequests.filter(request => String(request.requester_id) === String(currentUser.id));
    const incomingHTML = incoming.map(request => {
        const person = getUser(request.requester_id);
        const name = person?.username || getUsername(request.requester_id);
        return '<article class="privacy-request-row"><div><strong>' + esc(name) + '</strong>' +
            '<small>Wants to follow your private account · ' + esc(formatDate(request.created_at)) + '</small></div>' +
            '<div class="privacy-request-actions"><button class="primary-btn" type="button" data-follow-request-accept="' + esc(request.id) + '">Accept</button>' +
            '<button class="soft-btn" type="button" data-follow-request-decline="' + esc(request.id) + '">Decline</button></div></article>';
    }).join("");
    const outgoingHTML = outgoing.map(request => {
        const person = getUser(request.target_id);
        const name = person?.username || getUsername(request.target_id);
        return '<article class="privacy-request-row"><div><strong>' + esc(name) + '</strong>' +
            '<small>Follow request sent · ' + esc(formatDate(request.created_at)) + '</small></div>' +
            '<div class="privacy-request-actions"><button class="soft-btn" type="button" data-follow-request-cancel="' + esc(request.id) + '">Cancel</button></div></article>';
    }).join("");
    list.innerHTML = (incomingHTML || "") + (outgoingHTML || "") ||
        '<p class="privacy-request-empty">No pending follow requests.</p>';
}

async function respondToFollowRequest(requestId, accepted) {
    if (!currentUser) return;
    try {
        const result = await db.rpc("gocat_respond_follow_request", {
            p_request_id: requestId,
            p_accept: accepted
        });
        if (result.error) throw result.error;
        showToast(!result.data
            ? "That follow request is no longer pending."
            : (accepted ? "Follow request accepted." : "Follow request declined."));
        await loadAllData();
        renderEverything();
        renderSettings();
    } catch (error) {
        showToast("Follow request update failed: " + (error.message || error));
    }
}

document.addEventListener("click", async event => {
    const accept = event.target.closest("[data-follow-request-accept]");
    const decline = event.target.closest("[data-follow-request-decline]");
    const cancel = event.target.closest("[data-follow-request-cancel]");
    if (accept) return respondToFollowRequest(accept.dataset.followRequestAccept, true);
    if (decline) return respondToFollowRequest(decline.dataset.followRequestDecline, false);
    if (cancel) {
        try {
            const result = await db.from("gocat_follow_requests").delete()
                .eq("id", cancel.dataset.followRequestCancel).eq("requester_id", currentUser.id);
            if (result.error) throw result.error;
            await loadFollowRequests();
            renderFollowRequests();
            renderProfile();
            showToast("Follow request cancelled.");
        } catch (error) {
            showToast("Could not cancel request: " + (error.message || error));
        }
    }
});

function renderSettings() {
    applyTheme();
    if ($("settingAutoplay")) $("settingAutoplay").checked = settings.autoplay;
    if ($("settingMuted")) $("settingMuted").checked = settings.muted;
    if ($("settingHistory")) $("settingHistory").checked = settings.history;
    if ($("settingVoiceCallSound")) $("settingVoiceCallSound").checked = settings.voiceCallSound !== false;
    if ($("settingVoiceCallMuteMic")) $("settingVoiceCallMuteMic").checked = settings.voiceCallMuteMicByDefault === true;
    if ($("settingVoiceMessagePlaybackRate")) $("settingVoiceMessagePlaybackRate").value = String(settings.voiceMessagePlaybackRate || 1);
    if ($("settingsUsername")) $("settingsUsername").textContent = currentUser ? getCurrentAccountName() : "Guest";
    if ($("settingsEmail")) $("settingsEmail").textContent = currentUser?.email || "";
    paintAvatar("settingsAvatar", currentUser ? getCurrentAccountName() : "Guest", currentProfile?.avatar_path || "");

    const profile = currentProfile || {};
    const checkboxes = [
        ["settingPrivateAccount", "is_private", false],
        ["settingDiscoverable", "account_discoverable", true],
        ["settingShowFollowers", "show_followers", true],
        ["settingShowFollowing", "show_following", true],
        ["settingActivityStatus", "show_activity_status", true],
        ["settingReadReceipts", "send_read_receipts", true]
    ];
    checkboxes.forEach(([id, field, fallback]) => {
        const input = $(id);
        if (!input) return;
        input.checked = profile[field] === undefined ? fallback : profile[field] === true;
        input.disabled = !currentUser;
    });
    const selects = [
        ["settingMessagePrivacy", "allow_messages_from", "mutuals"],
        ["settingCommentPrivacy", "allow_comments_from", "everyone"],
        ["settingVoiceCallPrivacy", "allow_voice_calls_from", "mutuals"],
        ["settingVoiceMessagePrivacy", "allow_voice_messages_from", "mutuals"],
        ["settingDefaultVideoVisibility", "default_video_visibility", "public"]
    ];
    selects.forEach(([id, field, fallback]) => {
        const select = $(id);
        if (!select) return;
        select.value = profile[field] || fallback;
        select.disabled = !currentUser;
    });
    if ($("privacyGuestNote")) $("privacyGuestNote").classList.toggle("hidden", !!currentUser);
    if ($("voiceSettingsGuestNote")) $("voiceSettingsGuestNote").classList.toggle("hidden", !!currentUser);
    if ($("voiceMessageSettingsGuestNote")) $("voiceMessageSettingsGuestNote").classList.toggle("hidden", !!currentUser);
    if ($("videoVisibility") && !$("videoVisibility").dataset.userTouched) {
        $("videoVisibility").value = profile.default_video_visibility || "public";
    }
    if ($("postVisibility") && !$("postVisibility").dataset.userTouched) {
        $("postVisibility").value = profile.default_video_visibility || "public";
        $("postVisibility").dataset.initialized = "true";
    }
    renderFollowRequests();
}

listen("settingTheme", "change", function () { settings.theme = this.value; saveSettings(); applyTheme(); });
listen("settingAutoplay", "change", function () { settings.autoplay = this.checked; saveSettings(); renderReels(); });
listen("settingMuted", "change", function () { settings.muted = this.checked; saveSettings(); renderReels(); });
listen("settingHistory", "change", function () {
    settings.history = this.checked;
    saveSettings();
    showToast(settings.history ? "Watch history on" : "Watch history paused");
});
listen("settingPrivateAccount", "change", function () { savePrivacyPreference("is_private", this.checked, "Private account"); });
listen("settingDiscoverable", "change", function () { savePrivacyPreference("account_discoverable", this.checked, "Account discoverability"); });
listen("settingShowFollowers", "change", function () { savePrivacyPreference("show_followers", this.checked, "Followers visibility"); });
listen("settingShowFollowing", "change", function () { savePrivacyPreference("show_following", this.checked, "Following visibility"); });
listen("settingActivityStatus", "change", function () { savePrivacyPreference("show_activity_status", this.checked, "Activity status"); });
listen("settingReadReceipts", "change", function () { savePrivacyPreference("send_read_receipts", this.checked, "Read receipts"); });
listen("settingMessagePrivacy", "change", function () { savePrivacyPreference("allow_messages_from", this.value, "Message privacy"); });
listen("settingCommentPrivacy", "change", function () { savePrivacyPreference("allow_comments_from", this.value, "Comment privacy"); });
listen("settingVoiceCallPrivacy", "change", function () { savePrivacyPreference("allow_voice_calls_from", this.value, "Voice-call privacy"); });
listen("settingVoiceMessagePrivacy", "change", function () { savePrivacyPreference("allow_voice_messages_from", this.value, "Voice-message privacy"); });
listen("settingVoiceMessagePlaybackRate", "change", function () {
    const value = Number(this.value);
    settings.voiceMessagePlaybackRate = [1, 1.25, 1.5, 2].includes(value) ? value : 1;
    saveSettings();
    window.GoCatVoiceNotes?.updatePlaybackRate?.();
    showToast("Voice-message playback speed set to " + settings.voiceMessagePlaybackRate + "×");
});
listen("settingVoiceCallSound", "change", function () {
    settings.voiceCallSound = this.checked;
    saveSettings();
    window.GoCatVoiceCalls?.updateSettings?.();
    showToast(settings.voiceCallSound ? "Incoming-call sound on" : "Incoming-call sound off");
});
listen("settingVoiceCallMuteMic", "change", function () {
    settings.voiceCallMuteMicByDefault = this.checked;
    saveSettings();
    showToast(settings.voiceCallMuteMicByDefault ? "Calls will start muted" : "Calls will start with your microphone on");
});
listen("settingDefaultVideoVisibility", "change", function () {
    if ($("videoVisibility")) { $("videoVisibility").value = this.value; $("videoVisibility").dataset.userTouched = ""; }
    if ($("postVisibility")) { $("postVisibility").value = this.value; $("postVisibility").dataset.userTouched = ""; }
    savePrivacyPreference("default_video_visibility", this.value, "Default audience");
});
listen("videoVisibility", "change", function () { this.dataset.userTouched = "true"; });
listen("postVisibility", "change", function () { this.dataset.userTouched = "true"; });

listen("resetSettingsBtn", "click", function () {
    settings = {
        theme: systemTheme(), autoplay: true, muted: true, history: true,
        voiceCallSound: true, voiceCallMuteMicByDefault: false, voiceMessagePlaybackRate: 1
    };
    saveSettings();
    applySettings();
    renderSettings();
    renderReels();
    showToast("Preferences reset");
});

listen("refreshFeedBtn", "click", async function () {
    this.disabled = true;

    try {
        await loadAllData();
        homeVisibleCycles = 1;
        renderEverything();
        showToast("Feed refreshed");
    } catch (error) {
        console.error(error);
        showToast("Refresh failed: " + error.message);
    } finally {
        this.disabled = false;
    }
});


/* ---------- 32 MODALS AND GLOBAL ACTIONS ---------- */

document.querySelectorAll("[data-close]").forEach(button => {
    button.addEventListener("click", function () {
        if (this.dataset.close === "editorModal") closeEditor();
        else hideModal(this.dataset.close);
    });
});

document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    ["commentsModal", "editProfileModal", "uploadModal", "followListModal"].forEach(hideModal);
    closeAuthModal();
    closeSidebar();
});

document.addEventListener("click", function (event) {
    const button = event.target.closest("button");
    if (!button) return;
    const d = button.dataset;

    if (d.followUser) return toggleFollow(d.followUser);
    if (d.likeVideo) return toggleVideoLike(d.likeVideo);
    if (d.commentsVideo) return openComments(d.commentsVideo);
    if (d.shareVideo) return shareVideo(d.shareVideo);
    if (d.deleteVideo) { if (requireAuth("manage videos")) deleteVideo(d.deleteVideo); return; }
    if (d.profileUser) return openOtherProfile(d.profileUser);
    if (d.chatUser) return openChat(d.chatUser);
    if (d.likePost) return togglePostLike(d.likePost);
    if (d.commentsPost) return openPostComments(d.commentsPost);
    if (d.sharePost) return sharePost(d.sharePost);
    if (d.replyComment) { if (requireAuth("reply to comments")) beginCommentReply(d.replyComment); return; }
    if (d.deleteComment) { if (requireAuth("delete comments")) deleteComment(d.deleteComment); return; }
    if (d.editPost) { if (requireAuth("edit posts")) editPost(d.editPost); return; }
    if (d.deletePost) { if (requireAuth("delete posts")) deletePost(d.deletePost); return; }
    if (d.openReelId) return openSpecificReel(d.openReelId);
    if (button.hasAttribute("data-create-short")) return openUpload("short");
    if (d.removeHistory) return removeHistoryItem(d.removeHistory);
    if (d.goPage) {
        if (d.goPage === "profile" && currentUser) { currentProfileUserId = currentUser.id; profileMode = "home"; }
        return openPage(d.goPage);
    }
    if (d.studioWatch) {
        if (!requireAuth("open Creator Studio")) return;
        const video = videos.find(v => String(v.id) === String(d.studioWatch));
        if (video && isReel(video)) openSpecificReel(video.id);
        else { openPage("home"); scrollToVideo(d.studioWatch); }
    }
});


/* ---------- 33 SIGN OUT AND SESSION ---------- */

async function signOutGoCat() {
    if (!db) return;

    try {
        const result = await db.auth.signOut();
        if (result.error) throw result.error;

        currentUser = currentProfile = currentProfileUserId = currentChatUserId = currentCommentVideoId = currentCommentPostId = null;
        isGoCatAdmin = false;
        users = []; videos = []; posts = []; follows = []; notifications = [];
        if (chatRealtimeChannel) db.removeChannel(chatRealtimeChannel);
        chatRealtimeChannel = null;
        await startGuestGoCat();
        showToast("Signed out. You are browsing as a guest.");

    } catch (error) {
        showToast("Sign out failed: " + error.message);
    }
}

listen("logoutBtn", "click", signOutGoCat);
listen("settingsLogout", "click", signOutGoCat);

if (db) {
    db.auth.onAuthStateChange((event, session) => {
        if (event === "PASSWORD_RECOVERY") {
            currentUser = session?.user || currentUser;
            openPasswordResetScreen();
        }
        if (event === "SIGNED_OUT" && currentUser) {
            currentUser = currentProfile = currentProfileUserId = currentChatUserId = null;
            isGoCatAdmin = false;
            startGuestGoCat();
        }
    });
}


/* ---------- 34 INITIALIZE ---------- */

const withTimeout = (promise, ms, message) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
]);

async function initializeGoCat() {
    const loader = $("loader");
    const installed = isInstalledGoCatApp();
    const entryParams = new URLSearchParams(window.location.search);
    const authStart = entryParams.get("gocatAuthStart") || "";
    const authReturn = hasGoCatAuthReturn();
    const recoveryReturn = hasGoCatRecoveryReturn();
    const wantsGuestExplore = entryParams.get("gocatExplore") === "1";

    // On a normal browser visit, show the GoCat welcome page first.
    // The visitor chooses whether to explore on the web or install the PWA.
    if (!installed && !wantsGuestExplore && !authStart && !authReturn && !recoveryReturn) {
        $("publicEntry")?.classList.remove("hidden");
        loader?.classList.add("hide");
        return;
    }

    $("publicEntry")?.classList.add("hidden");

    // The "Explore on the web" choice deliberately starts a guest session,
    // even if this browser previously signed in to a GoCat account.
    if (!installed && wantsGuestExplore && !authStart && !authReturn && !recoveryReturn) {
        await startGuestGoCat();
        loader?.classList.add("hide");
        return;
    }

    try {
        if (!db) {
            await startGuestGoCat();
            if (authStart === "register") openRegisterScreen();
            else if (authStart === "login") openLoginScreen();
            loader?.classList.add("hide");
            return;
        }

        const sessionResult = await withTimeout(db.auth.getSession(), 15000, "GoCat account connection timed out.");
        if (sessionResult.error) throw sessionResult.error;
        const session = sessionResult.data.session;

        if (session?.user) {
            currentUser = session.user;
            if (hasGoCatRecoveryReturn()) {
                openPasswordResetScreen();
            } else {
                await withTimeout(startGoCat(), 25000, "Loading your GoCat account timed out. Check your connection and permissions.");
            }
        } else if (hasGoCatRecoveryReturn()) {
            openPasswordResetScreen();
        } else {
            await startGuestGoCat();
            if (authReturn) {
                const authError = getGoCatAuthReturnError();
                openLoginScreen(authError || "Sign-in did not complete. You can retry or keep browsing GoCat.");
            } else if (authStart === "register") {
                openRegisterScreen();
            } else if (authStart === "login") {
                openLoginScreen();
            }
        }
    } catch (error) {
        console.error("GOCAT STARTUP ERROR:", error);
        await startGuestGoCat();
        if (authStart === "register") openRegisterScreen();
        else if (authStart === "login" || authReturn) {
            openLoginScreen(getGoCatAuthReturnError() || "GoCat could not connect to your account service: " + (error.message || error));
        } else {
            showToast("GoCat is open in browse mode, but some content could not load: " + (error.message || error));
        }
    } finally {
        loader?.classList.add("hide");
    }
}

// Paste an image directly into the post composer with Ctrl+V.
document.addEventListener("paste", function (event) {
    if (currentPage !== "posts") return;
    if (!currentUser) {
        if (Array.from(event.clipboardData?.items || []).some(item => item.type.startsWith("image/"))) requireAuth("create posts");
        return;
    }
    const items = Array.from(event.clipboardData?.items || []);
    const imageItem = items.find(item => item.type.startsWith("image/"));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    const extension = file.type.split("/")[1] || "png";
    const pasted = new File([file], "gocat-pasted-image." + extension, { type: file.type });
    const transfer = new DataTransfer();
    transfer.items.add(pasted);
    if ($("postImage")) $("postImage").files = transfer.files;
    if ($("postImageName")) $("postImageName").textContent = "Pasted image ready";
    showToast("Image pasted into your post");
});

// Keyboard shortcuts: / or Ctrl+K search, M mute Reels, J/L seek, K/Space play-pause.
document.addEventListener("keydown", function (event) {
    const tag = event.target?.tagName;
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(tag) || event.target?.isContentEditable;
    if (typing) return;
    if ((event.key === "/" || (event.ctrlKey && event.key.toLowerCase() === "k")) && !event.altKey) {
        event.preventDefault(); $("searchInput")?.focus(); return;
    }
    if (event.key.toLowerCase() === "m") {
        settings.muted = !settings.muted; saveSettings();
        document.querySelectorAll(".reel-video").forEach(applyReelAudioPreference);
        updateReelSoundButtons();
        showToast(settings.muted ? "Reels muted" : "Reels sound on"); return;
    }
    const video = event.target.closest?.("video") || document.querySelector(".reel-item video") || document.querySelector(".video-player");
    if (!video) return;
    if (event.key === " " || event.key.toLowerCase() === "k") {
        event.preventDefault(); if (video.paused) video.play().catch(()=>{}); else video.pause();
    } else if (event.key.toLowerCase() === "j") {
        video.currentTime = Math.max(0, video.currentTime - 10);
    } else if (event.key.toLowerCase() === "l") {
        video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 10);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault(); video.volume = Math.min(1, Math.max(0, video.volume + (event.key === "ArrowUp" ? 0.05 : -0.05)));
    }
});

window.addEventListener("beforeunload", function () {
    if (currentObjectURL) URL.revokeObjectURL(currentObjectURL);
    if (editorMusicObjectURL) URL.revokeObjectURL(editorMusicObjectURL);
});

initializeGoCat();
