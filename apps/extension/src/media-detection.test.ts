import { describe, expect, it } from 'vitest';
import {
  candidateIdentity,
  isApplicationManifest,
  isIgnorableSegment,
  looksLikeUnknownMedia,
  prioritizeCandidates,
  preferPageResolver,
} from './media-detection';

describe('extension media detection', () => {
  it('ignores transport segments, subtitles and images', () => {
    expect(isIgnorableSegment('https://example.com/video/segment-1.m4s')).toBe(true);
    expect(isIgnorableSegment('https://example.com/video/audio.m4a')).toBe(true);
    expect(isIgnorableSegment('https://example.com/video/index.m3u8')).toBe(false);
  });

  it('accepts YouTube playback requests with range parameters', () => {
    const url = 'https://rr1---sn-example.googlevideo.com/videoplayback?range=0-1048575&mime=video%2Fmp4';
    expect(looksLikeUnknownMedia(url, 'xmlhttprequest')).toBe(true);
  });

  it('continues to ignore ranged generic stream requests', () => {
    const url = 'https://example.com/stream?range=0-1048575';
    expect(looksLikeUnknownMedia(url, 'xmlhttprequest')).toBe(false);
  });

  it('deduplicates adaptive Googlevideo requests across byte ranges', () => {
    const first = 'https://rr1---sn-example.googlevideo.com/videoplayback?range=0-1';
    const second = 'https://rr1---sn-example.googlevideo.com/videoplayback?range=1024-2048';
    expect(candidateIdentity(first)).toBe(candidateIdentity(second));
  });

  it('ignores web app manifests unless their response identifies HLS', () => {
    expect(isApplicationManifest('https://example.com/manifest.json?lang=zh')).toBe(true);
    expect(isApplicationManifest('https://example.com/site.webmanifest')).toBe(true);
    expect(isApplicationManifest('https://cdn.example.com/master.m3u8')).toBe(false);
  });

  it('prioritizes HLS and MP4 over unknown request candidates', () => {
    const now = Date.now();
    const candidates = [
      { id: 'unknown', type: 'unknown', discoveredAt: now + 10 },
      { id: 'mp4', type: 'mp4', discoveredAt: now },
      { id: 'hls', type: 'hls', discoveredAt: now - 10 },
    ];
    expect(prioritizeCandidates(candidates).map((item) => item.id)).toEqual(['hls', 'mp4', 'unknown']);
    expect(candidates.map((item) => item.id)).toEqual(['unknown', 'mp4', 'hls']);
  });

  it('uses the page resolver for YouTube Googlevideo candidates', () => {
    const page = 'https://www.youtube.com/watch?v=example';
    const candidate = { url: 'https://rr1---sn-example.googlevideo.com/videoplayback?range=0-1' };
    expect(preferPageResolver(page, candidate)).toBe(true);
    expect(preferPageResolver('https://example.com/watch', candidate)).toBe(false);
    expect(preferPageResolver(page, { url: 'https://example.com/movie.mp4' })).toBe(false);
  });
});
