export type ReleaseNotesLocale = 'vi' | 'en';

export interface LocalizedReleaseNoteContent {
  summary: string;
  highlights: readonly string[];
}

export interface VersionedReleaseNoteEntry {
  productSlug: string;
  version: string;
  locales: Record<ReleaseNotesLocale, LocalizedReleaseNoteContent>;
}

/**
 * Temporary static, version-keyed VI/EN release notes source.
 * Decoupled behind `getTemporaryReleaseNotes()` so future canonical Changelog
 * infrastructure can replace this provider without modifying UI components.
 *
 * Strictly public-safe: describes verified product changes only; never fabricates
 * notes for unknown versions and never includes pilot/private/infrastructure details.
 */
const TEMPORARY_RELEASE_NOTES_INDEX: Readonly<Record<string, VersionedReleaseNoteEntry>> = {
  'webbios-core@1.1.0-rc.22': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.22',
    locales: {
      vi: {
        summary: 'Sắp xếp lại thanh bên gọn gàng hơn, mở ứng dụng trực tiếp từ Kho ứng dụng và thống nhất khung hiển thị chung cho mọi màn hình ứng dụng.',
        highlights: [
          'Đổi tên hiển thị trang mặc định thành Trang chủ, bỏ nút Thêm và đưa Thư viện Media lên trực tiếp trên thanh bên; Giao diện website được chuyển vào mục Cài đặt (ngay sau Tên miền) và vẫn tìm được qua ô tìm kiếm.',
          'Nhóm "Nhóm của bạn" trên thanh bên chỉ hiển thị nhân viên; thanh cuộn thanh bên nằm sát mép phải và không làm xê dịch vị trí các mục.',
          'Thẻ ứng dụng trong Kho ứng dụng có nút Vào ứng dụng (kèm nút Cập nhật khi có bản mới) và nút Cài đặt AI cho ứng dụng cung cấp AI; nút Chi tiết vẫn nằm trong menu của thẻ.',
          'Tìm kiếm toàn cục (Ctrl+K) tìm ứng dụng theo tên hiển thị dưới nhóm Ứng dụng, đồng thời vẫn khớp nhãn menu cũ.',
          'Bỏ thanh phụ phía trên màn hình ứng dụng và dùng chung một khung căn giữa rộng 1120 px ổn định cho mọi trang ứng dụng. Không thay đổi cơ sở dữ liệu hay API Core.',
        ],
      },
      en: {
        summary: 'Streamlines sidebar navigation, adds direct App launch buttons on App Store cards, and introduces one common frame for all full-page App screens.',
        highlights: [
          'Renames user-visible Timeline labels to Home, removes the More menu, and places Media Library directly in the sidebar; Website themes has moved into Settings (right after Domains) and remains searchable.',
          'Keeps "Your team" in the sidebar for staff members only, and aligns the sidebar scrollbar flush against the right edge without shifting entries.',
          'App Store cards now show Open app (alongside Update when a new version is available) and AI settings for the Workspace AI provider App; Details remains in each card menu.',
          'Global search (Ctrl+K) lists accessible Apps by display name under the Apps group while still matching existing menu labels.',
          'Removes the top sub-menu bar above App screens and wraps full-page App screens in a shared centred 1120 px frame. No Core API or database changes.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.20': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.20',
    locales: {
      vi: {
        summary: 'Mở trang chủ Timeline làm màn hình mặc định sau khi đăng nhập, gom việc cần xử lý, đang làm và đã xong từ hệ thống cùng các ứng dụng tương thích, kèm khung chat AI ngay trên trang và giữ nguyên toàn bộ màn hình Workspace và Cài đặt AI.',
        highlights: [
          'Hiển thị rõ ba nhóm Cần bạn xử lý, Đang làm và Đã xong theo từng ngày, cho phép thực hiện thao tác nhanh hoặc gửi lời nhắn ngay tại chỗ.',
          'Hỗ trợ tải thêm các ngày cũ hơn tối đa 90 ngày, giữ nguyên các ngày đã tải khi làm mới và cô lập lỗi theo từng nguồn dữ liệu.',
          'Tích hợp thanh chat AI ngay phía dưới Timeline để mở cuộc trò chuyện mới với mô hình đã chọn mà không ảnh hưởng luồng làm việc tại /workspace.',
          'Không thêm migration cơ sở dữ liệu; toàn bộ dữ liệu hiện có và cấu hình từ phiên bản trước được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Introduces the Timeline home page as the default landing screen after sign-in, organizing items into Needs you, In progress, and Done across Core and compatible Apps, with an inline AI chat bar while keeping /workspace and AI Settings intact.',
        highlights: [
          'Groups work into Needs you, In progress, and Done by day with in-place actions, feedback notes, and quick undo notices.',
          'Supports loading earlier days up to 90 days with cursor pagination, preserves loaded history on refresh, and isolates errors per source.',
          'Adds the shared AI chat bar at the bottom of the Timeline to start a fresh inline conversation with your chosen model while preserving /workspace.',
          'No database migration is added; all existing data and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.19': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.19',
    locales: {
      vi: {
        summary: 'Thiết kế lại màn hình Cài đặt AI và Mức sử dụng AI gọn gàng hơn, hỗ trợ thêm OpenAI và OpenRouter cùng Claude và Gemini, hiển thị sẵn giá mô hình từ máy chủ và không cần tự nhập giá. Cần AI Services 0.1.0-rc.7 trở lên.',
        highlights: [
          'Thêm nhà cung cấp theo 3 bước rõ ràng (chọn nhà cung cấp, dán khóa có kiểm tra sớm trước khi gửi, chọn mô hình và hạn mức chi tiêu).',
          'Hỗ trợ động cả 4 nhà cung cấp ngoài (Claude, Google Gemini, OpenAI, OpenRouter) cùng Cloudflare miễn phí có sẵn.',
          'Hiển thị rõ giá ước tính ngay dưới tên từng mô hình; loại bỏ hoàn toàn các ô nhập giá thủ công.',
          'Tách riêng màn hình Mức sử dụng AI và mục Nâng cao (AI riêng cho ứng dụng, AI dự phòng khi AI chính lỗi, cài đặt AI miễn phí).',
          'Lưu ý: Cần cập nhật AI Services lên 0.1.0-rc.7 trước khi dùng màn hình mới. Không thêm migration cơ sở dữ liệu; dữ liệu hiện có giữ nguyên.',
        ],
      },
      en: {
        summary: 'Redesigned Settings > AI and AI usage screens with guided 3-step provider setup for Claude, Google Gemini, OpenAI, and OpenRouter, server-managed model prices under every model name, and zero manual price entry. Requires AI Services 0.1.0-rc.7 or newer.',
        highlights: [
          'Streamlined 3-step Add provider flow with local key pre-checking before sending, anti-autofill key fields, and model/limit selection.',
          'Dynamic support for Claude, Google Gemini, OpenAI, and OpenRouter alongside built-in free Cloudflare Workers AI.',
          'Displays full server-managed prices directly under each model name with no price input fields anywhere.',
          'Dedicated AI usage screen and Advanced view for app-specific AI, backup AI on errors, and free AI limits.',
          'Note: Update AI Services to 0.1.0-rc.7 first to use the new screen. No database migration is added; existing data remains unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.18': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.18',
    locales: {
      vi: {
        summary: 'Hỗ trợ gắn địa chỉ công khai cho các ứng dụng ngay trong WebbiOS với màn hình xác nhận rõ ràng, kiểm tra trạng thái chuẩn bị DNS/HTTPS riêng biệt và nút khôi phục trực tiếp.',
        highlights: [
          'Ứng dụng có thể khai báo địa chỉ công khai gợi ý trong tệp cấu hình để chủ trang xác nhận và gắn ngay trong WebbiOS.',
          'Hiển thị rõ từng trạng thái: chưa cài đặt, đang tạo, đang chuẩn bị DNS/HTTPS, đang hoạt động, tên đang được sử dụng hoặc cần chú ý.',
          'Tự động nhận diện địa chỉ đã gắn sẵn trên cùng ứng dụng và từ chối ghi đè nếu tên đang được dịch vụ hoặc bản ghi DNS khác dùng.',
          'Hỗ trợ nút kiểm tra lại, đóng thao tác và bắt đầu lại ngay trên WebbiOS khi thao tác bị gián đoạn.',
          'Bổ sung bảng dữ liệu mới để lưu địa chỉ công khai của ứng dụng; các ứng dụng và dữ liệu hiện có không bị thay đổi.',
        ],
      },
      en: {
        summary: 'Set up public addresses for Apps directly inside WebbiOS with a clear Core confirmation screen, separate DNS/HTTPS preparation checks, and built-in recovery buttons.',
        highlights: [
          'Apps can declare a suggested public address in their manifest so site owners can review and attach it directly inside WebbiOS.',
          'Clear plain-language states for not set up, creating, being prepared (DNS/HTTPS), working, already in use, and needs attention.',
          'Recognizes addresses already attached to the same App without changes and refuses to overwrite names used by another Worker or DNS record.',
          'Includes check again, close, and start again recovery actions directly inside WebbiOS if an operation stops.',
          'Adds a strictly additive table for App public addresses; existing Apps and data remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.17': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.17',
    locales: {
      vi: {
        summary: 'Quản lý nhà cung cấp AI bằng khóa riêng của chủ trang, chọn mô hình theo từng mục đích có dùng thử, theo dõi hạn mức chi tiêu và đổi mô hình ngay trong khung trò chuyện. Các tính năng này cần AI Services 0.1.0-rc.5.',
        highlights: [
          'Kết nối các nhà cung cấp AI như Google Gemini và Anthropic Claude bằng khóa API riêng của chủ trang trong Cài đặt > AI.',
          'Chọn mô hình AI cho từng mục đích sử dụng và chạy thử ngay trước khi áp dụng.',
          'Thiết lập hạn mức chi tiêu và theo dõi mức sử dụng AI trực tiếp trong Cài đặt > AI.',
          'Menu chọn mô hình mới ngay trong khung trò chuyện AI Workspace.',
          'Lưu ý: Các tính năng này cần ứng dụng AI Services phiên bản 0.1.0-rc.5 trở lên. Dữ liệu hiện có của bạn không thay đổi.',
        ],
      },
      en: {
        summary: 'Connect AI providers with your own API keys, pick a model per purpose with a trial, track spending limits and usage, and switch models from the new chat menu. These features require AI Services 0.1.0-rc.5.',
        highlights: [
          'Connect AI providers including Google Gemini and Anthropic Claude using your own API keys in Settings > AI.',
          'Choose a dedicated model for each purpose and run a quick trial before saving.',
          'Set spending limits and review AI usage directly in Settings > AI.',
          'Switch models directly from the new model menu in the AI Workspace chat.',
          'Note: These features require AI Services 0.1.0-rc.5 or newer. Your existing data does not change.',
        ],
      },
    },
  },
  'ai-content@1.0.0-rc.8': {
    productSlug: 'ai-content',
    version: '1.0.0-rc.8',
    locales: {
      vi: {
        summary: 'Cải thiện hiển thị thông báo giới hạn bản nháp trên màn hình điện thoại và đồng bộ phông chữ với giao diện WebbiOS Core.',
        highlights: [
          'Điều chỉnh bố cục thông báo giới hạn 10 bản nháp để dễ đọc hơn trên màn hình nhỏ.',
          'Đồng bộ phông chữ với giao diện quản trị WebbiOS Core.',
          'Không thay đổi cơ sở dữ liệu; toàn bộ bài viết, bản nháp và lịch sử duyệt hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Improves mobile readability of the draft-limit notice and aligns typography with the WebbiOS Core dashboard font.',
        highlights: [
          'Adjusted layout and spacing of the 10-draft limit notice on narrow mobile screens.',
          'Inherited the WebbiOS Core dashboard font family across the AI Content interface.',
          'No database migration is added; all existing articles, drafts, and review history remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.16': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.16',
    locales: {
      vi: {
        summary: 'Một ứng dụng lỗi không còn chặn các phần khác, bài viết hiện ngay trong hội thoại, trang quản trị tải nhẹ hơn.',
        highlights: [
          'Khi một ứng dụng cập nhật lỗi, bạn vẫn cập nhật được WebbiOS và các ứng dụng khác.',
          'Dưới câu trả lời của AI có hộp bài viết: tên bài, trạng thái, thời gian và nút mở bài.',
          'Trang Media báo ngay khi chưa có nơi lưu ảnh.',
          'Tên vai trò ở thanh bên hiển thị đúng ngôn ngữ.',
          'Trang quản trị nhẹ hơn. Dữ liệu của bạn không thay đổi.',
        ],
      },
      en: {
        summary: 'A failed App no longer blocks the rest, articles appear right in the chat, and the Dashboard loads lighter.',
        highlights: [
          'When an App update fails, you can still update WebbiOS and other Apps.',
          'An article box under the AI answer shows the title, status, time and a button to open it.',
          'Media says right away when image storage is not set up.',
          'Role names in the sidebar follow your language.',
          'The Dashboard is smaller. Your data does not change.',
        ],
      },
    },
  },
  'ai-content@1.0.0-rc.7': {
    productSlug: 'ai-content',
    version: '1.0.0-rc.7',
    locales: {
      vi: {
        summary: 'Thêm tự động lưu bản nháp khi đang viết, quy trình duyệt bài hai chiều có ghi chú, liên kết nhanh từ khung trò chuyện AI và thông báo rõ khi đạt giới hạn bản nháp.',
        highlights: [
          'Tự động lưu bản nháp theo từng người dùng trong lúc soạn thảo và cho phép tiếp tục hoặc bỏ bản nháp khi quay lại.',
          'Bổ sung quy trình gửi duyệt và trả lại bài viết kèm ghi chú, giữ nguyên lịch sử trao đổi duyệt bài.',
          'Ghi nhận liên kết giữa bài viết đã lưu và câu trả lời gốc trong khung trò chuyện AI.',
          'Bổ sung một tệp nâng cấp cơ sở dữ liệu chỉ thêm bảng mới; toàn bộ bài viết, phiên bản và cài đặt hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Adds automatic draft saving while writing, two-way editorial review with notes, source links back to AI Workspace answers, and clearer draft-limit guidance.',
        highlights: [
          'Automatically saves per-user drafts while editing and lets you continue or discard unsaved copies when returning.',
          'Adds two-way review submission and return-with-notes workflow with an append-only review log.',
          'Records source links between saved articles and the originating AI Workspace answer.',
          'Applies one strictly additive database migration; existing articles, revisions, and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.15': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.15',
    locales: {
      vi: {
        summary: 'Chống màn hình trắng sau khi cập nhật, tự động kiểm tra tệp giao diện mới trước khi tải lại và cải thiện hiển thị bảng cùng thẻ nội dung đã lưu trong khung trò chuyện AI.',
        highlights: [
          'Ngăn màn hình trắng khi trình duyệt hoặc bộ nhớ đệm giữ tệp cũ sau cập nhật, kèm thông báo rõ ràng và nút tải lại an toàn.',
          'Màn hình cập nhật kiểm tra trực tiếp phiên bản giao diện mới, thông báo khi bản cập nhật đã xong và tự tải lại ngay khi các tệp sẵn sàng.',
          'Cải thiện khung trò chuyện AI: bảng nhiều cột có thể cuộn ngang gọn gàng, chặn liên kết không an toàn và hiển thị thẻ mở nhanh mục đã lưu trong ứng dụng.',
          'Không thay đổi cấu trúc cơ sở dữ liệu; toàn bộ dữ liệu và cài đặt hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Prevents blank screens after updates, verifies new interface files before reloading, and improves tables and saved-item cards in AI Workspace chat.',
        highlights: [
          'Prevents blank screens when cached files go stale after an update, showing a clear message and safe reload action.',
          'The update screen checks the new interface files directly, shows when the update is complete, and reloads automatically once files are ready.',
          'Improved AI Workspace chat with horizontally scrollable tables, unsafe link blocking, and localized cards linking directly to saved items in Apps.',
          'No database migration is added; existing data and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.14': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.14',
    locales: {
      vi: {
        summary: 'Hoàn thiện các màn hình quản trị mới, kiểm tra quyền chặt chẽ hơn, nâng cấp phông chữ và cải thiện độ ổn định khi cập nhật.',
        highlights: [
          'Làm mới đồng bộ các trang Tài khoản, Vai trò & Quyền hạn, Khóa API, Nhật ký hoạt động, Tên miền, Kết nối Cloudflare, Thư viện tệp và Giao diện website ở cả chế độ sáng và tối.',
          'Áp dụng phông chữ Hanken Grotesk tự lưu trữ hỗ trợ tiếng Việt mượt mà cùng bộ điều khiển gọn gàng hơn trên máy tính và dễ chạm trên điện thoại.',
          'Kiểm tra quyền chặt chẽ hơn khi quản lý tài khoản, vai trò và khóa API; tìm kiếm tên tiếng Việt chính xác hơn và ghi nhận đầy đủ hoạt động vào nhật ký.',
          'Cải thiện xử lý khi quá trình chuẩn bị cập nhật bị gián đoạn và hiển thị rõ ràng thời điểm thử lại khi chạm giới hạn cập nhật trong ngày.',
          'Không thay đổi cấu trúc cơ sở dữ liệu; toàn bộ dữ liệu và cài đặt hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Completed the refreshed admin screens, added stricter permission checks, updated typography and controls, and improved update reliability.',
        highlights: [
          'Refreshed Users, Roles & Permissions, API Keys, Audit Log, Domains, Cloudflare Connection, Media Library, and Website Themes across light and dark modes.',
          'Switched to self-hosted Hanken Grotesk typography with unified icon styling and compact desktop controls while preserving touch-friendly sizing on mobile.',
          'Added stricter permission checks across user, role, and API key management, improved Vietnamese name search, and recorded API key and settings actions in the audit log.',
          'Improved recovery from interrupted updater preparation and added clearer guidance when the daily update limit is reached.',
          'No database migration is added; existing data and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.13': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.13',
    locales: {
      vi: {
        summary: 'Làm mới giao diện quản trị, trang Cài đặt, Cập nhật, Cửa hàng ứng dụng, thêm màn hình Khôi phục và tự động nâng cấp Executor.',
        highlights: [
          'Giao diện mới gọn gàng và đồng nhất hơn trên toàn bộ không gian quản trị.',
          'Trang Cài đặt được sắp xếp lại rõ ràng, giúp tìm và điều chỉnh cấu hình nhanh hơn.',
          'Trang Cập nhật và Cửa hàng ứng dụng được cải tiến, hiển thị trạng thái, tiến trình và thao tác quản lý ứng dụng trực quan hơn.',
          'Bổ sung màn hình Khôi phục giúp kiểm tra và hoàn tất cập nhật an toàn khi quá trình cập nhật bị gián đoạn.',
          'Tự động nâng cấp Executor trước khi cập nhật hệ thống khi phiên bản mới yêu cầu, không cần thao tác thủ công.',
          'Không thay đổi cấu trúc cơ sở dữ liệu; dữ liệu và cài đặt hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Refreshed the admin interface, Settings, Updates page, and App Store, added a Recovery screen, and enabled automatic Executor upgrades.',
        highlights: [
          'New, cleaner admin interface with more consistent layout and navigation across pages.',
          'Reorganized Settings so common workspace and system options are easier to find and manage.',
          'Improved Updates page and App Store with clearer status, progress, and app management controls.',
          'Added a Recovery screen to inspect interrupted updates and finish them safely.',
          'Automatically upgrades the Executor when a system update requires a newer version, with no manual steps.',
          'No database migration is added; existing data and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.12': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.12',
    locales: {
      vi: {
        summary: 'Bổ sung nút chuyển nội dung phản hồi AI sang ứng dụng trong khung mở cạnh cuộc trò chuyện.',
        highlights: [
          'Nút "Đưa vào ứng dụng" trên phản hồi trợ lý giúp chuyển nhanh nội dung sang các ứng dụng đã cài đặt, đang hoạt động và có quyền phù hợp.',
          'Mở ứng dụng trong khung cạnh cuộc trò chuyện để xem lại và chỉnh sửa mà không làm gián đoạn hội thoại.',
          'Hiển thị cảnh báo thay đổi chưa lưu khi đóng khung, chuyển hội thoại hoặc gửi phản hồi khác, đồng thời áp dụng giới hạn độ dài văn bản rõ ràng trước khi chuyển.',
          'Không bổ sung migration cơ sở dữ liệu; toàn bộ dữ liệu và cấu hình hiện có được giữ nguyên.',
        ],
      },
      en: {
        summary: 'Added a "Send to App" button on AI replies with a side-by-side App pane in the Workspace.',
        highlights: [
          'The "Send to App" button sends assistant reply text to installed, active, and authorized Apps that support text handoff.',
          'Opens the App in a pane beside the chat so you can review and edit content without losing your conversation.',
          'Shows an unsaved-changes warning before closing the pane, switching conversations, or replacing edits, and enforces a clear text length limit.',
          'No database migration is added; existing data and settings remain unchanged.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.10': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.10',
    locales: {
      vi: {
        summary: 'Bổ sung giao diện phục hồi vòng đời ứng dụng do Chủ sở hữu kiểm soát với bằng chứng kỹ thuật đã xác minh.',
        highlights: [
          'Phân biệt rõ ràng giữa xác minh lại trạng thái (Xác minh & Kích hoạt) và kết thúc có kiểm soát tác vụ lỗi không thể phục hồi để cài đặt phiên bản thay thế.',
          'Bắt buộc có bằng chứng kỹ thuật từ biên nhận đã ký của Executor hoặc hàng rào ngắt của Core trước khi cho phép đóng tác vụ lỗi.',
          'Bảo toàn toàn bộ dữ liệu D1, Worker, tên miền và lịch sử migration; không thay đổi lược đồ cơ sở dữ liệu Core.',
        ],
      },
      en: {
        summary: 'Added Owner-controlled App Lifecycle Recovery UI gated on verified stopped-executor technical proof.',
        highlights: [
          'Separates read-only readiness verification (Verify & Activate) from controlled closure of unrecoverable failed operations to allow replacement releases.',
          'Requires cryptographically signed Executor receipt or Core interruption fence proof before permitting recovery closure; a checkbox alone is never sufficient.',
          'Preserves existing D1 databases, Workers, custom domains, and migrations with zero Core database schema changes.',
        ],
      },
    },
  },
  'webbios-core@1.1.0-rc.9': {
    productSlug: 'webbios-core',
    version: '1.1.0-rc.9',
    locales: {
      vi: {
        summary: 'Bổ sung hỗ trợ tiêu đề điều kiện If-Match/ETag qua Core Gateway và cầu nối chọn Media an toàn cho ứng dụng MFE.',
        highlights: [
          'Chuyển tiếp tiêu đề If-Match và công bố ETag qua CORS và Core Gateway nhằm hỗ trợ kiểm soát đồng thời lạc quan (HTTP 412) cho các ứng dụng độc lập.',
          'Bổ sung MfeHostBridgeV1.openMediaPicker() tương thích ngược, tái sử dụng Core MediaManager với kiểm tra quyền nghiêm ngặt và chặn tệp riêng tư theo mặc định.',
          'Không thay đổi lược đồ cơ sở dữ liệu và giữ nguyên tính tương thích với các ứng dụng đã cài đặt.',
        ],
      },
      en: {
        summary: 'Added conditional If-Match/ETag transport support in Core Gateway and a fail-closed Core Media picker bridge for first-party MFEs.',
        highlights: [
          'Forwarded RFC 9110 If-Match across permitted CORS requests and outbound App Gateway transport, exposing ETag for optimistic concurrency (HTTP 412).',
          'Added backwards-compatible MfeHostBridgeV1.openMediaPicker() reusing Core MediaManager with fail-closed permission checks and private-asset blocking by default.',
          'Zero database schema changes; fully backwards-compatible with existing installed applications.',
        ],
      },
    },
  },
  'webbios-core@1.0.0-rc.3': {
    productSlug: 'webbios-core',
    version: '1.0.0-rc.3',
    locales: {
      vi: {
        summary: 'Đơn giản hóa trải nghiệm Cập nhật hệ thống và Quản lý ứng dụng với thao tác 1 chạm và đa ngôn ngữ VI/EN.',
        highlights: [
          'Gọn hóa trang Cập nhật hệ thống và Quản lý ứng dụng, ẩn thông số kỹ thuật vào mục Chẩn đoán đóng mở.',
          'Hỗ trợ cập nhật/cài đặt 1 chạm trên đúng quy trình kế hoạch có chữ ký và xác nhận rõ ràng cho thao tác rủi ro cao.',
          'Bổ sung thanh tiến trình thực theo trạng thái máy chủ, tự khôi phục khi tải lại trang và lịch sử cập nhật dễ đọc.',
          'Bản địa hóa đầy đủ giao diện vòng đời sang Tiếng Việt và Tiếng Anh cùng ghi chú phát hành theo phiên bản.',
        ],
      },
      en: {
        summary: 'Streamlined System Updates and App Manager experience with one-click lifecycle actions and full VI/EN localization.',
        highlights: [
          'Simplified System Updates, Installed Apps, and App Store layouts with collapsible technical diagnostics.',
          'Added one-click install and update flow over existing signed plans while keeping explicit confirmation for high-risk actions.',
          'Added backend-driven real progress indicators with reload continuity and a readable Operation Journal.',
          'Localized lifecycle UI labels, statuses, dates, and version-specific release notes in Vietnamese and English.',
        ],
      },
    },
  },
  'webbios-core@1.0.0-rc.2': {
    productSlug: 'webbios-core',
    version: '1.0.0-rc.2',
    locales: {
      vi: {
        summary: 'Bổ sung khởi tạo menu hệ thống tiêu chuẩn cho bảng điều khiển quản trị.',
        highlights: [
          'Tự động bổ sung bộ 24 mục menu hệ thống chuẩn cho tài khoản chủ sở hữu khi chưa khởi tạo.',
          'Bảo toàn toàn bộ dữ liệu người dùng, phân quyền, cài đặt và ứng dụng đã cài đặt.',
        ],
      },
      en: {
        summary: 'Added standard system menu bootstrapping for the admin dashboard.',
        highlights: [
          'Safely bootstraps the 24 standard system navigation items for authorized owner sessions when uninitialized.',
          'Preserves existing users, roles, settings, and installed application data.',
        ],
      },
    },
  },
  'crm@1.0.0-rc.3': {
    productSlug: 'crm',
    version: '1.0.0-rc.3',
    locales: {
      vi: {
        summary: 'Cập nhật siêu dữ liệu phát hành phiên bản 1.0.0-rc.3 tương thích với quy trình cập nhật mới.',
        highlights: [
          'Đồng bộ phiên bản và siêu dữ liệu gói ứng dụng WebbiOS AI CRM lên 1.0.0-rc.3.',
          'Giữ nguyên lược đồ cơ sở dữ liệu, quyền truy cập và toàn bộ dữ liệu khách hàng hiện có.',
        ],
      },
      en: {
        summary: 'Release metadata update to 1.0.0-rc.3 aligned with the streamlined lifecycle flow.',
        highlights: [
          'Updated WebbiOS AI CRM package version and release metadata to 1.0.0-rc.3.',
          'Preserves existing database schema, permissions, and customer data without migration changes.',
        ],
      },
    },
  },
  'crm@1.0.0-rc.2': {
    productSlug: 'crm',
    version: '1.0.0-rc.2',
    locales: {
      vi: {
        summary: 'Cập nhật nhận diện tên hiển thị WebbiOS AI CRM và siêu dữ liệu phiên bản 1.0.0-rc.2.',
        highlights: [
          'Chuẩn hóa tên hiển thị ứng dụng thành WebbiOS AI CRM.',
          'Bảo toàn toàn bộ dữ liệu và cấu trúc cơ sở dữ liệu hiện có.',
        ],
      },
      en: {
        summary: 'Updated display identity to WebbiOS AI CRM and version metadata to 1.0.0-rc.2.',
        highlights: [
          'Standardized application display name to WebbiOS AI CRM.',
          'Preserved all existing customer records and database schema.',
        ],
      },
    },
  },
};

export function normalizeReleaseNotesLocale(rawLocale: string | undefined): ReleaseNotesLocale {
  return (rawLocale || 'vi').toLowerCase().startsWith('vi') ? 'vi' : 'en';
}

export function getTemporaryReleaseNotes(
  productSlug: string,
  version: string | null | undefined,
  locale: string | undefined
): { productSlug: string; version: string; summary: string; highlights: readonly string[] } | null {
  const cleanSlug = (productSlug || '').trim().toLowerCase();
  const cleanVer = (version || '').trim();
  if (!cleanSlug || !cleanVer) return null;

  const key = `${cleanSlug}@${cleanVer}`;
  const entry = TEMPORARY_RELEASE_NOTES_INDEX[key];
  if (!entry) return null;

  const lang = normalizeReleaseNotesLocale(locale);
  const content = entry.locales[lang];
  return {
    productSlug: entry.productSlug,
    version: entry.version,
    summary: content.summary,
    highlights: content.highlights,
  };
}
