import { TaskProgress } from '@downloader/shared';

export class ProgressTracker {
  private downloadedBytes = 0;
  private lastSampleBytes = 0;
  private lastSampleAt = Date.now();
  private speedBytesPerSecond: number | undefined;

  constructor(
    private totalBytes?: number,
    private segmentsTotal?: number,
  ) {}

  addBytes(bytes: number): void {
    this.downloadedBytes += bytes;
  }

  setTotalBytes(total: number | undefined): void {
    if (total && total > 0) this.totalBytes = total;
  }

  segmentCompleted(): void {
    this.segmentsCompleted += 1;
  }

  private segmentsCompleted = 0;

  snapshot(force = false): TaskProgress {
    const now = Date.now();
    const elapsedSeconds = (now - this.lastSampleAt) / 1000;
    if (force || elapsedSeconds >= 0.5) {
      const instantSpeed = (this.downloadedBytes - this.lastSampleBytes) / Math.max(elapsedSeconds, 0.001);
      this.speedBytesPerSecond = this.speedBytesPerSecond
        ? this.speedBytesPerSecond * 0.55 + instantSpeed * 0.45
        : instantSpeed;
      this.lastSampleAt = now;
      this.lastSampleBytes = this.downloadedBytes;
    }

    const remainingBytes = this.totalBytes ? Math.max(0, this.totalBytes - this.downloadedBytes) : undefined;
    return {
      downloadedBytes: this.downloadedBytes,
      totalBytes: this.totalBytes,
      speedBytesPerSecond: this.speedBytesPerSecond,
      etaSeconds:
        remainingBytes !== undefined && this.speedBytesPerSecond && this.speedBytesPerSecond > 0
          ? Math.ceil(remainingBytes / this.speedBytesPerSecond)
          : undefined,
      segmentsCompleted: this.segmentsTotal !== undefined ? this.segmentsCompleted : undefined,
      segmentsTotal: this.segmentsTotal,
    };
  }
}
