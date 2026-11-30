/**
 * 密钥脱敏。
 *
 * 日志会被工作台原样展示（`/api/logs` → 浏览器 → 截图 → 提 issue），
 * 只要有一处把 settings 整个打印出来，API Key 就跟着出去了。
 * 这里做两件事：
 *   1. 结构化脱敏：按字段名识别密钥，只保留头尾各几位；
 *   2. 文本脱敏：兜底擦掉 `sk-...`、`Bearer ...`、`"apiKey":"..."` 这类痕迹。
 */

/** 字段名命中就算密钥（大小写不敏感）。 */
const SECRET_NAME = /(api[-_]?key|apikey|secret|token|password|passwd|pwd|credential)/i;

/** 常见密钥形态：OpenAI/DeepSeek 的 sk-、Bearer 头、JSON 里的键值对。 */
const TEXT_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /("(?:apiKey|api_key|appSecret|app_secret|secret|token|password)"\s*:\s*")[^"]*(")/gi,
  /\b([A-Za-z0-9_-]*(?:secret|token|apikey)[A-Za-z0-9_-]*\s*[=:]\s*)([A-Za-z0-9._~+/=-]{16,})/gi,
];

/** 保留头 3 尾 2，其余打码；太短就直接全遮。 */
export function maskSecret(value) {
  const text = String(value ?? '');
  if (text.length === 0) return '';
  if (text.length <= 8) return '***';
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

/**
 * 结构化脱敏：字段名像密钥且值是字符串，就打码。
 * 不改变原对象，返回新对象，避免调用方把打码值又存回去。
 */
export function redactSettings(value, depth = 0) {
  if (depth > 8) return '[层级过深]';
  if (Array.isArray(value)) return value.map((item) => redactSettings(item, depth + 1));
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_NAME.test(key) && typeof item === 'string' && item.trim()) {
        output[key] = maskSecret(item);
      } else {
        output[key] = redactSettings(item, depth + 1);
      }
    }
    return output;
  }
  return value;
}

/** 文本兜底脱敏，用于日志行。 */
export function redactText(text) {
  let output = String(text ?? '');
  output = output.replace(TEXT_PATTERNS[0], (match) => `${match.slice(0, 3)}***`);
  output = output.replace(TEXT_PATTERNS[1], (_match, prefix) => `${prefix}***`);
  output = output.replace(TEXT_PATTERNS[2], 'Bearer ***');
  output = output.replace(TEXT_PATTERNS[3], (_match, prefix, suffix) => `${prefix}***${suffix}`);
  output = output.replace(TEXT_PATTERNS[4], (_match, prefix) => `${prefix}***`);
  return output;
}
