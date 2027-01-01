/**
 * Deterministic rule-based detector for explicit chat picture creation requests
 * in Vietnamese and English.
 *
 * Security / Governance invariant:
 * - Purely local, fixed regex rules (no AI tool-calling).
 * - Excludes analytical, informational, or editorial requests ABOUT images
 *   (e.g. "phân tích ảnh này", "viết bài về thiết kế ảnh", "analyze this image").
 */

const NEGATIVE_EXCLUSION_PATTERNS: readonly RegExp[] = [
  // Vietnamese exclusions: analyzing, describing, comparing, writing articles ABOUT images/design
  /\b(phân tích|mô tả|giải thích|so sánh|đánh giá|nhận xét|kiểm tra|đọc|dịch|tóm tắt)\s+(ảnh|hình|bức ảnh|tấm ảnh|hình ảnh)\b/i,
  /\b(viết bài|soạn bài|lập dàn ý|tư vấn|hướng dẫn|chia sẻ|bài viết|nội dung)\s+(về|cho chủ đề|chủ đề)\s+.*?(thiết kế|tạo|vẽ)\s*(ảnh|hình|đồ họa|poster|banner)\b/i,
  /\b(cách|làm sao|làm thế nào|kinh nghiệm|mẹo|nguyên tắc)\s+(để\s+)?(thiết kế|tạo|vẽ|chụp|chỉnh sửa)\s*(ảnh|hình)\b/i,
  // English exclusions: analyzing, explaining, writing articles about image design/creation
  /\b(analy[sz]e|describe|explain|compare|review|inspect|read|transcribe|summarize)\s+(this|the|that|my|an?)?\s*(image|picture|photo|illustration|graphic)\b/i,
  /\b(write\s+an?\s+(article|blog|post|essay|guide)|how\s+to|tips\s+(for|on)|guide\s+to)\s+.*?(image|picture|photo|graphic|design)\b/i,
  /\babout\s+(image|picture|photo|graphic)\s+(design|creation|generation|editing)\b/i,
];

const POSITIVE_REQUEST_PATTERNS: readonly RegExp[] = [
  // Vietnamese direct creation imperatives
  /(?:^|[\s,.;:!?])(tạo|vẽ|thiết kế|làm|sinh)\s+(?:cho\s+(?:tôi|mình|anh|chị|em)\s+)?(?:một\s+|1\s+|vài\s+)?(ảnh|hình|bức ảnh|tấm ảnh|hình ảnh|ảnh bìa|ảnh đại diện|ảnh minh họa|hình minh họa|poster|banner|thumbnail|logo)\b/i,
  /(?:^|[\s,.;:!?])(minh họa|vẽ minh họa)\s+(?:bằng\s+)?(ảnh|hình|cho|một)\b/i,
  // English direct creation imperatives
  /\b(create|generate|draw|design|make|render|illustrate)\s+(?:me\s+)?(?:an?|a\s+new|some)?\s*(image|picture|photo|illustration|artwork|cover\s+image|thumbnail|banner|poster|graphic)\b/i,
];

export function matchesChatImageIntent(input: string): boolean {
  const text = input.trim();
  if (!text || text.length > 1500) return false;

  for (const neg of NEGATIVE_EXCLUSION_PATTERNS) {
    if (neg.test(text)) return false;
  }

  for (const pos of POSITIVE_REQUEST_PATTERNS) {
    if (pos.test(text)) return true;
  }

  return false;
}
