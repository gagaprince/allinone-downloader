export function isIgnorableSegment(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /\.(ts|m4s|m4a|aac|vtt|jpg|jpeg|png|gif|webp|svg|mpd)(?:$|[?])/i.test(pathname);
  } catch {
    return true;
  }
}

export function looksLikeUnknownMedia(url: string, resourceType?: string): boolean {
  if (!['media', 'xmlhttprequest', 'other'].includes(resourceType || '')) return false;
  try {
    const parsed = new URL(url);
    const playbackPath = /videoplayback/i.test(parsed.pathname);
    const mediaPath = /videoplayback|\/video\/|\/media\/|\/stream|manifest|playlist/i.test(parsed.pathname);
    if (parsed.searchParams.has('range') && !playbackPath) return false;
    return mediaPath || /manifest|playlist/i.test(parsed.search);
  } catch {
    return false;
  }
}

export function isApplicationManifest(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /(?:^|\/)(?:manifest\.json|site\.webmanifest)$/i.test(pathname) ||
      /\.webmanifest$/i.test(pathname);
  } catch {
    return false;
  }
}

export function prioritizeCandidates<T extends { type: string; discoveredAt: number }>(
  candidates: T[],
): T[] {
  const rank = (type: string): number => {
    if (type === 'hls') return 0;
    if (type === 'mp4') return 1;
    return 2;
  };
  return [...candidates].sort(
    (left, right) => rank(left.type) - rank(right.type) || right.discoveredAt - left.discoveredAt,
  );
}

export function candidateIdentity(url: string): string {
  try {
    const parsed = new URL(url);
    if (/(^|\.)googlevideo\.com$/i.test(parsed.hostname) && parsed.pathname === '/videoplayback') {
      return 'googlevideo:videoplayback';
    }
  } catch {
    return url;
  }
  return url;
}

export function isYouTubePage(pageUrl: string | undefined): boolean {
  if (!pageUrl) return false;
  try {
    const hostname = new URL(pageUrl).hostname.toLowerCase();
    return hostname === 'youtube.com' || hostname.endsWith('.youtube.com') ||
      hostname === 'youtu.be' || hostname.endsWith('.youtu.be');
  } catch {
    return false;
  }
}

export function preferPageResolver(
  pageUrl: string | undefined,
  candidate: { url: string } | undefined,
): boolean {
  if (!isYouTubePage(pageUrl) || !candidate) return false;
  try {
    return /(^|\.)googlevideo\.com$/i.test(new URL(candidate.url).hostname);
  } catch {
    return false;
  }
}
