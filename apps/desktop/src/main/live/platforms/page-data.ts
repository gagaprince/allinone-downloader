export type PageRecord = Record<string, any>;

function isIdentifierCharacter(char: string | undefined): boolean {
  return !!char && /[A-Za-z0-9_$]/.test(char);
}

function replaceUndefinedLiterals(source: string): string {
  let result = '';
  let inString = false;
  let escaped = false;

  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (inString) {
      result += char;
      index += 1;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      index += 1;
      continue;
    }

    if (
      source.startsWith('undefined', index)
      && !isIdentifierCharacter(source[index - 1])
      && !isIdentifierCharacter(source[index + 9])
    ) {
      result += 'null';
      index += 9;
      continue;
    }

    result += char;
    index += 1;
  }

  return result;
}

export function extractBalancedObject(source: string, startIndex: number): string | undefined {
  let openIndex = startIndex;
  while (openIndex < source.length && /\s/.test(source.charAt(openIndex))) openIndex += 1;
  const openChar = source[openIndex];
  if (openChar !== '{' && openChar !== '[') return undefined;

  const stack: string[] = [openChar];
  let inString = false;
  let escaped = false;

  for (let index = openIndex + 1; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      continue;
    }
    if (char !== '}' && char !== ']') continue;

    const expected = stack[stack.length - 1] === '{' ? '}' : ']';
    if (char !== expected) return undefined;
    stack.pop();
    if (stack.length === 0) return source.slice(openIndex, index + 1);
  }

  return undefined;
}

export function parsePageObject(source: string): PageRecord | undefined {
  for (const candidate of [source, replaceUndefinedLiterals(source)]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as PageRecord;
      }
    } catch {
      // Try the JS-compatible undefined normalization before giving up.
    }
  }
  return undefined;
}

export function parseInitialState(html: string): PageRecord | undefined {
  const marker = /window\.__INITIAL_STATE__\s*=\s*/.exec(html);
  if (!marker || marker.index === undefined) return undefined;
  const source = extractBalancedObject(html, marker.index + marker[0].length);
  return source ? parsePageObject(source) : undefined;
}

export function normalizeMediaUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const raw = value.trim().replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function pageTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) return undefined;
  return decodeHtmlEntities(match[1]).trim() || undefined;
}

export function decodeHtmlEntities(value: string): string {
  const fromCodePoint = (match: string, code: string, radix: number): string => {
    const parsed = Number.parseInt(code, radix);
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff
      ? String.fromCodePoint(parsed)
      : match;
  };
  return value
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => fromCodePoint(match, code, 16))
    .replace(/&#(\d+);/g, (match, code: string) => fromCodePoint(match, code, 10))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function queryParameter(value: string, key: string): string | undefined {
  let encoded: string | null = null;
  try {
    encoded = new URL(value).searchParams.get(key);
  } catch {
    const match = new RegExp(`[?&]${key}=([^&]*)`).exec(value);
    encoded = match?.[1] || null;
  }
  if (!encoded) return undefined;

  let result = encoded;
  for (let attempt = 0; attempt < 2 && /%[0-9a-f]{2}/i.test(result); attempt += 1) {
    try {
      result = decodeURIComponent(result);
    } catch {
      break;
    }
  }
  return result || undefined;
}

export function looksLikeRiskControl(html: string): boolean {
  return /安全验证|验证码|访问过于频繁|请求过快|操作过于频繁|触发.*?风控|risk_control|captcha|verify/i.test(html);
}
