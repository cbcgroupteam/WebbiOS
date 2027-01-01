/**
 * Deterministic rule-based detector for explicit chat picture creation requests
 * in Vietnamese and English (Unicode-aware, NFC-normalized).
 *
 * Security / Governance invariant:
 * - Purely local, fixed regex rules (no AI tool-calling).
 * - Excludes questions, negations, tutorials, analytical/editorial requests ABOUT images,
 *   and unrelated phrases like "tạo hình thức thanh toán" or "thiết kế hình học là gì".
 */

const NEGATIVE_EXCLUSION_PATTERNS: readonly RegExp[] = [
  // Negations in VI & EN ("đừng tạo ảnh", "không tạo ảnh", "do not create an image", "don't draw")
  /(?<!\p{L})(?:đừng|không|chớ|khoan)\s+(?:tạo|vẽ|thiết\s+kế|làm|sinh)\s*(?:ảnh|hình|poster|banner|logo)/iu,
  /(?<!\p{L})(?:vì\s+sao|tại\s+sao|sao)\s+.*?(?:không|chưa)\s+(?:tạo|vẽ|thiết\s+kế)\s*(?:ảnh|hình)/iu,
  /(?<!\p{L})(?:do\s+not|don['’]t|never|stop|cannot|can['’]t|why\s+can['’]t)\s+(?:create|generate|draw|design|make)\s+(?:an?\s+)?(?:image|picture|photo|illustration|graphic)/iu,

  // Questions / definitions / tutorials / lists of mistakes ("hướng dẫn tạo ảnh", "5 lỗi khi tạo ảnh", "là gì", "cách thiết kế ảnh")
  // Note (C2): "lỗi khi tạo ảnh" excludes only when it is the topic/start ("lỗi khi tạo ảnh", "Viết bài: 5 lỗi khi tạo ảnh"),
  // NOT when creating a cover/picture FOR an article about it ("tạo ảnh bìa cho bài viết về lỗi khi tạo ảnh").
  /(?<!\p{L})(?:hướng\s+dẫn|cách|làm\s+sao|làm\s+thế\s+nào|kinh\s+nghiệm|mẹo|nguyên\s+tắc)\s+(?:để\s+)?(?:thiết\s+kế|tạo|vẽ|chụp|chỉnh\s+sửa)\s*(?:ảnh|hình|logo|poster|banner)/iu,
  /^\s*(?:(?:\d+\s+)?(?:lỗi|sai\s+lầm)|(?:viết\s+bài|soạn\s+bài|bài\s+viết|chủ\s+đề|nội\s+dung)\b.*?(?:lỗi|sai\s+lầm))\s+khi\s+(?:để\s+)?(?:thiết\s+kế|tạo|vẽ|chụp|chỉnh\s+sửa)\s*(?:ảnh|hình|logo|poster|banner)/iu,
  /(?<!\p{L})(?:là\s+gì|nghĩa\s+là\s+gì)(?!\p{L})/iu,

  // Unrelated Vietnamese compound phrases ("hình thức", "hình học", "hình phạt", "hình sự")
  /(?<!\p{L})(?:hình\s+(?:thức|học|phạt|sự|thành|dung|như|vuông\s+là|tròn\s+là))(?!\p{L})/iu,

  // Vietnamese exclusions: analyzing, describing, comparing, writing articles/content ABOUT images/design/logo
  /(?<!\p{L})(?:phân\s+tích|mô\s+tả|giải\s+thích|so\s+sánh|đánh\s+giá|nhận\s+xét|kiểm\s+tra|đọc|dịch|tóm\s+tắt)\s+(?:ảnh|hình|bức\s+ảnh|tấm\s+ảnh|hình\s+ảnh)(?!\p{L})/iu,
  /^\s*(?:viết\s+bài|soạn\s+bài|lập\s+dàn\s+ý|tư\s+vấn|chia\s+sẻ|bài\s+viết|nội\s+dung)\s*(?::|về|giới\s+thiệu|cho\s+chủ\s+đề|chủ\s+đề)\s*.*?(?:thiết\s+kế|tạo|vẽ)\s*(?:ảnh|hình|đồ\s+họa|poster|banner|logo)/iu,

  // English exclusions: analyzing, explaining, writing articles or outlines (only when outline/script/slides is the artifact being made)
  /(?<!\p{L})(?:analy[sz]e|describe|explain|compare|review|inspect|read|transcribe|summarize)\s+(?:this|the|that|my|an?)?\s*(?:image|picture|photo|illustration|graphic)(?!\p{L})/iu,
  /(?<!\p{L})(?:write\s+an?\s+(?:article|blog|post|essay|guide)|how\s+to|tips\s+(?:for|on)|guide\s+to)\s+.*?(?:image|picture|photo|graphic|design)(?!\p{L})/iu,
  /(?<!\p{L})(?:create|generate|make|write|draft|design)\s+(?:me\s+)?(?:an?|a\s+new|my)?\s*(?:(?:poster|banner|image|picture|photo|video|blog|article|presentation)\s+)*(?:outline|agenda|script|slide\s+deck|slides)(?!\p{L})/iu,
  /(?<!\p{L})about\s+(?:image|picture|photo|graphic)\s+(?:design|creation|generation|editing)(?!\p{L})/iu,
];

const POSITIVE_REQUEST_PATTERNS: readonly RegExp[] = [
  // Vietnamese direct creation imperatives (handles "giúp anh", "cho mình", "cái ảnh bìa", "ảnh đại diện", etc.)
  /(?<!\p{L})(?:tạo|vẽ|thiết\s+kế|làm|sinh)\s+(?:(?:giúp|hộ|cho)\s+(?:tôi|mình|anh|chị|em)\s+)?(?:một|1|vài|cái|tấm|bức)?\s*(?:ảnh\s+đại\s+diện|ảnh\s+bìa|ảnh\s+minh\s+họa|hình\s+đại\s+diện|hình\s+bìa|hình\s+minh\s+họa|hình\s+ảnh|bức\s+ảnh|tấm\s+ảnh|ảnh|hình|poster|banner|thumbnail|logo)(?!\p{L})/iu,
  /(?<!\p{L})(?:vẽ|minh\s+họa)\s+(?:(?:giúp|hộ|cho)\s+(?:tôi|mình|anh|chị|em)\s+)?(?:một|1|con|cái|người|cảnh|bức)\s+\p{L}+/iu,

  // English direct creation imperatives (including "Design a featured image...", "draw a cat")
  /(?<!\p{L})(?:create|generate|draw|design|make|render|illustrate)\s+(?:me\s+)?(?:an?|a\s+new|some)?\s*(?:featured\s+image|cover\s+image|hero\s+image|image|picture|photo|illustration|artwork|thumbnail|banner|poster|graphic)(?!\p{L})/iu,
  /(?<!\p{L})draw\s+(?:me\s+)?(?:an?|the)\s+\p{L}+/iu,
];

export function matchesChatImageIntent(input: string): boolean {
  const text = input.normalize('NFC').trim();
  if (!text || text.length > 1500) return false;

  for (const neg of NEGATIVE_EXCLUSION_PATTERNS) {
    if (neg.test(text)) return false;
  }

  for (const pos of POSITIVE_REQUEST_PATTERNS) {
    if (pos.test(text)) return true;
  }

  return false;
}
