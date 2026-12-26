// Shared Studio State Container & Common UI Helpers

export const SCENARIO_LABEL_PRESETS = [
  "1차시",
  "2차시",
  "3차시",
  "4차시",
  "핵심",
  "검수완료",
  "수정필요",
  "보관",
];

export const STYLE_RECOMMENDED_PITCH = {
  manual: "+0Hz",
  friendly: "+4Hz",
  presentation: "-3Hz",
  compact: "+2Hz",
};

/**
 * Shared mutable state across dashboard ES modules.
 * During incremental extraction from app.js, app.js binds live getter/setter
 * accessors via bindStudioStateAccessors() so any module can safely read/write
 * shared fields without window.* globals or circular imports.
 */
export const studioState = {
  currentPlan: null,
  currentSlug: "",
  currentExplanation: "",
  selectedScenario: null,
  scenarioDetailsCache: {},
  allScenariosList: [],
  currentVideoMode: "raw",
  studioLoadedSlug: null,
  recentLocalMutationAt: {},
  latestAiStatusData: { aiMode: "api", aiCliProvider: "agy", aiCliModel: "default" },
  latestAuthStatusData: { hasAuthSession: false, authSessionPath: "", authSessionUpdatedAt: null },
  activeRenderTask: null,
  renderQueueList: [],
  activeMergeProgressState: null,
  videoMergeQueue: [],
  timelineZoomLevel: 1,
  lastTimelineTotalMs: 0,
  unappliedNarrationState: { slug: "", dirty: false, needsSlideBake: false, reason: "" },
  compactWaitsEnabled: true,
  cutPreviewStopRawSec: null,
  timelineDragCutState: null,
  isCutEditorOpen: false,
  activePreviewAudio: null,
  realtimeHoldState: {
    active: false,
    isProgrammaticPause: false,
    isProgrammaticResume: false,
    isProgrammaticSeek: false,
    regionIdx: -1,
    completedRegions: new Set(),
    playedCueIds: new Set(),
    compStartMs: 0,
    holdDurationMs: 0,
    videoEndFrame: 0,
    startWallMs: 0,
    lastHoldWallMs: 0,
    elapsedHoldMs: 0,
    rafId: null,
    lastPlayedCueId: null,
  },
};

/**
 * Binds live property descriptors onto studioState so legacy top-level `let`
 * bindings in app.js stay 1:1 synchronized until each module owns its slice.
 */
export function bindStudioStateAccessors(descriptors) {
  if (!descriptors || typeof descriptors !== "object") return;
  Object.defineProperties(studioState, descriptors);
}

export function uiIcon(name, size = "sm") {
  const cls = size === "xs" ? "ui-icon-xs" : size === "md" ? "ui-icon" : "ui-icon-sm";
  return `<svg class="${cls}"><use href="#ico-${name}"></use></svg>`;
}

export function markLocalScenarioMutation(slug) {
  if (slug) studioState.recentLocalMutationAt[slug] = Date.now();
}

export function getScenarioLabelTheme(label) {
  const s = String(label || "").trim();
  const presets = {
    "1차시": { accent: "#3b82f6", soft: "rgba(59,130,246,0.14)", color: "#2563eb", border: "rgba(59,130,246,0.34)" },
    "2차시": { accent: "#8b5cf6", soft: "rgba(139,92,246,0.14)", color: "#7c3aed", border: "rgba(139,92,246,0.34)" },
    "3차시": { accent: "#0ea5e9", soft: "rgba(14,165,233,0.14)", color: "#0284c7", border: "rgba(14,165,233,0.34)" },
    "4차시": { accent: "#f59e0b", soft: "rgba(245,158,11,0.15)", color: "#d97706", border: "rgba(245,158,11,0.36)" },
    검수완료: { accent: "#10b981", soft: "rgba(16,185,129,0.14)", color: "#059669", border: "rgba(16,185,129,0.35)" },
    완료: { accent: "#10b981", soft: "rgba(16,185,129,0.14)", color: "#059669", border: "rgba(16,185,129,0.35)" },
    수정필요: { accent: "#ef4444", soft: "rgba(239,68,68,0.14)", color: "#dc2626", border: "rgba(239,68,68,0.34)" },
    오류: { accent: "#ef4444", soft: "rgba(239,68,68,0.14)", color: "#dc2626", border: "rgba(239,68,68,0.34)" },
    핵심: { accent: "#2563eb", soft: "rgba(37,99,235,0.14)", color: "#2563eb", border: "rgba(37,99,235,0.34)" },
    배포용: { accent: "#2563eb", soft: "rgba(37,99,235,0.14)", color: "#2563eb", border: "rgba(37,99,235,0.34)" },
    보관: { accent: "#64748b", soft: "rgba(100,116,139,0.14)", color: "#64748b", border: "rgba(100,116,139,0.3)" },
  };
  if (presets[s]) return presets[s];
  const palette = [
    { accent: "#6366f1", soft: "rgba(99,102,241,0.14)", color: "#4f46e5", border: "rgba(99,102,241,0.32)" },
    { accent: "#06b6d4", soft: "rgba(6,182,212,0.14)", color: "#0891b2", border: "rgba(6,182,212,0.32)" },
    { accent: "#a855f7", soft: "rgba(168,85,247,0.14)", color: "#7e22ce", border: "rgba(168,85,247,0.32)" },
    { accent: "#ec4899", soft: "rgba(236,72,153,0.14)", color: "#db2777", border: "rgba(236,72,153,0.32)" },
    { accent: "#14b8a6", soft: "rgba(20,184,166,0.14)", color: "#0f766e", border: "rgba(20,184,166,0.32)" },
    { accent: "#f97316", soft: "rgba(249,115,22,0.14)", color: "#ea580c", border: "rgba(249,115,22,0.32)" },
  ];
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

export function getScenarioLabelStyle(label) {
  const t = getScenarioLabelTheme(label);
  return `background:${t.soft};color:${t.color};border-color:${t.border};`;
}

export function formatTimecode(sec) {
  if (!sec || isNaN(sec) || sec < 0) return "00:00.0";
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1);
  return `${String(mins).padStart(2, "0")}:${rem.padStart(4, "0")}`;
}

const PASSWORD_LIKE_RE =
  /type\s*=\s*['"]?password['"]?|name\s*=\s*['"]?password['"]?|id\s*=\s*['"]?password['"]?|#password\b|비밀번호|패스워드/i;

/**
 * Returns true if a browse-plan action or recorded moment targets a password field.
 */
export function isPasswordLikeAction(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.isPassword) return true;
  if (
    obj.type !== "type" &&
    obj.type !== "click" &&
    obj.type !== "keydown" &&
    typeof obj.text !== "string" &&
    typeof obj.keys !== "string"
  ) {
    return false;
  }
  const combined = `${obj.selector || ""} ${obj.targetHtml || ""} ${obj.description || ""}`;
  return PASSWORD_LIKE_RE.test(combined);
}

/**
 * Collects unique non-empty password values from a scenario details payload
 * (browsePlan.actions, moments.moments, or direct actions array), longest first.
 */
export function collectKnownPasswords(details) {
  const set = new Set();
  const addFrom = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!isPasswordLikeAction(item)) continue;
      if (typeof item.text === "string" && item.text.trim().length > 0 && item.text !== "••••••••") {
        set.add(item.text);
      }
      if (typeof item.keys === "string" && item.keys.trim().length > 0 && item.keys !== "••••••••") {
        set.add(item.keys);
      }
      if (typeof item.description === "string") {
        const m = item.description.match(/(?:입력창에|필드에|란에|에)\s*'([^']+)'/);
        if (m && m[1] && m[1] !== "••••••••") {
          set.add(m[1]);
        }
      }
    }
  };
  addFrom(details?.browsePlan?.actions);
  addFrom(details?.moments?.moments);
  addFrom(details?.actions);
  return Array.from(set).sort((a, b) => b.length - a.length);
}

/**
 * Redacts known password literals and quoted password input descriptions.
 */
export function redactPasswordString(str, knownPasswords = [], forceMaskQuoted = false) {
  if (typeof str !== "string" || !str) return str || "";
  let out = str;
  if (Array.isArray(knownPasswords) && knownPasswords.length > 0) {
    for (const pwd of knownPasswords) {
      if (typeof pwd !== "string" || !pwd) continue;
      if (pwd.length >= 4 || forceMaskQuoted) {
        out = out.split(pwd).join("••••••••");
      }
    }
  }
  if (forceMaskQuoted || PASSWORD_LIKE_RE.test(out)) {
    out = out.replace(/((?:입력창에|필드에|란에|에)\s*')([^']*)(')/g, (_m, p1, val, p3) =>
      val ? `${p1}••••••••${p3}` : `${p1}${p3}`
    );
    out = out.replace(/(\(')([^']*)('\)\s*$)/g, (_m, p1, val, p3) =>
      val ? `${p1}••••••••${p3}` : `${p1}${p3}`
    );
  }
  return out;
}
