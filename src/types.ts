import type { Selection, WebsiteAnalysis } from './intelligence/types.ts';

export type DeviceName = 'desktop' | 'mobile';

export interface DeviceProfile {
  name: DeviceName;
  label: string;
  /** CSS-pixel viewport used by the browser. */
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent?: string;
  /** Recorded frame size. Must be even numbers for H.264. */
  video: { width: number; height: number };
  /** Cinematic scroll speed in CSS pixels per second. */
  scrollSpeed: number;
}

export type Direction = 'scroll' | 'directed' | 'analyze';
export type NarrationLang = 'none' | 'en' | 'ar';

export interface CaptureInput {
  url: string;
  devices: DeviceName[];
  maxPages: number;
  allowPrivate: boolean;
  /** `scroll`: film each page top to bottom. `directed`: plan interactive scenes first.
   *  `analyze`: explore and understand the site, then stop at the intelligence map for the user. */
  mode: Direction;
  /** Who plans the scenes: a language model (validated, with the rule director as fallback) or the built-in rules. */
  director?: 'ai' | 'rules';
  /** Re-explore even if a fresh map of this site exists. */
  refreshAnalysis?: boolean;
  /** Narration language; `none` produces a silent video. */
  narration: NarrationLang;
  /** Voice name passed to the TTS provider. Defaults per language. */
  voice?: string;
  /** TTS provider: `edge` (free Microsoft voices), `azure`, `elevenlabs`. */
  tts?: TtsProviderName;
  /** Record every planned scene without waiting for approval. */
  autoApprove?: boolean;
  /** After a job reaches `planned`, the approved scene ids. */
  sceneIds?: string[];
  /** Optional override for the title shown on the intro card. */
  title?: string;
  /** Accent colour used on the intro/outro cards and captions. */
  accent?: string;
  /** Also render a 9:16 "phone in a blurred room" cut of the mobile video. */
  vertical?: boolean;
  /** Script style, length and audience for the narration writer. */
  creative?: CreativeOptions;
}

export interface ProgressEvent {
  /** Coarse machine-readable stage, e.g. `discover`, `record:desktop`, `edit:mobile`. */
  stage: string;
  message: string;
  /** 0..1 across the whole job. */
  progress: number;
}

export interface Heading {
  level: string;
  text: string;
  y: number;
}

export interface PageInfo {
  title: string;
  description: string;
  siteName: string;
  ogTitle: string;
  ogImage: string;
  lang: string;
  favicon: string;
  scrollHeight: number;
  wordCount: number;
  headings: Heading[];
}

export interface PageRecord extends PageInfo {
  url: string;
  finalUrl: string;
  index: number;
  /** Caption text used in the video. */
  caption: string;
  /** Seconds from the start of the raw recording. */
  actionStart?: number;
  actionEnd?: number;
  screenshots?: { hero?: string; full?: string };
  error?: string;
}

export interface Chapter {
  title: string;
  start: number;
  end: number;
}

export interface DeviceResult {
  name: DeviceName;
  label: string;
  status: 'done' | 'error' | 'skipped';
  error?: string;
  width: number;
  height: number;
  files: {
    hero?: string;
    full?: string;
    video?: string;
    vertical?: string;
    poster?: string;
    social?: string;
  };
  videoDuration?: number;
  chapters: Chapter[];
  pages: PageRecord[];
  /** Recorded scenes for `directed` runs (one entry per approved scene). */
  scenes?: SceneRecord[];
  /** Measured quality card for this device's video. */
  evaluation?: Evaluation;
}


/* ---------- Directed demos ---------- */

export interface Target {
  selector?: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  href?: string;
}

export type Step =
  | { action: 'wait'; ms: number }
  | { action: 'scroll'; to: 'top' | 'bottom' | number; ms?: number }
  | { action: 'click'; target: Target; label: string }
  | { action: 'type'; target: Target; text: string; label: string }
  | { action: 'press'; key: string; label: string }
  /** Opens another page of the same site; the address must be one the explorer discovered. */
  | { action: 'navigate'; url: string; ms?: number }
  /** Types a query into a search box and presses Enter. */
  | { action: 'search'; target: Target; text: string; label: string }
  | { action: 'hover'; target: Target; label: string; ms?: number };

/** Why the director included a scene, so the user can judge the recommendation. */
export interface SceneRationale {
  /** Why this scene is included. */
  why: string;
  /** What the viewer learns. */
  viewerLearns: string;
  /** What happens visually. */
  visual: string;
  /** Why it belongs at this point. */
  placement: string;
  /** Director's ranking, 5 = indispensable. Lower ranks are dropped first when time is short. */
  priority: number;
}

export type SceneKind = 'intro' | 'language' | 'theme' | 'toggle' | 'tour' | 'tabs' | 'gallery' | 'search' | 'custom' | 'journey' | 'feature' | 'listing' | 'detail' | 'navigate';

export interface Scene {
  id: string;
  /** Short name shown in the plan and as the video caption. */
  title: string;
  /** One sentence the director says about this scene. */
  narration: { en: string; ar: string };
  url?: string;
  steps: Step[];
  /** Milliseconds to hold after the last step so the result can be seen. */
  holdMs: number;
  kind: SceneKind;
  rationale?: SceneRationale;
}

export interface Plan {
  version: 1;
  scenes: Scene[];
  /** The director's explanation: what it found, what it skipped and why. */
  notes: string[];
  /** Interactive elements that were found but deliberately not used. */
  skipped: Array<{ label: string; reason: string }>;
  /** `ai` when a language model chose and sequenced the scenes (always after validation), `rules` for the built-in director. */
  generator?: 'rules' | 'ai';
  /** Only for AI plans: which analysis segments and features the plan draws on. */
  sources?: { segmentIds: string[]; featureIds: string[]; workflowIds: string[] };
  /** Scenes or steps the validator removed from a model's proposal. */
  removed?: Array<{ sceneId: string; reason: string }>;
}

export interface SceneRecord {
  id: string;
  title: string;
  caption: string;
  index: number;
  url?: string;
  finalUrl: string;
  actionStart?: number;
  actionEnd?: number;
  /** Viewport point (CSS px) the camera zooms toward, if any. */
  focus?: { x: number; y: number; at: number };
  narrationFile?: string;
  narrationDuration?: number;
  /** Narration subtitles timed from the start of the scene. */
  captions?: CaptionCue[];
  error?: string;
}

export interface QualityIssue {
  level: 'warn' | 'info';
  device?: DeviceName;
  page?: string;
  message: string;
}

export type TtsProviderName = 'edge' | 'azure' | 'elevenlabs';

/* ---------- Creative intelligence ---------- */

export type CreativeMode = 'professional' | 'viral' | 'story';
export type CaptionStyle = 'subtitle' | 'kicker' | 'none';
export type TargetPlatform = 'web' | 'reels' | 'shorts' | 'youtube';
export type TargetDuration = 15 | 30 | 45 | 60 | 90;

export interface CreativeOptions {
  /** Who the video behaves like: a professional director, a viral creator or a brand storyteller. */
  mode: CreativeMode;
  /** Rough length the script is written to fit. */
  duration: TargetDuration;
  /** Where it will be published; drives orientation and caption sizing. */
  platform: TargetPlatform;
  /** Who the viewer is, in the user's words. Optional; the brief notes when it is unknown. */
  audience?: string;
  /** Tone of voice, e.g. "warm", "bold", "technical". Optional. */
  tone?: string;
  /** How narration text appears on screen. */
  captionStyle: CaptionStyle;
}

/** Verbatim facts collected from the site. Scripts may only build on these. */
export interface CreativeBrief {
  siteName: string;
  hostname: string;
  url: string;
  headline: string;
  description: string;
  title: string;
  /** Best short phrase for what the site offers, taken from the page itself. */
  offer: string;
  language: Exclude<NarrationLang, 'none'>;
  pageLang: string;
  audience: string;
  tone: string;
  nav: string[];
  ctas: string[];
  sectionHeadings: string[];
  paragraphs: string[];
  listItems: string[];
  /** Human labels for the interactions the director found, e.g. "theme switcher". */
  interactions: string[];
  wordCount: number;
  scrollHeight: number;
  /** Facts the brief could not find; the script must stay generic about them. */
  unknown: string[];
}

export interface Hook {
  id: string;
  /** The creative angle this hook takes, e.g. "curiosity", "promise", "problem". */
  angle: string;
  narration: { en: string; ar: string };
}

export interface ScriptScene {
  /** Matches a scene id in the plan. */
  id: string;
  /** What the viewer sees, described from the plan's steps. */
  visual: string;
  narration: { en: string; ar: string };
  /** Short on-screen text (kicker) for this scene. */
  onScreenText: string;
  /** True when the scene opens the video. */
  opening: boolean;
}

export interface Script {
  version: 1;
  mode: CreativeMode;
  duration: TargetDuration;
  platform: TargetPlatform;
  brief: CreativeBrief;
  hooks: Hook[];
  selectedHook: number;
  scenes: ScriptScene[];
  cta: { en: string; ar: string };
  title: string;
  description: string;
  captionCopy: string;
  hashtags: string[];
  /** Sum of title/outro cards plus every scene held long enough for its line. */
  estimatedDurationSec: number;
  /** `llm` when a language model wrote it, `rules` for the built-in writer. */
  generator: 'llm' | 'rules';
  /** Model call accounting, when a language model was used. */
  usage?: { model?: string; promptTokens?: number; completionTokens?: number };
  /** Lines the grounding check replaced, durations that could not be met, missing facts. */
  warnings: string[];
}

export interface CaptionCue {
  text: string;
  /** Seconds from the start of the scene. */
  start: number;
  end: number;
}

export interface VoicePerformance {
  /** Speaking rate change in percent; 0 is the voice default. */
  ratePercent: number;
  /** Pitch change in Hz; 0 is the voice default. */
  pitchHz: number;
  /** Extra silence after the line, in milliseconds. */
  pauseAfterMs: number;
  /** Longest pause kept between sentences inside one line; longer pauses are shortened. */
  maxPauseSec?: number;
}

export interface QualityDimension {
  key: 'technical' | 'script' | 'hook' | 'delivery' | 'visual' | 'pacing' | 'accuracy';
  label: string;
  weight: number;
  /** 0..10, or null when this dimension needs a human or a language model to judge. */
  score: number | null;
  /** How the score was produced: measured, modelled or pending review. */
  source: 'measured' | 'pending';
  notes: string[];
}

export interface JobMetrics {
  captureMs?: number;
  narrationChars?: number;
  narrationProvider?: string;
  narrationCostUsd?: number;
  llmTokens?: number;
  llmCostUsd?: number;
  computeCostUsd?: number;
  estimatedCostUsd?: number;
}

export interface Evaluation {
  version: 1;
  dimensions: QualityDimension[];
  /** Weighted score out of 100 over the dimensions that could be scored. */
  score: number | null;
  /** True when creative dimensions still need a human or model review. */
  technicalOnly: boolean;
  measurements: {
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    videoDurationSec: number;
    audioDurationSec: number;
    hasAudio: boolean;
    integratedLoudnessLufs: number | null;
    truePeakDb: number | null;
    blackSegments: number;
    freezeSegments: number;
    fastStart: boolean;
    sceneCount: number;
    narrationScenes: number;
  };
  /** `blocking` checks gate approval of the export; the rest are warnings. */
  checks: Array<{ id: string; label: string; passed: boolean; detail: string; blocking: boolean }>;
  evaluatedAt: string;
}

export interface Chapter {
  title: string;
  start: number;
  end: number;
}

export interface RunManifest {
  version: 1;
  id: string;
  url: string;
  finalUrl: string;
  title: string;
  description: string;
  siteName: string;
  accent: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  maxPages: number;
  pages: Array<{ url: string; title: string }>;
  devices: Partial<Record<DeviceName, DeviceResult>>;
  warnings: string[];
  quality: QualityIssue[];
  plan?: Plan;
  mode: Direction;
  narration: NarrationLang;
  /** The script the narration was written from, when one was used. */
  script?: Script;
  evaluation?: Evaluation;
  /** Cost and duration accounting for observability. */
  metrics?: JobMetrics;
  /** How the storyboard was sized to the target length. */
  timeline?: { targetSec: number; projectedSec: number; withinTolerance: boolean; droppedSceneIds: string[]; fillSec: Record<string, number> };
  /** Whether the finished cut passed every blocking check. Failed blocking checks block approval (download) until overridden. */
  release?: { approved: boolean; blockers: string[]; overridden?: boolean };
}

export type JobStatus = 'queued' | 'running' | 'planned' | 'analyzed' | 'completed' | 'failed' | 'cancelled';

/** A model's or a person's review of the script or the finished video, kept separate from the measured checks. */
export interface Review {
  /** `model` (an AI review), `human` (a person's rating) or `none` (nothing has reviewed yet; blockers may still exist). Never mixed. */
  source: 'model' | 'human' | 'none';
  label: string;
  /** Weighted score out of 100 over the judged dimensions, or null while some are missing. */
  score: number | null;
  scores: Partial<Record<QualityDimension['key'], number>>;
  notes: Partial<Record<QualityDimension['key'], string>>;
  /** Measured or grounding failures that stop approval until the user explicitly overrides them. */
  blockers: string[];
  /** True when an AI review exists: scores are the model's opinion of the writing, not measured engagement. */
  disclaimer?: string;
  model?: string;
  reviewedAt: string;
  /** Set when the user approved despite the blockers. */
  overridden?: boolean;
}

export interface Job {
  id: string;
  input: CaptureInput;
  status: JobStatus;
  stage: string;
  message: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
  /** The website intelligence map the plan was built from. */
  analysis?: WebsiteAnalysis;
  /** What the user asked to focus on. */
  selection?: Selection;
  plan?: Plan;
  /** Evidence-based script shown for review before recording. */
  script?: Script;
  /** The model review of the script (stage `planned`); its score is an opinion of the writing, not measured engagement. */
  review?: Review;
  /** Queued re-planning with a new selection (served by the runner's queue). */
  pendingDirect?: { selection: Selection; creative?: Partial<CreativeOptions> };
  manifest?: RunManifest;
  /** Set when the job is queued for re-editing instead of recording. */
  rerender?: { narration: NarrationLang; voice?: string; script?: Script };
  /** SHA-256 of the owner token. Never sent to clients. */
  ownerHash?: string;
  /** Completed attempts after failures. */
  retries?: number;
}
