import { createDecipheriv, createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MediaType,
  QualityPreference,
  detectMediaType,
  qualityHeight,
} from '@downloader/shared';
import { ProgressTracker } from './progress';
import { HttpDownloadError, fetchWithRetry, readResponseBuffer, type RequestHeadersSource } from './http';
import { readJsonFile, writeJsonFileAtomic } from '../storage';

export interface HlsVariant {
  id: string;
  url: string;
  bandwidth: number;
  height?: number;
  width?: number;
  codecs?: string;
  audioGroup?: string;
  subtitleGroup?: string;
}

export interface HlsRendition {
  groupId: string;
  name: string;
  language?: string;
  url?: string;
  isDefault: boolean;
  autoselect: boolean;
}

export interface HlsKey {
  method: 'AES-128';
  url: string;
  iv?: Buffer;
}

export interface HlsByteRange {
  length: number;
  offset?: number;
}

export interface HlsSegment {
  url: string;
  duration: number;
  sequence: number;
  key?: HlsKey;
  mapUrl?: string;
  mapByteRange?: HlsByteRange;
  byteRange?: HlsByteRange;
}

export interface HlsPlaylist {
  url: string;
  master: boolean;
  variants: HlsVariant[];
  audioRenditions: HlsRendition[];
  subtitleRenditions: HlsRendition[];
  segments: HlsSegment[];
  targetDuration?: number;
  endList: boolean;
}

export interface SelectedHls {
  variant: HlsVariant;
  playlist: HlsPlaylist;
  audio?: HlsRendition;
  audioPlaylist?: HlsPlaylist;
  subtitle?: HlsRendition;
  subtitlePlaylist?: HlsPlaylist;
}

function parseAttributes(input: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)(?:,|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input))) {
    const key = match[1];
    let value = match[2] ?? '';
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (key) result[key] = value;
  }
  return result;
}

function parseHexIv(value: string | undefined): Buffer | undefined {
  if (!value) return undefined;
  const hex = value.replace(/^0x/i, '');
  if (!/^[a-f0-9]{32}$/i.test(hex)) return undefined;
  return Buffer.from(hex, 'hex');
}

function parseByteRange(value: string | undefined): HlsByteRange | undefined {
  if (!value) return undefined;
  const [lengthText, offsetText] = value.split('@');
  const length = Number(lengthText);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const offset = offsetText === undefined ? undefined : Number(offsetText);
  return { length, offset: Number.isFinite(offset) ? offset : undefined };
}

export function parseHlsPlaylist(content: string, playlistUrl: string): HlsPlaylist {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim());
  const variants: HlsVariant[] = [];
  const audioRenditions: HlsRendition[] = [];
  const subtitleRenditions: HlsRendition[] = [];
  const segments: HlsSegment[] = [];
  let master = false;
  let pendingVariant: Omit<HlsVariant, 'id' | 'url'> | undefined;
  let pendingDuration = 0;
  let pendingByteRange: HlsByteRange | undefined;
  let currentKey: HlsKey | undefined;
  let currentMapUrl: string | undefined;
  let currentMapByteRange: HlsByteRange | undefined;
  let mediaSequence = 0;
  let discontinuitySequence = 0;
  let targetDuration: number | undefined;
  let endList = false;
  let lastByteRangeEnd: number | undefined;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attributes = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const rendition: HlsRendition = {
        groupId: attributes['GROUP-ID'] || '',
        name: attributes.NAME || '音轨',
      language: attributes.LANGUAGE,
        url: attributes.URI ? new URL(attributes.URI, playlistUrl).toString() : undefined,
        isDefault: attributes.DEFAULT === 'YES',
        autoselect: attributes.AUTOSELECT === 'YES',
      };
      if (attributes.TYPE === 'AUDIO') audioRenditions.push(rendition);
      if (attributes.TYPE === 'SUBTITLES') subtitleRenditions.push(rendition);
      master = true;
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      master = true;
      const attributes = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const resolution = attributes.RESOLUTION?.split('x');
      pendingVariant = {
        bandwidth: Number(attributes.BANDWIDTH) || 0,
        width: resolution?.[0] ? Number(resolution[0]) : undefined,
        height: resolution?.[1] ? Number(resolution[1]) : undefined,
        codecs: attributes.CODECS,
        audioGroup: attributes.AUDIO,
        subtitleGroup: attributes.SUBTITLES,
      };
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.split(':')[1]);
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      discontinuitySequence = Number(line.split(':')[1]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attributes = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = attributes.METHOD || attributes.MEATHOD;
      if (method === 'NONE') {
        currentKey = undefined;
      } else if (method === 'AES-128' && attributes.URI) {
        currentKey = {
          method: 'AES-128',
          url: new URL(attributes.URI, playlistUrl).toString(),
          iv: parseHexIv(attributes.IV),
        };
      } else if (method) {
        throw new Error(`暂不支持该 HLS 加密方式：${method}`);
      } else if (attributes.URI) {
        throw new Error('HLS 加密标签缺少有效的 METHOD，已停止下载');
      }
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attributes = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attributes.URI) currentMapUrl = new URL(attributes.URI, playlistUrl).toString();
      currentMapByteRange = parseByteRange(attributes.BYTERANGE);
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length));
      if (pendingByteRange && pendingByteRange.offset === undefined && lastByteRangeEnd !== undefined) {
        pendingByteRange.offset = lastByteRangeEnd;
      }
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line.startsWith('#')) continue;

    const url = new URL(line, playlistUrl).toString();
    if (pendingVariant) {
      variants.push({
        id: String(variants.length),
        url,
        ...pendingVariant,
      });
      pendingVariant = undefined;
      continue;
    }

    const byteRange = pendingByteRange;
    if (byteRange?.offset !== undefined) lastByteRangeEnd = byteRange.offset + byteRange.length;
    segments.push({
      url,
      duration: pendingDuration,
      sequence: mediaSequence + segments.length + discontinuitySequence,
      key: currentKey ? { ...currentKey, iv: currentKey.iv ? Buffer.from(currentKey.iv) : undefined } : undefined,
      mapUrl: currentMapUrl,
      mapByteRange: currentMapByteRange ? { ...currentMapByteRange } : undefined,
      byteRange,
    });
    pendingDuration = 0;
    pendingByteRange = undefined;
  }

  return {
    url: playlistUrl,
    master,
    variants,
    audioRenditions,
    subtitleRenditions,
    segments,
    targetDuration,
    endList,
  };
}

export function selectHlsVariant(
  variants: HlsVariant[],
  quality: QualityPreference,
): HlsVariant {
  if (variants.length === 0) throw new Error('HLS 主列表中没有可用的清晰度');
  const sorted = [...variants].sort((left, right) => {
    const heightDifference = (left.height || 0) - (right.height || 0);
    return heightDifference !== 0 ? heightDifference : left.bandwidth - right.bandwidth;
  });

  if (quality === 'mp4') {
    const compatible = sorted.filter((variant) => {
      const codecs = variant.codecs?.toLowerCase() || '';
      return codecs.includes('avc1') || codecs.includes('mp4a');
    });
    if (compatible.length > 0) return compatible[compatible.length - 1]!;
  }

  const maximumHeight = qualityHeight(quality);
  if (maximumHeight !== undefined) {
    const allowed = sorted.filter((variant) => (variant.height || 0) <= maximumHeight);
    if (allowed.length > 0) return allowed[allowed.length - 1]!;
  }
  return sorted[sorted.length - 1]!;
}

export function selectAudioRendition(
  renditions: HlsRendition[],
  groupId: string | undefined,
): HlsRendition | undefined {
  const candidates = renditions.filter((rendition) => rendition.url && (!groupId || rendition.groupId === groupId));
  return (
    candidates.find((rendition) => rendition.isDefault) ||
    candidates.find((rendition) => rendition.autoselect) ||
    candidates[0]
  );
}

export function selectSubtitleRendition(
  renditions: HlsRendition[],
  groupId: string | undefined,
): HlsRendition | undefined {
  const candidates = renditions.filter((rendition) => rendition.url && (!groupId || rendition.groupId === groupId));
  const languagePrefix = (rendition: HlsRendition, prefix: string): boolean =>
    rendition.language?.toLowerCase().startsWith(prefix) || false;
  return (
    candidates.find((rendition) => languagePrefix(rendition, 'zh')) ||
    candidates.find((rendition) => languagePrefix(rendition, 'en')) ||
    candidates.find((rendition) => rendition.isDefault) ||
    candidates.find((rendition) => rendition.autoselect) ||
    candidates[0]
  );
}

export async function fetchHlsPlaylist(
  url: string,
  headers: RequestHeadersSource,
  signal?: AbortSignal,
): Promise<HlsPlaylist> {
  const response = await readResponseBuffer(url, { headers, signal });
  const text = response.buffer.toString('utf8');
  if (!text.includes('#EXTM3U')) {
    throw new Error('媒体地址返回的不是有效的 m3u8 播放列表');
  }
  return parseHlsPlaylist(text, response.finalUrl);
}

export async function resolveHls(
  url: string,
  headers: RequestHeadersSource,
  quality: QualityPreference,
  signal?: AbortSignal,
  includeSubtitles = false,
): Promise<SelectedHls> {
  const master = await fetchHlsPlaylist(url, headers, signal);
  if (!master.master || master.variants.length === 0) {
    if (master.segments.length === 0) throw new Error('m3u8 中没有可下载的分片');
    return {
      variant: { id: 'direct', url, bandwidth: 0 },
      playlist: master,
      audio: selectAudioRendition(master.audioRenditions, undefined),
    };
  }

  const variant = selectHlsVariant(master.variants, quality);
  const playlist = await fetchHlsPlaylist(variant.url, headers, signal);
  const audio = selectAudioRendition(master.audioRenditions, variant.audioGroup);
  const audioPlaylist = audio?.url ? await fetchHlsPlaylist(audio.url, headers, signal) : undefined;
  const subtitle = includeSubtitles
    ? selectSubtitleRendition(master.subtitleRenditions, variant.subtitleGroup)
    : undefined;
  let subtitlePlaylist: HlsPlaylist | undefined;
  if (subtitle?.url) {
    try {
      subtitlePlaylist = await fetchHlsPlaylist(subtitle.url, headers, signal);
      if (subtitlePlaylist.segments.length === 0) subtitlePlaylist = undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      subtitlePlaylist = undefined;
    }
  }
  if (playlist.segments.length === 0) throw new Error('所选清晰度没有可下载的分片');
  return { variant, playlist, audio, audioPlaylist, subtitle, subtitlePlaylist };
}

function initializationVector(key: HlsKey, sequence: number): Buffer {
  if (key.iv) return key.iv;
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(sequence), 8);
  return iv;
}

async function fetchSegmentBuffer(
  segment: HlsSegment,
  headers: RequestHeadersSource,
  signal: AbortSignal | undefined,
  keyCache: Map<string, Buffer>,
): Promise<Buffer> {
  const start = segment.byteRange?.offset ?? 0;
  const range = segment.byteRange
    ? `bytes=${start}-${start + segment.byteRange.length - 1}`
    : undefined;
  const requestHeaders: RequestHeadersSource = typeof headers === 'function'
    ? async (requestUrl) => ({ ...(await headers(requestUrl)), ...(range ? { range } : {}) })
    : { ...headers, ...(range ? { range } : {}) };
  const response = await fetchWithRetry(segment.url, { headers: requestHeaders, signal });
  let data = Buffer.from(await response.arrayBuffer());

  if (segment.key?.method === 'AES-128') {
    let key = keyCache.get(segment.key.url);
    if (!key) {
      let keyResponse: Response;
      try {
        keyResponse = await fetchWithRetry(segment.key.url, { headers, signal });
      } catch (error) {
        if (error instanceof HttpDownloadError && (error.status === 401 || error.status === 403)) {
          throw new Error('HLS 密钥服务拒绝访问；该视频可能使用网站私有授权而不是普通 Cookie，导入 Cookie 不一定能解决');
        }
        throw error;
      }
      key = Buffer.from(await keyResponse.arrayBuffer());
      if (key.length !== 16) throw new Error('HLS AES-128 密钥长度无效');
      keyCache.set(segment.key.url, key);
    }
    const decipher = createDecipheriv('aes-128-cbc', key, initializationVector(segment.key, segment.sequence));
    decipher.setAutoPadding(false);
    data = Buffer.concat([decipher.update(data), decipher.final()]);
  }
  return data;
}

export async function downloadHlsRendition(options: {
  playlist: HlsPlaylist;
  headers: RequestHeadersSource;
  destination: string;
  signal?: AbortSignal;
  progress?: ProgressTracker;
  onProgress?: () => void;
  concurrency?: number;
}): Promise<string> {
  const { playlist, headers, signal, progress } = options;
  if (!playlist.endList && playlist.segments.length === 0) {
    throw new Error('直播或动态 HLS 暂不支持');
  }
  await fsp.mkdir(path.dirname(options.destination), { recursive: true });
  const keyCache = new Map<string, Buffer>();
  const parts: Array<{ segment: HlsSegment; isMap: boolean }> = [];
  let lastMapUrl: string | undefined;
  for (const segment of playlist.segments) {
    if (segment.mapUrl && segment.mapUrl !== lastMapUrl) {
      parts.push({
        segment: {
          url: segment.mapUrl,
          duration: 0,
          sequence: segment.sequence,
          byteRange: segment.mapByteRange,
        },
        isMap: true,
      });
      lastMapUrl = segment.mapUrl;
    }
    parts.push({ segment, isMap: false });
  }

  const signature = createHash('sha256')
    .update(JSON.stringify(parts.map((part) => ({
      url: part.segment.url,
      sequence: part.segment.sequence,
      byteRange: part.segment.byteRange,
      key: part.segment.key,
      isMap: part.isMap,
    }))))
    .digest('hex');
  const statePath = `${options.destination}.resume.json`;
  const storedState = await readJsonFile<{
    version?: number;
    signature?: string;
    completedParts?: number;
    bytesWritten?: number;
  }>(statePath).catch(() => undefined);
  const handle = await fsp.open(options.destination, 'a+', 0o600);
  let completedParts = 0;
  let bytesWritten = 0;
  const internalController = new AbortController();

  try {
    const stat = await handle.stat();
    const validState =
      storedState?.version === 1 &&
      storedState.signature === signature &&
      Number.isInteger(storedState.completedParts) &&
      (storedState.completedParts || 0) >= 0 &&
      (storedState.completedParts || 0) <= parts.length &&
      Number.isInteger(storedState.bytesWritten) &&
      (storedState.bytesWritten || 0) <= stat.size;
    if (validState) {
      completedParts = storedState.completedParts || 0;
      bytesWritten = storedState.bytesWritten || 0;
      await handle.truncate(bytesWritten);
      progress?.addBytes(bytesWritten);
      for (let index = 0; index < completedParts; index += 1) {
        if (!parts[index]?.isMap) progress?.segmentCompleted();
      }
    } else {
      await handle.truncate(0);
    }

    const downloadSignal = signal
      ? AbortSignal.any([signal, internalController.signal])
      : internalController.signal;
    const concurrency = Math.max(1, Math.min(options.concurrency || 4, 8));
    const pending = new Map<number, Promise<Buffer>>();
    let nextIndex = completedParts;
    let firstFailure: unknown;

    const schedule = (): void => {
      while (pending.size < concurrency && nextIndex < parts.length) {
        const index = nextIndex;
        const part = parts[index]!;
        nextIndex += 1;
        const request = fetchSegmentBuffer(part.segment, headers, downloadSignal, keyCache)
          .then((data) => {
            progress?.addBytes(data.length);
            if (!part.isMap) progress?.segmentCompleted();
            if (progress) options.onProgress?.();
            return data;
          })
          .catch((error: unknown) => {
            firstFailure ||= error;
            internalController.abort();
            throw error;
          });
        void request.catch(() => undefined);
        pending.set(index, request);
      }
    };

    try {
      for (let index = completedParts; index < parts.length; index += 1) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        schedule();
        const request = pending.get(index);
        if (!request) throw new Error('分片下载调度失败');
        const data = await request;
        pending.delete(index);
        await handle.write(data);
        bytesWritten += data.length;
        completedParts = index + 1;
        await writeJsonFileAtomic(statePath, {
          version: 1,
          signature,
          completedParts,
          bytesWritten,
        });
      }
    } catch (error) {
      throw firstFailure || error;
    }
  } finally {
    internalController.abort();
    await handle.close();
  }

  return options.destination;
}

interface WebvttCue {
  start: number;
  end: number;
  text: string;
}

function parseWebvttTimestamp(value: string): number | undefined {
  const parts = value.replace(',', '.').split(':');
  if (parts.length < 2 || parts.length > 3) return undefined;
  const secondsText = parts.at(-1);
  const minutesText = parts.at(-2);
  const hoursText = parts.length === 3 ? parts[0] : '0';
  if (!secondsText || !minutesText || !hoursText) return undefined;
  const seconds = Number(secondsText);
  const minutes = Number(minutesText);
  const hours = Number(hoursText);
  if (![seconds, minutes, hours].every(Number.isFinite)) return undefined;
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

function cleanSubtitleText(lines: string[]): string {
  return lines
    .join('\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim();
}

function parseWebvttCues(content: string): WebvttCue[] {
  const cues: WebvttCue[] = [];
  for (const block of content.replace(/^\uFEFF/, '').split(/\r?\n\r?\n+/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const match = lines[timingIndex]?.match(
      /((?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{3})/,
    );
    if (!match?.[1] || !match[2]) continue;
    const start = parseWebvttTimestamp(match[1]);
    const end = parseWebvttTimestamp(match[2]);
    const text = cleanSubtitleText(lines.slice(timingIndex + 1));
    if (start === undefined || end === undefined || !text) continue;
    cues.push({ start, end, text });
  }
  return cues;
}

function formatSrtTimestamp(milliseconds: number): string {
  const safe = Math.max(0, Math.round(milliseconds));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

export function webvttSegmentsToSrt(
  segments: Array<{ duration: number; content: string }>,
): string {
  const cues: WebvttCue[] = [];
  let segmentOffset = 0;

  segments.forEach((segment, index) => {
    const parsed = parseWebvttCues(segment.content);
    const firstStart = parsed[0]?.start;
    const appearsAbsolute = index > 0 && firstStart !== undefined && firstStart >= segmentOffset - 1000;
    const offset = appearsAbsolute ? 0 : segmentOffset;
    for (const cue of parsed) {
      cues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
    }
    segmentOffset += Math.max(0, segment.duration) * 1000;
  });

  cues.sort((left, right) => left.start - right.start || left.end - right.end);
  const uniqueCues = cues.filter((cue, index) => {
    if (index === 0) return true;
    const previous = cues[index - 1]!;
    return !(previous.start === cue.start && previous.end === cue.end && previous.text === cue.text);
  });
  if (uniqueCues.length === 0) throw new Error('字幕中没有可用的 WebVTT 文本');

  return `${uniqueCues.map((cue, index) => [
    String(index + 1),
    `${formatSrtTimestamp(cue.start)} --> ${formatSrtTimestamp(cue.end)}`,
    cue.text,
  ].join('\n')).join('\n\n')}\n`;
}

export async function downloadHlsSubtitle(options: {
  playlist: HlsPlaylist;
  headers: RequestHeadersSource;
  destination: string;
  signal?: AbortSignal;
}): Promise<string> {
  const { playlist, headers, signal } = options;
  if (playlist.segments.length === 0) throw new Error('字幕播放列表为空');
  const keyCache = new Map<string, Buffer>();
  const contents: string[] = [];

  for (let index = 0; index < playlist.segments.length; index += 4) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const batch = playlist.segments.slice(index, index + 4);
    const buffers = await Promise.all(
      batch.map((segment) => fetchSegmentBuffer(segment, headers, signal, keyCache)),
    );
    contents.push(...buffers.map((buffer) => buffer.toString('utf8')));
  }

  const srt = webvttSegmentsToSrt(playlist.segments.map((segment, index) => ({
    duration: segment.duration,
    content: contents[index] || '',
  })));
  await fsp.mkdir(path.dirname(options.destination), { recursive: true });
  await fsp.writeFile(options.destination, srt, { mode: 0o600 });
  return options.destination;
}

export function hlsMediaType(url: string, contentType?: string): MediaType {
  return detectMediaType(url, contentType) === 'hls' ? 'hls' : 'unknown';
}
