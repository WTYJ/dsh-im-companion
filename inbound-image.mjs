import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

const DSH_IM_FILES_RE = /<dsh_im_files>\s*([\s\S]*?)\s*<\/dsh_im_files>/g;

const EXT_TO_FORMAT = Object.freeze({
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.jpe': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
});

const FORMAT_LABELS = Object.freeze({
  png: { label: 'PNG', ext: '.png' },
  jpeg: { label: 'JPEG', ext: '.jpg' },
  gif: { label: 'GIF', ext: '.gif' },
  webp: { label: 'WebP', ext: '.webp' },
});

/**
 * Sniff image format from the first 12 header bytes.
 * Returns `'png' | 'jpeg' | 'gif' | 'webp' | null`.
 */
export function detectImageFormatFromBytes(buf) {
  if (!buf || buf.length < 4) return null;
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  if (
    buf.length >= 6
    && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return 'gif';
  }
  if (
    buf.length >= 12
    && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

function readHeaderBytesSafe(workspaceDir, relPath) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return null;
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const normalized = relPath.trim().replaceAll('\\', '/');
  if (
    !normalized.startsWith('.dsh-im/inbound/')
    || isAbsolute(normalized)
    || normalized.split('/').includes('..')
    || /[\u0000-\u001f\u007f]/u.test(normalized)
  ) {
    return null;
  }
  try {
    if (!lstatSync(workspaceDir).isDirectory()) return null;
    const root = realpathSync(workspaceDir);
    const inboundRoot = resolve(root, '.dsh-im', 'inbound');
    if (!lstatSync(inboundRoot).isDirectory()) return null;
    const realInboundRoot = realpathSync(inboundRoot);
    const inboundRel = relative(root, realInboundRoot);
    if (!inboundRel || inboundRel === '..' || inboundRel.startsWith(`..${sep}`) || isAbsolute(inboundRel)) return null;

    const candidate = resolve(root, normalized);
    const relToInbound = relative(realInboundRoot, candidate);
    if (!relToInbound || relToInbound === '..' || relToInbound.startsWith(`..${sep}`) || isAbsolute(relToInbound)) return null;

    const named = lstatSync(candidate);
    if (!named.isFile()) return null;
    const realCandidate = realpathSync(candidate);
    const realRel = relative(realInboundRoot, realCandidate);
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;

    const fd = openSync(realCandidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return null;
      const buf = Buffer.alloc(16);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function extractInboundFilePaths(text) {
  if (typeof text !== 'string' || !text.includes('<dsh_im_files>')) return [];
  const paths = [];
  const seen = new Set();
  for (const match of text.matchAll(DSH_IM_FILES_RE)) {
    const rawJson = String(match[1] ?? '').trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const files = Array.isArray(parsed?.files) ? parsed.files : [];
      for (const entry of files) {
        const p = typeof entry?.path === 'string' ? entry.path.trim().replaceAll('\\', '/') : '';
        if (!p || !p.startsWith('.dsh-im/inbound/') || seen.has(p)) continue;
        seen.add(p);
        paths.push(p);
      }
    } catch {
      // Ignore malformed JSON blocks cleanly.
    }
  }
  return paths;
}

/**
 * Inspect inbound image files referenced in the current user message's
 * `<dsh_im_files>` block and return a targeted prevention hint ONLY when a
 * file's extension disagrees with its actual magic bytes (e.g. QQ saving JPEG
 * bytes with a `.png` extension, which causes DSH `read_image` to throw).
 */
export function buildInboundImageFormatHint(workspaceDir, latestUserText) {
  const paths = extractInboundFilePaths(latestUserText);
  if (paths.length === 0) return null;

  const mismatches = [];
  for (const relPath of paths) {
    const ext = extname(relPath).toLowerCase();
    const declaredFormat = EXT_TO_FORMAT[ext] ?? null;
    if (!declaredFormat) continue;
    const header = readHeaderBytesSafe(workspaceDir, relPath);
    if (!header) continue;
    const actualFormat = detectImageFormatFromBytes(header);
    if (!actualFormat || actualFormat === declaredFormat) continue;
    const meta = FORMAT_LABELS[actualFormat];
    mismatches.push({
      path: relPath,
      ext,
      actualLabel: meta?.label ?? actualFormat.toUpperCase(),
    });
  }

  if (mismatches.length === 0) return null;
  const details = mismatches
    .map((m) => `「${m.path}」（后缀为 ${m.ext}，实际字节为 ${m.actualLabel}）`)
    .join('、');
  return `【入站图片格式防错提示】检测到本轮入站图片存在扩展名与真实格式不匹配：${details}。严禁直接对这些误标后缀的 .dsh-im/inbound/ 路径调用 read_image（会触发格式校验报错并在聊天框显示工具失败）；请直接依据消息内嵌的图片内容回复，若确需看高清细节，请改读系统提示中提供的无后缀归一化附件路径。`;
}
