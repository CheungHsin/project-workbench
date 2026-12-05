const validPort = (value) => {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
};

/** 从本轮日志或错误文本识别端口冲突，优先采用末尾明确指出的合法端口。 */
export function findPortConflict(text) {
  const source = String(text || '')
    .slice(-128 * 1024)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  const candidates = [];
  const patterns = [
    /\bport\s*[:：#]?\s*(\d{1,5})\b\s*(?:(?:was|is)\s+)?(?:already\s+)?in\s+use\b/gi,
    /端口\s*[:：]?\s*(\d{1,5})\s*(?:(?:已|已经)\s*)?(?:被\s*)?占用/g,
    /(?:EADDRINUSE|address\s+already\s+in\s+use)[^\r\n]{0,180}?(?:\[[\da-f:.%]+\]|(?:\d{1,3}\.){3}\d{1,3}|localhost|\*|::):(\d{1,5})\b/gi,
    /\bEADDRINUSE\b[\s\S]{0,240}?\bport\s*:\s*(\d{1,5})\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const port = validPort(match[1]);
      if (port) candidates.push({ port, index: match.index });
    }
  }
  if (candidates.length) {
    candidates.sort((left, right) => right.index - left.index);
    return { port: candidates[0].port };
  }
  return /\bEADDRINUSE\b|address\s+already\s+in\s+use|\bport\s*[:：#]?\s*\d+\s*(?:(?:was|is)\s+)?(?:already\s+)?in\s+use\b|端口\s*(?:[:：]?\s*\d+\s*)?(?:(?:已|已经)\s*)?(?:被\s*)?占用/i.test(
    source,
  )
    ? { port: null }
    : null;
}
