import type { DeviceName, DeviceProfile } from './types.ts';

export const DEVICES: Record<DeviceName, DeviceProfile> = {
  desktop: {
    name: 'desktop',
    label: 'Desktop',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    video: { width: 1440, height: 900 },
    scrollSpeed: 520,
  },
  mobile: {
    name: 'mobile',
    label: 'Mobile',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    video: { width: 390, height: 844 },
    scrollSpeed: 300,
  },
};

export const DEVICE_ORDER: DeviceName[] = ['desktop', 'mobile'];

export const DEFAULTS = {
  maxPages: 3,
  navigationTimeoutMs: 45_000,
  /** Measured delay between wall-clock zero and the first recorded frame. */
  recordingLeadInSec: 0.15,
  /** Longest full-page screenshot we take, in CSS pixels. */
  maxScreenshotHeight: 16000,
  accent: '#6366f1',
  port: 4173,
};

export const LIMITS = {
  maxPages: 5,
  minPages: 1,
};

export const PROJECT_ROOT = new URL('..', import.meta.url).pathname;
