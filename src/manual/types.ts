/**
 * Manual mode: the studio shows a real browser page on the worker and lets its owner drive it.
 */
import type { DeviceName } from '../types.ts';

/** The two layouts, with the same viewports as the automatic captures. */
export type ManualLayout = DeviceName;

/** One message the studio sends over the live socket; anything else is ignored. */
export type ManualInput =
  | { t: 'move'; x: number; y: number }
  | { t: 'down'; x: number; y: number }
  | { t: 'up' }
  | { t: 'wheel'; dx: number; dy: number }
  | { t: 'key'; key: string; down: boolean }
  | { t: 'text'; text: string };

export interface ManualClip {
  file: string;
  at: string;
  /** The layout the session had when this clip was recorded. */
  layout: ManualLayout;
  durationSec: number;
  width: number;
  height: number;
  bytes: number;
  /** Frames FFmpeg could not take in time; counted, never hidden. */
  droppedFrames: number;
  stoppedBy: 'user' | 'limit' | 'session-end' | 'layout-switch';
}

export interface ManualShot {
  file: string;
  at: string;
  /** The layout the session had when this screenshot was taken. */
  layout: ManualLayout;
  fullPage: boolean;
  width: number;
  height: number;
  bytes: number;
}

export interface ManualNote {
  at: string;
  text: string;
}

export interface ManualLimits {
  /** Longest a session stays open, input or not. */
  maxSessionSec: number;
  /** Closed after this long without input. */
  idleSec: number;
  /** Longest single recording; it stops by itself. */
  maxRecordingSec: number;
  maxClips: number;
  maxShots: number;
  /** Live sessions at once: each is a browser on the worker. */
  maxSessions: number;
  /** Finished sessions kept on disk. */
  maxKept: number;
}

export const MANUAL_LIMITS: ManualLimits = { maxSessionSec: 900, idleSec: 300, maxRecordingSec: 180, maxClips: 10, maxShots: 40, maxSessions: 1, maxKept: 20 };

/** What is kept on disk for a session. The owner hash is never sent to the studio. */
export interface ManualRecord {
  id: string;
  ownerHash?: string;
  createdAt: string;
  closedAt?: string;
  closeReason?: string;
  status: 'opening' | 'live' | 'closed';
  layout: ManualLayout;
  entryUrl: string;
  url: string;
  title: string;
  clips: ManualClip[];
  shots: ManualShot[];
  notes: ManualNote[];
  recording?: { startedAt: string; maxSec: number; layout: ManualLayout } | null;
  lastInputAt: string;
}

export const publicManual = (record: ManualRecord): ManualRecord => {
  const { ownerHash: _owner, ...rest } = record;
  void _owner;
  return rest;
};

/** A refusal the API turns into an HTTP status. */
export class ManualError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
