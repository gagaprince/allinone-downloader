import { describe, expect, it } from 'vitest';
import {
  parsePlaylistInfo,
  playlistSelectionArguments,
} from './ytdlp';

describe('yt-dlp playlist expansion', () => {
  it('keeps original positions and only accepts HTTP(S) entry URLs', () => {
    const playlist = parsePlaylistInfo({
      title: '演示合集',
      playlist_count: 4,
      entries: [
        { id: 'first', title: '第一集', duration: 65 },
        { id: 'second', webpage_url: 'https://example.com/watch/2' },
        { id: 'third', url: 'file:///tmp/forbidden' },
      ],
    }, 'https://example.com/playlist');

    expect(playlist.title).toBe('演示合集');
    expect(playlist.truncated).toBe(true);
    expect(playlist.entries).toHaveLength(3);
    expect(playlist.entries[0]).toMatchObject({
      index: 1,
      title: '第一集',
      duration: 65,
    });
    expect(playlist.entries[0]?.webpageUrl).toBeUndefined();
    expect(playlist.entries[1]?.webpageUrl).toBe('https://example.com/watch/2');
    expect(playlist.entries[2]?.webpageUrl).toBeUndefined();
  });

  it('rejects responses without entries and validates playlist item selection', () => {
    expect(() => parsePlaylistInfo({ title: '单个视频' }, 'https://example.com/watch')).toThrow(
      '没有可展开的播放列表',
    );
    expect(playlistSelectionArguments(undefined)).toEqual(['--no-playlist']);
    expect(playlistSelectionArguments(2)).toEqual(['--yes-playlist', '--playlist-items', '2']);
    expect(() => playlistSelectionArguments(0)).toThrow('序号无效');
  });
});
