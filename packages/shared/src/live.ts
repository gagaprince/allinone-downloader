export type LiveQuality = 'source' | '1080p' | '720p' | 'worst';

export type LiveMonitorState =
  | 'disabled'
  | 'checking'
  | 'offline'
  | 'live'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'error';

export type LiveSessionStatus =
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type LiveSessionEndReason =
  | 'stream-ended'
  | 'user-stop'
  | 'monitor-stopped'
  | 'app-shutdown'
  | 'network-error'
  | 'resolver-error'
  | 'ffmpeg-error'
  | 'stall-timeout'
  | 'disk-full'
  | 'unknown';

export type LiveErrorCode =
  | 'UNSUPPORTED_URL'
  | 'INVALID_URL'
  | 'ROOM_NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'COOKIE_EXPIRED'
  | 'RISK_CONTROL'
  | 'REGION_BLOCKED'
  | 'NETWORK_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'PLATFORM_PARSE_CHANGED'
  | 'STREAM_UNAVAILABLE'
  | 'STREAM_EXPIRED'
  | 'RECORDING_CAPACITY_FULL'
  | 'DISK_FULL'
  | 'FFMPEG_UNAVAILABLE'
  | 'FFMPEG_ERROR'
  | 'STALL_TIMEOUT'
  | 'INTERNAL_ERROR';

export interface LiveStreamCandidate {
  protocol: 'flv' | 'hls';
  url: string;
  quality: LiveQuality;
  bitrate?: number;
  videoCodec?: 'h264' | 'h265' | 'unknown';
}

export interface LiveSnapshot {
  isLive: boolean;
  canonicalUrl?: string;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;
  offlineReason?: 'not-started' | 'ended' | 'replay' | 'region-restricted' | 'unknown';
  streams: LiveStreamCandidate[];
  resolvedAt: string;
}

export interface LivePlatformCapabilities {
  stableRoomMonitoring: boolean;
  shortLinkSupported: boolean;
  cookieMode: 'none' | 'optional' | 'required';
  qualityLevels: readonly LiveQuality[];
  experimental: boolean;
  notes?: string;
}

export interface LivePlatformInfo {
  id: string;
  displayName: string;
  capabilities: LivePlatformCapabilities;
}

export interface LiveSubscription {
  id: string;
  platformId: string;
  inputUrl: string;
  canonicalUrl?: string;
  roomId?: string;
  anchorName?: string;
  roomTitle?: string;

  monitorEnabled: boolean;
  notifyOnly: boolean;
  quality: LiveQuality;
  outputDirectory: string;
  segmentEnabled: boolean;
  segmentDurationSec: number;
  autoRemuxMp4: boolean;

  state: LiveMonitorState;
  lastErrorCode?: LiveErrorCode;
  lastErrorMessage?: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  lastLiveAt?: string;
  consecutiveFailures: number;

  currentSessionId?: string;
  suppressAutoRecordUntilOffline: boolean;
  createdAt: string;
  updatedAt: string;
  schemaVersion: 1;
}

export interface LiveOutputFile {
  path: string;
  format: 'ts' | 'flv' | 'mp4';
  bytes?: number;
  complete: boolean;
}

export interface LiveSession {
  id: string;
  subscriptionId: string;
  platformId: string;
  roomId?: string;
  anchorName: string;
  roomTitle?: string;

  status: LiveSessionStatus;
  endReason?: LiveSessionEndReason;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  downloadedBytes: number;
  speedBytesPerSecond?: number;
  files: LiveOutputFile[];
  errorCode?: LiveErrorCode;
  errorMessage?: string;
  reconnectCount: number;
}

export interface DeleteLiveSessionsResult {
  deletedCount: number;
  deletedIds: string[];
  failedFileCount: number;
  failedIds: string[];
}

export interface CreateLiveSubscriptionInput {
  url: string;
  quality?: LiveQuality;
  outputDirectory?: string;
  notifyOnly?: boolean;
  segmentEnabled?: boolean;
  segmentDurationSec?: number;
  autoRemuxMp4?: boolean;
}

export type UpdateLiveSubscriptionInput = Partial<Pick<
  LiveSubscription,
  | 'quality'
  | 'outputDirectory'
  | 'notifyOnly'
  | 'segmentEnabled'
  | 'segmentDurationSec'
  | 'autoRemuxMp4'
>>;

export interface LiveEvent {
  type: 'live-subscription-updated' | 'live-session-updated';
  subscription?: LiveSubscription;
  session?: LiveSession;
}

export interface LiveApi {
  listLivePlatforms(): Promise<LivePlatformInfo[]>;
  listLiveSubscriptions(): Promise<LiveSubscription[]>;
  listLiveSessions(limit?: number): Promise<LiveSession[]>;
  createLiveSubscription(input: CreateLiveSubscriptionInput): Promise<LiveSubscription>;
  updateLiveSubscription(id: string, patch: UpdateLiveSubscriptionInput): Promise<LiveSubscription>;
  deleteLiveSubscription(id: string): Promise<void>;
  deleteLiveSessions(ids: string[], deleteFiles: boolean): Promise<DeleteLiveSessionsResult>;
  checkLiveSubscription(id: string): Promise<LiveSubscription>;
  startLiveMonitor(id: string): Promise<LiveSubscription>;
  stopLiveMonitor(id: string): Promise<LiveSubscription>;
  recordLiveNow(id: string): Promise<LiveSubscription>;
  stopLiveRecording(id: string): Promise<LiveSubscription>;
  openLiveSessionFile(sessionId: string, fileIndex?: number): Promise<void>;
  showLiveSessionInFolder(sessionId: string, fileIndex?: number): Promise<void>;
  onLiveEvent(listener: (event: LiveEvent) => void): () => void;
}
