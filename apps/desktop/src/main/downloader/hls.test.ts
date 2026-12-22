import { describe, expect, it } from 'vitest';
import {
  parseHlsPlaylist,
  selectAudioRendition,
  selectHlsVariant,
  selectSubtitleRendition,
  webvttSegmentsToSrt,
} from './hls';

const master = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-main",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en/playlist.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="subs/zh.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio-main",SUBTITLES="subs"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio-main"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio-main"
480p/index.m3u8
`;

const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="keys/segment.key",IV=0x0000000000000000000000000000000a
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
segments/001.m4s?token=abc
#EXT-X-BYTERANGE:1024@2048
#EXTINF:4.0,
segments/002.m4s?token=abc
#EXT-X-ENDLIST
`;

describe('HLS playlist parser', () => {
  it('parses variants, audio and subtitle renditions with relative URLs', () => {
    const playlist = parseHlsPlaylist(master, 'https://cdn.test/videos/master.m3u8?sig=xyz');
    expect(playlist.master).toBe(true);
    expect(playlist.variants).toHaveLength(3);
    expect(playlist.variants[1]?.url).toBe('https://cdn.test/videos/1080p/index.m3u8');
    expect(playlist.variants[1]?.height).toBe(1080);
    expect(playlist.audioRenditions[0]?.url).toBe('https://cdn.test/videos/audio/en/playlist.m3u8');
    expect(playlist.subtitleRenditions[0]?.name).toBe('中文');
    expect(playlist.subtitleRenditions[0]?.language).toBe('zh');
    expect(playlist.variants[0]?.subtitleGroup).toBe('subs');
    expect(selectAudioRendition(playlist.audioRenditions, 'audio-main')?.name).toBe('English');
    expect(selectSubtitleRendition(playlist.subtitleRenditions, 'subs')?.name).toBe('中文');
  });

  it('selects quality caps and MP4-compatible variants', () => {
    const playlist = parseHlsPlaylist(master, 'https://cdn.test/master.m3u8');
    expect(selectHlsVariant(playlist.variants, 'best').height).toBe(1080);
    expect(selectHlsVariant(playlist.variants, '720p').height).toBe(720);
    expect(selectHlsVariant(playlist.variants, '1080p').height).toBe(1080);
    expect(selectHlsVariant(playlist.variants, 'mp4').height).toBe(1080);
  });

  it('parses encryption, initialization maps, sequences and byte ranges', () => {
    const playlist = parseHlsPlaylist(media, 'https://cdn.test/media/index.m3u8');
    expect(playlist.endList).toBe(true);
    expect(playlist.segments).toHaveLength(2);
    expect(playlist.segments[0]?.sequence).toBe(10);
    expect(playlist.segments[1]?.sequence).toBe(11);
    expect(playlist.segments[0]?.key?.url).toBe('https://cdn.test/media/keys/segment.key');
    expect(playlist.segments[0]?.key?.iv?.toString('hex')).toBe('0000000000000000000000000000000a');
    expect(playlist.segments[0]?.mapUrl).toBe('https://cdn.test/media/init.mp4');
    expect(playlist.segments[1]?.byteRange).toEqual({ length: 1024, offset: 2048 });
    expect(playlist.segments[0]?.url).toContain('token=abc');
  });

  it('rejects unsupported DRM encryption methods', () => {
    expect(() => parseHlsPlaylist(`#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n`, 'https://cdn.test/a.m3u8')).toThrow(/暂不支持/);
  });

  it('accepts the nonstandard MEATHOD spelling used by some HLS packagers', () => {
    const playlist = parseHlsPlaylist(
      `#EXTM3U\n#EXT-X-KEY:MEATHOD=AES-128,URI="key"\n#EXTINF:4,\nsegment.ts\n`,
      'https://cdn.test/a.m3u8',
    );
    expect(playlist.segments[0]?.key?.url).toBe('https://cdn.test/key');
  });

  it('rejects a key tag with a URI but no recognizable encryption method', () => {
    expect(() => parseHlsPlaylist(
      `#EXTM3U\n#EXT-X-KEY:URI="key"\n#EXTINF:4,\nsegment.ts\n`,
      'https://cdn.test/a.m3u8',
    )).toThrow(/缺少有效的 METHOD/);
  });

  it('converts segment-relative WebVTT cues into a continuous SRT timeline', () => {
    const srt = webvttSegmentsToSrt([
      {
        duration: 2,
        content: `WEBVTT\n\n00:00:00.500 --> 00:00:01.500\n你好\n`,
      },
      {
        duration: 2,
        content: `WEBVTT\n\n00:00:00.250 --> 00:00:01.250\n世界\n`,
      },
    ]);

    expect(srt).toContain('00:00:00,500 --> 00:00:01,500');
    expect(srt).toContain('00:00:02,250 --> 00:00:03,250');
    expect(srt).toContain('你好');
    expect(srt).toContain('世界');
  });

  it('keeps absolute WebVTT timestamps instead of adding segment offsets twice', () => {
    const srt = webvttSegmentsToSrt([
      {
        duration: 6,
        content: `WEBVTT\n\n00:00:04.000 --> 00:00:05.000\n第一句\n`,
      },
      {
        duration: 6,
        content: `WEBVTT\n\n00:00:07.000 --> 00:00:08.000\n第二句\n`,
      },
    ]);

    expect(srt).toContain('00:00:04,000 --> 00:00:05,000');
    expect(srt).toContain('00:00:07,000 --> 00:00:08,000');
    expect(srt).not.toContain('00:00:13,000');
  });
});
