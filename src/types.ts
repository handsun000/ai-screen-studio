// -- Browse Plan (input to record script) --

export interface ActionHealInfo {
  type: "PATCH_SELECTOR" | "INSERT_BEFORE" | "REPLACE_STEPS" | "ASYNC_WAIT" | "WAIT_AND_RETRY";
  reason?: string;
  addedWaitMs?: number;
  healedAt?: string;
}

export interface BrowsePlanAction {
  type: "navigate" | "click" | "rightclick" | "dblclick" | "hover" | "scroll" | "wait" | "script" | "type" | "upload" | "scrape" | "dragAndDrop" | "closePopup" | "press";
  filePath?: string;
  key?: string;
  autoInsertedByHealer?: boolean;
  force?: boolean;
  url?: string;
  selector?: string;
  sourceSelector?: string;     // For dragAndDrop action: element to drag from
  targetSelector?: string;     // For dragAndDrop action: element to drop onto
  iframe?: string;
  text?: string;
  /** @deprecated 건너뛰기(optional) 기능 제거됨 - 모든 액션은 100% 실제로 실행되어야 합니다. */
  optional?: boolean;
  deltaY?: number;
  ms?: number;
  js?: string;
  description: string;
  cursorOffset?: { x: number; y: number };
  clickCoords?: { x: number; y: number };
  dragFromCoords?: { x: number; y: number };
  dragToCoords?: { x: number; y: number };

  // Method 2: Dynamic Live Data Scraping & Variable Linking
  scrapeAs?: string;           // Variable name to store scraped text (e.g. "docTitle", "userName")
  useScraped?: string;         // Variable name to read text from for typing or matching (or "auto")
  dynamicFrom?: string;        // Specific selector to directly scrape live text from before typing
  dynamicStrategy?: "first-row-title" | "first-row-user" | "first-tree-node" | "auto";

  // Eyedropper Direct DOM Capture Metadata
  recordedByEyedropper?: boolean;
  targetHtml?: string;
  inputMode?: "type" | "paste";
  pressEnter?: boolean;
  editorParaIndex?: number;
  editorInsertNewline?: boolean;
  healedInfo?: ActionHealInfo;
}

export interface CursorSettings {
  delayMs?: number;
  preClickRestMs?: number;
}

export interface WindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  windowState?: "normal" | "maximized" | "minimized" | "fullscreen";
}

export interface RecordOptions {
  generateNarration?: boolean;
  generateSlide?: boolean;
}

export interface BrowsePlan {
  url: string;
  viewport: { width: number; height: number };
  windowBounds?: WindowBounds;
  requiresLogin?: boolean;
  recordedByEyedropper?: boolean;
  locked?: boolean;
  recordOptions?: RecordOptions;
  videoIntent?: string;
  cursor?: CursorSettings;
  actions: BrowsePlanAction[];
}

// -- Moments (output from record script) --

export interface MomentsMetadata {
  url: string;
  viewportWidth: number;
  viewportHeight: number;
  totalDurationMs: number;
  recordingStart: string;
  cursor?: CursorSettings;
}

export interface CursorPosition {
  x: number;
  y: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Moment {
  id: number;
  planStepIndex?: number;
  type: "navigate" | "click" | "rightclick" | "dblclick" | "hover" | "scroll" | "wait" | "script" | "drag" | "type" | "key" | "press" | "upload" | "scrape" | "dragAndDrop" | "closePopup";
  timestamp: number;
  url?: string;
  cursor?: CursorPosition;
  target?: BoundingBox;
  scrollDelta?: { x: number; y: number };
  dragFrom?: CursorPosition;
  dragTo?: CursorPosition;
  keys?: string;
  stayedInArea?: boolean;
  maxDriftPx?: number;
  description: string;
}

export type BlurCategory = "credential" | "contact" | "person" | "avatar" | "content" | "custom";

export interface BlurKeyframe {
  ms: number;                  // Raw video timestamp in ms
  x: number;
  y: number;
  width: number;
  height: number;
  visible?: boolean;           // false when scrolled outside viewport or temporarily hidden
}

export interface SensitiveElementCandidate {
  id: string;
  name: string;
  selector: string;
  x: number;
  y: number;
  width: number;
  height: number;
  startMs: number;
  endMs: number;
  category?: BlurCategory;
  reason?: string;
  inModal?: boolean;
  keyframes?: BlurKeyframe[];
}

export interface TimelineSpanItem {
  startMs: number;
  endMs: number;
  actionIdx?: number;
  reason?: string;
  resolutionType?: string;
}

export interface MomentsFile {
  metadata: MomentsMetadata;
  moments: Moment[];
  sensitiveElements?: SensitiveElementCandidate[];
  loadingSpans?: TimelineSpanItem[];
  selfHealSpans?: TimelineSpanItem[];
}

// -- Edit Plan (drives Remotion composition) --

export interface TimeRegion {
  videoStartFrame: number;
  videoEndFrame: number;
  compStartFrame: number;
  compEndFrame: number;
  speed: number;
  cueId?: number;
}

export interface EditSegment {
  momentId: number;
  startFrame: number;
  endFrame: number;
  speed: number;
  zoom: number;
  zoomTarget: CursorPosition | null;
  zoomTargetEnd?: CursorPosition;
  easeInFrames?: number;
  easeOutFrames?: number;
  description: string;
}

export type NarrationStyle = "manual" | "friendly" | "presentation" | "compact";

export interface SiteBrandProfile {
  hostKey: string;
  originUrl: string;
  siteName: string;
  manualBadge: string;
  tagline: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  logoUrl?: string;
  heroThumbUrl?: string;
  createdAt: string;
}

export interface IntroTocItem {
  title: string;
  description: string;
}

export interface IntroTocConfig {
  enabled?: boolean;
  badge?: string;
  title: string;
  summary: string;
  items: IntroTocItem[];
  siteBrand?: SiteBrandProfile;
}

export type BlurStyle = "blur" | "frosted" | "blackout" | "pixelate";

export interface BlurRegion {
  id: string;
  name?: string;               // e.g. "비밀번호 입력란", "개인정보"
  category?: BlurCategory;
  x: number;                   // X position in pixels (relative to viewportWidth)
  y: number;                   // Y position in pixels (relative to viewportHeight)
  width: number;               // Width in pixels (relative to viewportWidth)
  height: number;              // Height in pixels (relative to viewportHeight)
  startMs?: number;            // Start timestamp in ms (video time; <=0 or undefined = from start)
  endMs?: number;              // End timestamp in ms (video time; <=0 or undefined = until end)
  keyframes?: BlurKeyframe[];  // Optional scroll/motion keyframes in raw video ms
  blurRadius?: number;         // Blur radius in px (default: 16)
  style?: BlurStyle;           // "blur" | "frosted" | "blackout" | "pixelate"
  opacity?: number;            // 0.0 ~ 1.0 (default: 1.0)
  borderRadius?: number;       // border-radius in px (default: 6)
  label?: string;              // Optional label overlay e.g. "PROTECTED"
}

export interface NarrationCue {
  id: number;
  startMs: number;
  endMs: number;
  text: string;
  isIntro?: boolean;
  audioFile?: string;
  audioDurationMs?: number;
  playbackRate?: number;
  videoStartMs?: number;
  videoEndMs?: number;
  compStartMs?: number;
  compEndMs?: number;
  autoHoldMs?: number;
  extraHoldMs?: number;
  holdAtStart?: boolean;
  holdStartVideoMs?: number;
  holdEndVideoMs?: number;
  effectiveDeltaMs?: number;
}

export interface SubtitleStyleConfig {
  verticalPosition?: "top" | "middle" | "bottom";
  horizontalAlign?: "left" | "center" | "right";
  fontSize?: number;
  bgOpacity?: number;
  textColor?: string;
  showSafeZone?: boolean;
}

export interface NarrationFile {
  slug: string;
  voice: string;
  rate: string;
  pitch?: string;
  style?: NarrationStyle;
  enabled: boolean;
  showSubtitles: boolean;
  showIntroToc?: boolean;
  subtitleStyle?: SubtitleStyleConfig;
  introToc?: IntroTocConfig;
  siteBrand?: SiteBrandProfile;
  introBakedIntoVideo?: boolean;
  bakedIntroDurationMs?: number;
  briefHint?: string;
  updatedAt: string;
  cues: NarrationCue[];
}

export interface EditPlan {
  totalDurationFrames: number;
  rawDurationFrames?: number;
  fps: number;
  defaultZoom: number;
  timeRegions?: TimeRegion[];
  segments: EditSegment[];
  cursor?: CursorSettings;
  narration?: NarrationFile;
  blurRegions?: BlurRegion[];
}
