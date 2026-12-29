export const desktopReleaseNotes = [
  {
    version: '0.3.10',
    changes: [
      { title: '修复 Windows 空格预览窗最大化与拉伸时 PDF/文档不随窗口放大的问题', description: '补齐预览根容器宽度自适应并默认启用 PDF 适宽缩放（FitH），最大化或拉宽预览窗时 PDF、图片、Word 与 Excel 内容将完整铺满窗口；同时放开正文与表格单元格的文字选中复制。' },
    ],
  },
  {
    version: '0.3.9',
    changes: [
      { title: 'Windows 空格预览扩展支持 PDF、图片、Word 与 Excel', description: '在资源管理器或桌面选中图片（PNG/JPG/WebP/GIF/BMP/SVG）、PDF、Word（.docx）和 Excel（.xlsx/.xls/.ods/.csv）按空格即可离线快速预览；支持图片适应窗口/原始尺寸切换、PDF 内置阅读、Excel 多工作表切换与行列截断保护，旧版 .doc 自动提示一键用默认应用打开，并在预览窗内（含 PDF 视图）始终支持按空格或 Esc 关闭。' },
    ],
  },
  {
    version: '0.3.8',
    changes: [
      { title: 'Windows 资源管理器支持空格预览 Markdown', description: '保持 Memos Desktop 运行时，在 Windows 资源管理器（兼容 Win11 多标签页）或桌面选中 .md 文件按空格，即可弹出与 Memo 一致的阅读预览窗，再按空格或 Esc 关闭；可在「设置 → 通用 → 文件预览」中关闭或切换为 Alt + Space 避免与 QuickLook / PowerToys 冲突。' },
      { title: 'macOS 访达支持 Markdown 快速查看', description: '启用 Memos Markdown Preview 后，在访达选中 .md 文件按空格，即可按 Memo 的排版查看正文、表格、代码块和任务清单。' },
    ],
  },
  {
    version: '0.3.7',
    changes: [
      { title: '左侧文件夹栏新增按日期筛选与设置开关', description: '在左侧文件夹栏底部新增单行日期筛选栏（今天、近 7 天与日历选日期图标），支持与文件夹叠加筛选并自动跟随当前排序字段（创建时间 / 修改时间）；可在「设置 → 通用 → 阅读与编辑」中随时开启或关闭「文件夹日期筛选」。' },
    ],
  },
  {
    version: '0.3.6',
    changes: [
      { title: '支持宽屏阅读、自适应留白与表格宽屏查看', description: '阅读区左右留白随窗口宽度自适应，并在右上角工具菜单新增「宽屏阅读」开关（同时放宽专注模式宽度并记住本机偏好）；预览表格新增列宽防挤压保护与右上角「宽屏查看表格」弹窗，在弹窗内同样支持选中右键高亮与复制。' },
    ],
  },
  {
    version: '0.3.5',
    changes: [
      { title: '预览模式支持选中句子右键高亮', description: '在主阅读区预览/分屏、右侧并排侧栏以及引用快速预览抽屉中，选中正文文字后点击右键即可快速高亮或取消高亮（直接写回 Markdown 的 ==高亮== 语法，自动按段落分段处理并跳过标题与代码块）；右键点击已有高亮也可直接取消高亮或复制内容。' },
    ],
  },
  {
    version: '0.3.4',
    changes: [
      { title: '新增本机认证接口与 MCP 稍后阅读入库', description: '桌面端启动时在 127.0.0.1 开放带随机令牌保护的本地接口，配套内置 memos-desktop MCP Server 与 save-to-memo Skill；支持从 AI 客户端查重、复用目录标签并直接写入原生日志（默认归入 later），同时实时刷新界面、同步本地 Markdown 副本并触发云端同步。' },
      { title: '本机 WebView 网页正文提取（支持微信公众号）', description: '将桌面端自带的可见 WebView 网页导入能力接入本地接口与 MCP（默认纯文字模式跳过图片下载以提速），使用本机网络直接提取微信公众号等页面正文与作者，减少公共代理触发验证的问题。' },
    ],
  },
  {
    version: '0.3.3',
    changes: [
      { title: '支持读取电脑本机字体修改全局与 Memo 字体', description: '在「设置 → 通用 → 阅读与编辑」中新增「应用界面字体」与「Memo 字体」可搜索选择器，自动读取 macOS / Windows 本机已安装字体并提供实时预览；全局字体即时作用于所有桌面窗口，Memo 正文可跟随全局或单独指定。' },
    ],
  },
  {
    version: '0.3.2',
    changes: [
      { title: 'Windows 应用内确认弹窗与自动下载更新', description: '在「设置 → 关于」点击「检查更新」发现新版本时自动弹出更新确认框，展示版本号、安装包大小与更新内容；确认后应用内自动下载官方安装包、校验 SHA-256 并拉起安装向导。' },
    ],
  },
  {
    version: '0.3.1',
    changes: [
      { title: '双端支持编辑已有打卡与删除防误触', description: '桌面端与移动端足迹时间线新增「编辑」入口，可修改单次打卡的日期、文字、同行方式与照片；删除单次打卡改为行内二次确认，并补齐桌面端足迹同步自动刷新。' },
      { title: '安卓原生选图与 HEIC 自动转码', description: '安卓端足迹、Plan 与 Memo 改用系统原生相册与 ContentResolver 流式直写本地原图库，自动将 HEIC/HEIF 转为标准 JPEG 并保留 EXIF 位置与日期提示。' },
      { title: '移动端选点体验与平板横屏适配', description: '移动端点击打卡默认不自动定位或预选地点，新增搜索栏限宽与一键清空，消除输入框焦点黑框，并支持横屏平板（≥ 840dp）左图右列表宽屏布局。' },
    ],
  },
  {
    version: '0.3.0',
    changes: [
      { title: '新增足迹模块与离线苏州地图', description: '桌面端与移动端新增「足迹」视图，内置离线苏州六大市区矢量地图（清爽苹果风浅色与深炭夜览深色样式），支持地点点亮、多次打卡时间线、右键或十字准星选点及双端同步。' },
      { title: '地图链接解析与高德搜店', description: '支持粘贴高德、百度、腾讯、苹果、Google 地图链接或坐标自动定位，设置中可配置本机高德 Web 服务 Key 并一键测试连接后快速搜索地点。' },
      { title: 'Plan 联动与照片位置提示', description: 'Plan 支持一键「去过了，打个卡」转入足迹，选照片时自动读取 EXIF 坐标提示位置；同步队列新增未知记录类型向前兼容保护。' },
    ],
  },
  {
    version: '0.2.36',
    changes: [
      { title: '安卓平板三档响应式适配', description: '同一 APK 按窗口宽度自动切换手机、竖屏/分屏单栏放宽（720px）与横屏双栏布局，横竖屏旋转与分屏实时响应。' },
      { title: '移动端沉浸写作', description: '正文随内容自动撑高并保留底部留白，Markdown 快捷工具条贴键盘常驻，文件夹与丢弃草稿收纳更清爽。' },
      { title: '平板专注写作与右侧并排', description: '平板横屏支持一键收起左栏专注阅读/写作，以及在右侧并排打开或新建第二篇 Memo 对照编辑。' },
    ],
  },
  {
    version: '0.2.35',
    changes: [
      { title: '设置新增发布说明', description: '可在设置中查看各版本的功能更新与修复，离线时也能阅读。' },
    ],
  },
  {
    version: '0.2.34',
    changes: [
      { title: 'Windows 检查更新', description: '在「设置 → 关于」检查是否有新版，发现新版后可通过默认浏览器打开下载页。' },
    ],
  },
  {
    version: '0.2.33',
    changes: [
      { title: 'Memo 右侧分屏', description: '可以并排打开、新建、编辑和预览两篇 Memo。' },
      { title: 'Memo 文件夹', description: 'Memo 库默认显示「全部」，并新增「未分类」筛选。在「全部」新建时，优先使用当前 Memo 的文件夹，否则使用首个文件夹。' },
      { title: '打字机模式', description: '在设置中开启后，编辑时光标所在行保持在视区中部。' },
      { title: 'Memo 保存修复', description: '分屏编辑时先提交记录再写入 Markdown 副本，删除失败时保留最新编辑。' },
    ],
  },
  {
    version: '0.2.32',
    changes: [
      { title: 'Memo 导出中心', description: '支持实时预览和三种排版模板，可导出 HTML、PDF、PNG 或 Markdown。' },
      { title: '编辑与阅读', description: '新增字号快捷调整、Markdown 高亮、Memo 引用与反向链接。' },
      { title: '多级文件夹', description: '「移至」菜单按层级显示文件夹，可查看当前归属或移出文件夹。' },
    ],
  },
]
