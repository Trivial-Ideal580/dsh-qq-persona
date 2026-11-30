/**
 * 工作台的本地访问控制。
 *
 * 工作台跑在 127.0.0.1 上，但它仍然是一个完整权限的 HTTP 服务：
 * 任何一个网页（浏览器里的 JS）都能往 127.0.0.1 发请求，DNS rebinding 还能绕过同源策略。
 * 没有校验时，恶意页面可以改配置、读知识库、甚至借用已保存的 API Key。
 *
 * 这里做四道门：
 *   1. Host 必须是回环名（防 DNS rebinding）；
 *   2. Origin（如果有）必须是同端口回环地址；
 *   3. 每个请求必须带本次启动生成的随机 token（页面从注入的 meta 里读）；
 *   4. 写请求必须是 application/json（挡掉表单式 CSRF）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** 每次启动一个新的 token；重启后旧页面立即失效。 */
export function createStudioToken() {
  return randomBytes(32).toString('base64url');
}

/** 写成 0600 的文件，给同一用户下的脚本读（别的用户读不到）。 */
export function writeTokenFile(file, token) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Windows 上 chmod 基本无效，忽略
    }
  } catch {
    // 写不了 token 文件不影响工作台，只是脚本拿不到
  }
}

/** 把 Host 头拆成主机名（去掉端口，IPv6 保留方括号）。 */
export function hostnameOf(hostHeader) {
  const raw = String(hostHeader ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end >= 0 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.lastIndexOf(':');
  return colon >= 0 ? raw.slice(0, colon) : raw;
}

export function isLoopbackHost(hostHeader) {
  return LOOPBACK_HOSTS.has(hostnameOf(hostHeader));
}

/** Origin 允许缺省（curl / 脚本），但只要给了就必须是同端口回环。 */
export function isAllowedOrigin(origin, port) {
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  return String(parsed.port || '80') === String(port || '80');
}

/** 定长比较，避免按字节泄露 token。 */
export function tokenMatches(provided, expected) {
  const a = createHash('sha256').update(String(provided ?? '')).digest();
  const b = createHash('sha256').update(String(expected ?? '')).digest();
  return timingSafeEqual(a, b);
}

function isJsonContentType(value) {
  return /^application\/json\b/i.test(String(value ?? '').trim());
}

/**
 * 判定一个请求能不能进 /api/。
 * @returns {{ok: true} | {ok: false, status: number, error: string}}
 */
export function guardRequest({ method = 'GET', headers = {}, port, token }) {
  if (!isLoopbackHost(headers.host)) {
    return { ok: false, status: 403, error: '只接受来自 127.0.0.1 / localhost 的请求' };
  }

  if (!isAllowedOrigin(headers.origin, port)) {
    return { ok: false, status: 403, error: 'Origin 不是本机工作台' };
  }

  const site = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return { ok: false, status: 403, error: '拒绝跨站请求' };
  }

  if (!tokenMatches(headers['x-dsh-token'], token)) {
    return { ok: false, status: 401, error: '缺少或错误的访问令牌：请从工作台页面打开，或重开工作台' };
  }

  if (!SAFE_METHODS.has(String(method).toUpperCase()) && !isJsonContentType(headers['content-type'])) {
    return { ok: false, status: 415, error: '写请求必须是 application/json' };
  }

  return { ok: true };
}

/** 把 token 注入页面，前端从 meta 里读出来带在请求头上。 */
export function injectToken(html, token) {
  const meta = `<meta name="dsh-token" content="${token}" />`;
  if (/<meta\s+name="dsh-token"/i.test(html)) return html;
  return html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}\n    ${meta}`);
}

/** 统一的安全响应头：禁止被 iframe 嵌套、禁止猜 MIME、禁止外部脚本。 */
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; media-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
