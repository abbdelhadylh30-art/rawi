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

export type Direction = 'scroll' | 'directed';
export type NarrationLang = 'none' | 'en' | 'ar';

export interface CaptureInput {
  url: string;
  devices: DeviceName[];
  maxPages: number;
  allowPrivate: boolean;
  /** `scroll`: film each page top to bottom. `directed`: plan interactive scenes first. */
  mode: Direction;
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
  | { action: 'press'; key: string; label: string };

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
  kind: 'intro' | 'language' | 'theme' | 'toggle' | 'tour' | 'tabs' | 'gallery' | 'search' | 'custom';
}

export interface Plan {
  version: 1;
  scenes: Scene[];
  /** The director's explanation: what it found, what it skipped and why. */
  notes: string[];
  /** Interactive elements that were found but deliberately not used. */
  skipped: Array<{ label: string; reason: string }>;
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
  error?: string;
}

export interface QualityIssue {
  level: 'warn' | 'info';
  device?: DeviceName;
  page?: string;
  message: string;
}

export type TtsProviderName = 'edge' | 'azure' | 'elevenlabs';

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
}

export type JobStatus = 'queued' | 'running' | 'planned' | 'completed' | 'failed' | 'cancelled';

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
  plan?: Plan;
  manifest?: RunManifest;
  /** Set when the job is queued for re-editing instead of recording. */
  rerender?: { narration: NarrationLang; voice?: string };
}
