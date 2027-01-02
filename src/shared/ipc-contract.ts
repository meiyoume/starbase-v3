/**
 * **唯一 IPC 契约**：Main / Preload / Renderer 三方共享。
 *
 * 设计目标（针对旧项目踩过的坑）：
 *  · 界面调用了主进程没注册、或 preload 没桥的方法 → 运行期才炸，而且提示误导；
 *    这里用一张 `IpcMap` 表把**通道名与出入参类型**绑死，
 *    `invoke<K>(channel, args)` 的 args 类型由 channel 决定，写错就是编译错误；
 *  · preload 只允许转发 `IpcMap` 里存在的通道（`IPC_CHANNELS` 由同一张表派生），
 *    所以"桥接漏了"在编译期就会暴露，而不是 runtime `undefined is not a function`。
 */
import type {
  DipRect,
  DisplayInfo,
  EngineKind,
  LoadOptions,
  LoadResult,
  MediaTrack,
  PhysicalRect,
  PlaybackState,
  Result,
  StageGeometry,
  ThemeMode,
  TrackType,
  Volume,
  FxSettings,
  UpdateState,
} from './types';
import type {
  DiscoverCategory, DiscoverItem, DiscoverListPage, DiscoverSort, DiscoverSubjectDetail,
  PanSearchResult, PanSourceConfig,
} from './discover';
import type {
  FavoriteEntry, FavoriteInput, HistoryEntry, HistoryUpsertInput, ResumeHint,
} from './library';
import type { SubtitleMountResult, SubtitleSearchResult, SubtitleState } from './subtitle';

/* ============================================================
   通道 → 入参 / 出参 的唯一映射
   ============================================================ */

export interface IpcMap {
  /* ---- 应用 / 环境 ---- */
  'app:info': { args: []; ret: AppInfo };
  'app:theme': { args: [ThemeMode]; ret: void };
  /**
   * 用系统默认浏览器打开一个 **https** 链接。
   *
   * 只允许 https（主进程侧白名单校验）：渲染层永远不该能借此打开
   * `file://` / `javascript:` / 自定义协议 —— 那是本地文件读取与命令执行的口子。
   */
  'app:openExternal': { args: [string]; ret: Result<void> };
  /**
   * **退出应用**（v3.8.2）。
   *
   * 走的是和「点右上角关闭」完全相同的链路：`app.quit()` →
   * `before-quit` → `stage.disposeForExitSync()`（同步隐藏 + 强杀 mpv）。
   * 验收用它测「关窗后 mpv 归零」——直接打这条 IPC 得到的计时才是
   * 我们自己的退出开销，不含 CDP 关页面的协议往返。
   */
  'app:quit': { args: []; ret: void };
  /** 是否静默验收模式（STARBASE_HIDE_WINDOWS=1）：渲染层据此降低隐藏窗的无效重绘 */
  'app:silent': { args: []; ret: boolean };
  /* ---- 应用内更新（v3.5.0，对接 GitHub Releases）---- */
  /**
   * 检查更新。
   *
   * `silent=true` 时是**启动后台检查**：没有新版本 / 网络异常都完全静默，
   * 只在真发现新版本时把状态推给渲染层（那里弹一次柔和提示）。
   * 手动点「检查更新」传 `silent=false`，失败会把白话错误显示出来。
   */
  'updater:check': { args: [boolean]; ret: Result<UpdateState> };
  /** 开始流式下载安装包（进度走 `evt:updateState`） */
  'updater:download': { args: []; ret: Result<UpdateState> };
  /** 取消下载（幂等） */
  'updater:cancel': { args: []; ret: Result<UpdateState> };
  /** 拉起已校验的 Setup.exe 并退出当前进程 */
  'updater:install': { args: []; ret: Result<{ launched: boolean; setupPath: string }> };
  /** 读当前状态（渲染层挂载时补一次，避免错过事件） */
  'updater:state': { args: []; ret: UpdateState };
  /* ---- 显示器 ---- */
  'display:list': { args: []; ret: DisplayInfo[] };

  /* ---- 媒体层（三层窗口栈的核心）------------------------------------------------
   * 所有通道都返回 `Result<T>`：主进程不抛异常穿过 IPC（异常穿过会丢掉 message）。
   */
  'stage:geometry': { args: []; ret: StageGeometry };
  'stage:setVideoRect': { args: [DipRect]; ret: Result<PhysicalRect> };
  /**
   * 右侧频道栏开/关（渲染层如实上报）。
   *
   * 频道栏展开时内嵌视图**不许**侵入它的宽度（`--rail-w`）—— 少了这条上报，
   * 主进程只能猜，猜错的后果就是"右侧频道点不到"。
   */
  'stage:setRailOpen': { args: [boolean]; ret: void };
  /**
   * **渲染层实时上报侧栏宽度**（v3.4.0：240 常规 / 76 折叠）。
   *
   * 主进程的几何护栏（`CHROME_DIP.sidebarW`）曾经写死 72，
   * 换成 240px 侧栏后如果不实时上报，窗口态下算出来的视频区左边会是负数 ——
   * mpv 窗口一建出来就压住整个侧栏。这条通道让"侧栏实际多宽"永远只有
   * 渲染层一个真值来源，主进程不猜。
   */
  'stage:setSidebarWidth': { args: [number]; ret: void };
  'stage:setFullscreen': { args: [boolean]; ret: Result<StageGeometry> };
  'stage:setEngine': { args: [EngineKind | null]; ret: Result<EngineKind | null> };
  /** 布局诊断（DIP）：内容区尺寸 / 频道栏 / 全屏态 / 是否已拿到可信量测 */
  'stage:layoutSnapshot': { args: []; ret: StageLayoutSnapshot };
  /** 真实 Win32 几何（物理像素 + 真实可见性）——只给真机验收脚本用 */
  'stage:win32Snapshot': { args: []; ret: StageWin32Snapshot };
  /**
   * **立刻隐藏**内嵌视图（不销毁）。
   *
   * 离开直播页的第一步必须走这里：`live:stop` 内部要等 mpv 停、缓存清理，
   * 那条链可能有几百毫秒；这段时间视图还在原地拦截鼠标，
   * 用户看到的就是"点了侧边栏没反应"。
   */
  'live:hideNow': { args: []; ret: void };

  /**
   * **硬隐藏透明 HUD**（切页/停播同步兜底）。
   *
   * 与 `live:hideNow` 成对使用：那条管 `WebContentsView`，这条管 Layer 2 的
   * 透明 `HudWindow`。两者都是"必须在切页第一帧之前完成"的动作，
   * 所以各自一条独立通道，谁都不等谁。
   */
  'stage:hideHud': { args: []; ret: void };
  /**
   * **主动唤醒 HUD**（v4.2.2，静默验收入口）。
   *
   * 真实用户路径是"鼠标在 mpv 画面上移动" → mpv 脚本发 `sb-mouse-move`
   * → `actMouseMove()`。而验收红线**严禁动鼠标**，所以这里给一条
   * 只做唤醒动作的 IPC —— 不移动任何光标。
   *
   * `force: true` 跳过"被别的窗口遮挡就不弹"那条守卫 —— 静默验收里
   * 前台永远是用户的编辑器，守卫必然（且正确地）拒绝。
   *
   * 返回三元组：`visible` = 逻辑显隐状态机；`physical` = Win32 物理可见性
   * （静默模式下必然 false，那是红线要求）；`silent` = 是否静默模式。
   */
  'stage:wakeHud': {
    args: [({ force?: boolean } | undefined)?];
    ret: boolean | { visible: boolean; physical: boolean; silent: boolean };
  };

  /**
   * **切换全屏**（进/退，方向未知）。
   *
   * 四层输入共用的出口：mpv 双击 / HUD 双击 / 主窗双击 / 摄像头画面双击
   * 都发这一条，主进程内部统一走 `StageCoordinator.actToggleFullscreen()`。
   */
  'stage:toggleFullscreen': { args: []; ret: void };
  /**
   * **画面被单击**（v3.3.0）。
   *
   * 全屏时 HUD 透明命中层盖在 mpv 之上，鼠标到不了 mpv —— 由 HUD 转发到这里。
   * 走的是与 mpv `MBTN_LEFT` 完全同一个 `actClick()`（0ms 暂停 + 双击还原）。
   */
  'stage:click': { args: []; ret: void };
  /**
   * **画面被双击**（v3.3.0）。
   *
   * 与 `stage:click` 成对：HUD 透明命中层先转发单击（0ms 翻暂停），
   * 再转发双击到这里 —— 主进程 `actDoubleClick()` 把那一翻**还原**后
   * 只切全屏。不走这条的话全屏态双击会留下一个假的暂停。
   */
  'stage:doubleClick': { args: []; ret: void };
  /**
   * **Esc 唯一入口**（主窗口 / HUD 两个渲染层都发这一条）。
   *
   * 两段语义（菜单 → 全屏 → 关闭播放）只在主进程 `actEscape()` 里实现一次，
   * 渲染层不再自己判断方向。真机踩过的坑：`before-input-event` 先于页面执行，
   * 页面再判一遍时 `fullscreen` 缓存已被改掉，于是同一个 Esc 先退全屏、
   * 紧接着关掉播放。
   */
  'stage:escape': { args: []; ret: void };
  'stage:setModalOpen': { args: [boolean]; ret: void };
  /** v5.1.0：纯黑沉浸播放壳（隐藏全局白顶栏与左侧白栏时允许舞台顶到 top=0 / left=0） */
  'stage:setCinemaChrome': { args: [boolean]; ret: void };
  /** v5.1.0：画中画置顶小窗开关 */
  'stage:setPip': { args: [boolean]; ret: Result<{ readonly pip: boolean }> };

  /* ---- 启动就绪（v4.0.2）---- */
  /** 渲染层首帧画完（主进程据此显示主窗口，0ms 纯白屏） */
  'ui:ready': { args: []; ret: { ok: boolean } };

  /* ---- mpv 引擎 ---- */
  'mpv:available': { args: []; ret: MpvAvailability };
  'mpv:load': { args: [LoadOptions]; ret: LoadResult };
  'mpv:stop': { args: [opts?: { readonly silentWatchParty?: boolean }]; ret: void };
  'mpv:setPaused': { args: [boolean]; ret: void };
  'mpv:togglePause': { args: []; ret: boolean };
  'mpv:seek': { args: [number]; ret: void };
  /**
   * **相对快进/快退**（v3.2.0）。一次 IPC 走完，不再 `await mpv:state` 再发第二条。
   * 走 mpv 原生 `seek <delta> relative`，由引擎自己算落点，天然无竞态。
   */
  'mpv:seekBy': { args: [number]; ret: void };
  'mpv:setVolume': { args: [Volume]; ret: Volume };
  'mpv:setMuted': { args: [boolean]; ret: boolean };
  'mpv:setSpeed': { args: [number]; ret: number };
  'mpv:state': { args: []; ret: PlaybackState };
  'mpv:tracks': { args: []; ret: MediaTrack[] };
  'mpv:setTrack': { args: [TrackType, number]; ret: Result<number> };
  'mpv:addSubtitle': { args: [string]; ret: Result<void> };
  /** v5.1.0：一键截当前渲染帧到 Pictures/星幕截图 并写入系统剪贴板 */
  'mpv:screenshot': { args: [string?]; ret: Result<{ readonly path: string; readonly copied: boolean }> };
  /** v5.1.0：画面比例（默认 / 16:9 / 4:3 / 铺满裁剪 / 满屏拉伸） */
  'mpv:setAspect': { args: [VideoAspectMode]; ret: Result<VideoAspectMode> };
  /** v5.1.0：音效模式（标准 / 人声清晰 / 影院低音） */
  'mpv:setAudioPreset': { args: [AudioPresetMode]; ret: Result<AudioPresetMode> };

  /* ---- v4.2.0：字幕系统 ---- */
  /**
   * **在线搜字幕**。`keyword` 可以是文件原始名（`The.Mosquito.Bowl.2026.2160p...`）
   * 或中文片名（`肖申克的救赎`）—— 主进程自动清洗，必要时经豆瓣换英文原名
   * （中文词在 OpenSubtitles 会走全文模糊匹配，返回完全无关的片）。
   *
   * `STARBASE_OFFLINE=1` 时**不发任何网络请求**，直接返回 `offlineBlocked: true`。
   */
  'subtitle:search': { args: [string]; ret: SubtitleSearchResult };
  /** 下载并热挂载一条在线字幕（解压 → 转 UTF-8 → `mpv sub-add` 并选中） */
  'subtitle:mountOnline': { args: [string]; ret: Result<SubtitleMountResult> };
  /** 选本地字幕文件（.srt/.ass/.ssa/.vtt/.zip）并热挂载 */
  'subtitle:pickLocal': { args: [string]; ret: Result<SubtitleMountResult> };
  /**
   * **不弹窗，直接挂一个已知路径的字幕**（v4.2.0）。
   * 用于「夸克分享包内自带外挂字幕」自动挂载 —— 文件已经在本地会话目录里。
   * 第二参数是来源标签（显示在字幕菜单上）。
   */
  'subtitle:mountPath': { args: [string, string]; ret: Result<SubtitleMountResult> };
  /** 写字幕延迟（秒，正数=字幕延后）；返回落盘后的真实值 */
  'subtitle:setDelay': { args: [number]; ret: Result<number> };
  /** 读字幕延迟（秒） */
  'subtitle:getDelay': { args: []; ret: number };
  /** 当前字幕状态（延迟 / 最近挂载路径 / 来源标签） */
  'subtitle:state': { args: []; ret: SubtitleState };
  /** 清理"最近挂载"记录（停播时调用，避免下一部片显示上一部字幕的来源） */
  'subtitle:reset': { args: []; ret: void };
  /**
   * **临时把 HUD 变成可聚焦窗口**（v4.2.1）。
   *
   * 全屏态的字幕菜单画在 HUD 上，而 HUD 是 `focusable: false` 的透明覆盖窗
   * —— 鼠标点得进，**键盘（含中文输入法）一个键也进不去**，搜索框等于废的。
   *
   * 用户在 HUD 上点搜索框时调 `subtitle:hudFocus(true)`：主进程
   * `win.setFocusable(true); win.focus()`；提交搜索 / 关闭菜单 / 失焦时
   * 调 `false` 立刻恢复成不抢焦点的覆盖层（不改变原有 HUD 行为）。
   */
  'subtitle:hudFocus': { args: [boolean]; ret: boolean };

  /**
   * **真机验收专用**：读 mpv 自己的属性（`vo-configured` / `pause` /
   * `time-pos` / `width` / `height`…）。这些只有 mpv 知道，主进程的
   * `PlaybackState` 是节流后的镜像，不足以证明"真的出帧了"。
   */
  'mpv:diagProps': { args: [string[]]; ret: Record<string, unknown> };
  /** **真机验收专用**：让 mpv 把当前渲染帧写到文件（真实 `--vo=gpu` 输出） */
  'mpv:diagScreenshot': { args: [string]; ret: Result<{ path: string }> };

  /* ---- v3.3.0：画面增强 / 丝滑补帧 ---- */
  /** 读当前增强配置（含默认值规整后的真实值） */
  'fx:get': { args: []; ret: FxSettings };
  /**
   * 局部更新并**立刻热应用到正在播放的 mpv**。
   * 返回落盘后的真实配置 + 本次实际写入的属性（`applied` / `failed`）。
   */
  'fx:set': {
    args: [Partial<FxSettings>];
    ret: { settings: FxSettings; applied: string[]; failed: { name: string; error: string }[] };
  };
  /** 一键恢复默认（同样立刻热应用） */
  'fx:reset': { args: []; ret: { settings: FxSettings; applied: string[] } };
  /** 实时帧率/丢帧数据（"原片 24 → 补帧 60 (+36 帧) · 丢帧 0"） */
  'fx:fps': { args: []; ret: FxFpsInfo };

  /* ---- 主窗口控制栏（窗口态）---- */
  'ui:pickLocalVideo': { args: []; ret: PickResult };
  'ui:openHudMenu': { args: [HudMenuRequest]; ret: void };
  'ui:closeMenus': { args: []; ret: void };
  'ui:fullscreenState': { args: []; ret: FullscreenState };
  /**
   * **上报"用户正在输入框里打字"**（v4.0.0）。
   *
   * 真机缺陷：播放中在顶栏搜索框打 `f` / `m` / 空格 / 方向键，会触发
   * 全屏 / 静音 / 暂停 —— `before-input-event` 在页面之前触发，主进程
   * 抢在输入框之前把按键吞了。主进程无法可靠判断"当前焦点是不是输入框"
   * （DOM 焦点在渲染层），所以由渲染层主动上报：
   *  · 任意 `input / textarea / contenteditable` 获焦 → `true`
   *  · 失焦 → `false`
   * 主进程在 `typing === true` 时**只放行 Escape**，其余全交页面。
   */
  'ui:typingFocus': { args: [boolean]; ret: void };

  /* ---- HUD（透明浮层，独立渲染进程）---- */
  'hud:attach': { args: []; ret: HudSnapshot };
  'hud:state': { args: []; ret: HudSnapshot };
  'hud:menuChanged': { args: [boolean]; ret: void };

  /* ---- 夸克网盘：账号 ---- */
  'quark:login': { args: []; ret: Result<QuarkAccountStatus> };
  'quark:status': { args: []; ret: QuarkAccountStatus };
  'quark:logout': { args: []; ret: void };

  /* ---- 夸克网盘：浏览 / 搜索 ---- */
  'quark:list': { args: [string, ({ force?: boolean } | undefined)?]; ret: Result<QuarkListing> };
  'quark:search': { args: [string]; ret: Result<QuarkEntry[]> };
  'quark:mkdir': { args: [string, string]; ret: Result<QuarkEntry> };

  /* ---- 夸克网盘：粘贴即播 ---- */
  'quark:resolveShare': { args: [string]; ret: Result<ShareResolution> };
  'quark:browseShare': { args: [ShareBrowseRequest]; ret: Result<ShareBrowsePage> };
  'quark:playShare': { args: [SharePlayRequest]; ret: Result<SharePlayResult> };
  'quark:playShareFile': { args: [SharePlayFileRequest]; ret: Result<SharePlayResult> };
  'quark:playFile': { args: [string | OwnFilePlayRequest]; ret: Result<SharePlayResult> };
  'quark:ownerTag': { args: []; ret: string };
  'quark:selectEpisode': { args: [number]; ret: Result<SharePlayResult> };

  /* ---- 夸克网盘：缓存 / 清理 ---- */
  'quark:cacheStats': { args: []; ret: QuarkCacheStats };
  /** 当前播放的夸克元信息（缓存/速度/画质）；没在播夸克时 null */
  'quark:playMeta': { args: []; ret: QuarkPlayMeta | null };
  /** 诊断：当前会话的本地流地址（只给真机验收用；本机回环 + 高熵 token） */
  'quark:streamUrl': { args: []; ret: string | null };
  /** 切画质（不重新转存，只换源） */
  'quark:setQuality': { args: [string]; ret: Result<{ quality: string; positionSec: number }> };
  'quark:cacheConfig': { args: []; ret: QuarkCacheConfig };
  'quark:setCacheConfig': { args: [Partial<QuarkCacheConfig>]; ret: Promise<QuarkCacheConfig> };
  'quark:cleanLocal': { args: []; ret: Result<{ freedBytes: number }> };
  'quark:cleanCloud': { args: []; ret: Result<{ deleted: number; failed: number }> };

  /* ---- 直播：频道清单 ---- */
  /** 全部可播频道（自定义源 → 央视 18 台 → 精选卫视） */
  'live:catalog': { args: []; ret: LiveChannel[] };
  /** 当前播放态（HUD/界面显示） */
  'live:playMeta': { args: []; ret: LivePlayMeta | null };

  /* ---- 直播：起播 / 切台 / 停止 ---- */
  /** 播放一个频道（央视走内嵌引擎，卫视/自定义走 mpv） */
  'live:playChannel': { args: [string]; ret: Result<LivePlayMeta> };
  /** 上/下一台（delta = ±1） */
  'live:stepChannel': { args: [number]; ret: Result<LivePlayMeta> };
  /** 停止直播（音频静音 → stop → 移除视图 → destroy） */
  'live:stop': { args: []; ret: Result<void> };
  /**
   * 直播音量（0~100）。央视内嵌与 mpv 都走这里 ——
   * 界面/HUD 不需要知道当前是哪种引擎，少一条分支就少一个"调音量没反应"的坑。
   */
  'live:setVolume': { args: [number]; ret: number };
  /**
   * **直播暂停 / 继续**（v4.0.4）：按当前活跃引擎自动分派 ——
   * 央视走 `EmbedEngine.togglePause()`（页面里的真 `<video>`），
   * 卫视/自定义源走 mpv。返回切换后是否暂停（null = 没有可操作的播放器）。
   */
  'live:togglePause': { args: []; ret: boolean | null };
  /**
   * **右侧「画面增强」面板开合上报**（v4.0.4）：渲染层开关时通知主进程，
   * `StageCoordinator.actClick()` 据此做到「点视频先收面板、不暂停」。
   */
  'stage:sidePanel': { args: [boolean]; ret: void };

  /* ---- 直播：央视登录 / 画质 ---- */
  'cctv:login': { args: []; ret: Result<CctvAccountStatus> };
  'cctv:status': { args: []; ret: CctvAccountStatus };
  'cctv:logout': { args: []; ret: void };
  /**
   * **登录窗口尺寸诊断**（只读，不显示窗口）。
   *
   * `verify:stage3` 用来断言"登录窗 ≥ 1000×700"这条硬要求 ——
   * 窗口是隐藏的（`show:false`），CDP 拿不到 BrowserWindow 的 bounds，
   * 只能由主进程如实报出来。
   */
  'cctv:loginWindowBox': { args: []; ret: { width: number; height: number; x: number; y: number } | null };
  /** 当前频道的清晰度列表（央视；其它源为空） */
  'cctv:qualities': { args: []; ret: LiveQuality[] };
  /** 切清晰度（需要登录的档位未登录时返回白话错误） */
  'cctv:setQuality': { args: [string]; ret: LiveQualitySwitchResult };

  /* ---- 直播：自定义源管理 ---- */
  'live:sources': { args: []; ret: LiveSourceRecord[] };
  'live:addSource': { args: [AddLiveSourceInput]; ret: Result<LiveSourceRecord> };
  'live:removeSource': { args: [string]; ret: Result<void> };
  'live:pickSourceFile': { args: []; ret: PickResult };

  /* ---- 诊断（仅自动化验收用）---- */
  /**
   * 把央视内嵌视图的画面截成 PNG base64。
   *
   * 走 `webContents.capturePage()` —— 它截的是 Chromium **自己合成的结果**，
   * 窗口 `show:false` 也能拿到，**完全不碰桌面**（不是 CopyFromScreen/BitBlt）。
   * 验收红线要求"零桌面截屏"，这是唯一合规的视觉证据来源。
   */
  'live:captureFrame': { args: []; ret: Result<{ pngBase64: string; width: number; height: number }> };
  /** 诊断：内嵌视图的诊断态（有没有挂载 / 页面 URL / 隔离脚本是否注入） */
  'live:embedDiag': { args: []; ret: LiveEmbedDiag };

  /* ---- 发现大厅（豆瓣）---- */
  /** 分类列表（带 30 分钟缓存；`force` 跳过缓存） */
  'discover:list': {
    args: [DiscoverCategory, DiscoverSort, number, ({ force?: boolean } | undefined)?];
    ret: Result<DiscoverListPage>;
  };
  /** 关键词搜索 */
  'discover:search': { args: [string]; ret: Result<readonly DiscoverItem[]> };
  /** 条目详情（主演 / 简介 / 地区 / 时长） */
  'discover:detail': { args: [string, string]; ret: Result<DiscoverSubjectDetail> };
  /** 海报代理（返回 `data:image/...;base64,...`，绕开豆瓣防盗链） */
  'discover:poster': { args: [string]; ret: Result<string> };
  /** 批量海报代理（限并发 4） */
  'discover:posters': { args: [string[]]; ret: Record<string, string> };
  /** 缓存诊断（真机验收用） */
  'discover:stats': { args: []; ret: { mem: number; posters: number; details: number; diskDir: string | null } };

  /* ---- 发现大厅：公共夸克搜盘（v3.1.0）---- */
  /**
   * 多源聚合搜夸克片源。
   *
   * 单源 6 秒超时、并发抓取、任源失败静默跳过；5 分钟缓存（`force` 强刷）。
   * 内置源只放真机实测可用的（见 `main/discover/pan-search.ts` 顶部结论）。
   */
  'discover:panSearch': {
    args: [string, ({ force?: boolean; searchId?: number } | undefined)?];
    ret: Result<PanSearchResult>;
  };
  /**
   * **继续从其他源搜更多**（v4.0.2）：只打上次没轮到的启用源，
   * 结果按 shareId 合并（严格串行不变、已查过的源不重复打）。
   */
  'discover:panSearchMore': { args: [string]; ret: Result<PanSearchResult> };
  /** 当前搜盘源配置（含内置与自定义） */
  'discover:panSources': { args: []; ret: readonly PanSourceConfig[] };
  /** 保存搜盘源配置（整体覆盖；只允许 http/https） */
  'discover:savePanSources': {
    args: [readonly PanSourceConfig[]];
    ret: Result<readonly PanSourceConfig[]>;
  };

  /* ---- 观影记录 / 我的收藏 ---- */
  'library:history': { args: []; ret: readonly HistoryEntry[] };
  'library:upsertHistory': { args: [HistoryUpsertInput]; ret: HistoryEntry };
  'library:removeHistory': { args: [string]; ret: boolean };
  'library:clearHistory': { args: []; ret: number };
  /** 起播前问一句"这条要不要续播"（阈值判定在主进程，界面只管执行） */
  'library:resumeHint': { args: [string]; ret: ResumeHint };
  'library:favorites': { args: []; ret: readonly FavoriteEntry[] };
  'library:addFavorite': { args: [FavoriteInput]; ret: FavoriteEntry };
  'library:removeFavorite': { args: [string]; ret: boolean };
  'library:toggleFavorite': { args: [FavoriteInput]; ret: { favorited: boolean; entry: FavoriteEntry | null } };
  'library:stats': { args: []; ret: { history: number; favorites: number; dir: string } };
  /** 诊断：当前正在追踪进度的 id（真机验收断言"确实在记录"） */
  'library:trackingId': { args: []; ret: string | null };

  /* ---- 一起看（异地情侣/好友同步观影，v4.5.0） ---- */
  'party:state': { args: []; ret: import('./watch-party').WatchPartyState };
  'party:connect': {
    args: [import('./watch-party').WatchPartyJoinRequest];
    ret: Result<import('./watch-party').WatchPartyState>;
  };
  'party:leave': { args: []; ret: import('./watch-party').WatchPartyState };
  'party:joinRemembered': { args: []; ret: Result<import('./watch-party').WatchPartyState> };
  'party:updateConfig': {
    args: [{
      readonly nick?: string;
      readonly serverUrl?: string;
      readonly serverToken?: string;
      readonly protocol?: import('./watch-party').WatchPartyProtocol;
      readonly autoReconnect?: boolean;
    }];
    ret: import('./watch-party').WatchPartyState;
  };
  'party:updateSavedRoom': {
    args: [string, { readonly label?: string; readonly pinned?: boolean }];
    ret: import('./watch-party').WatchPartyState;
  };
  'party:removeSavedRoom': { args: [string]; ret: import('./watch-party').WatchPartyState };
  'party:setHostOnly': { args: [boolean]; ret: Result<void> };
  'party:sendChat': { args: [string]; ret: Result<void> };
  'party:syncAfterMediaReady': { args: []; ret: void };
  'party:pushCurrentMedia': { args: []; ret: Result<void> };
  'party:skipBarrier': { args: []; ret: boolean };
  'party:pullAnchor': { args: []; ret: void };
  /** v4.6.6：渲染层拉片失败或遇到 local 片源时立刻解除 awaitingBarrierMedia / lateJoining */
  'party:abortPendingSync': { args: [string]; ret: void };
  /** v5.0.0：主进程统一执行远端一起看媒体同步（点播/网盘/直播单一编排入口） */
  'party:executeRemoteSync': {
    args: [import('./watch-party').WatchPartyMedia];
    ret: Result<{
      readonly kind: 'vod' | 'live' | 'noop';
      readonly vod?: SharePlayResult;
      readonly live?: LivePlayMeta;
      readonly title?: string;
    }>;
  };
  /** v5.0.0：统一点播上一集/下一集步进 */
  'quark:stepEpisode': { args: [number]; ret: Result<SharePlayResult> };
  /** v4.6.6：全屏 HUD 选集面板直接切集（与窗口态同一份 selectEpisode 逻辑） */
  'hud:selectEpisode': { args: [number]; ret: import('./types').Result<unknown> };
  /** v4.6.6：全屏 HUD 切换夸克分享子目录并播放指定集 */
  'hud:playBrowsedEpisode': { args: [number]; ret: import('./types').Result<unknown> };
}

/** 内嵌视图诊断信息（验收 + 真机排障共用） */export interface LiveEmbedDiag {
  readonly mounted: boolean;
  readonly pageUrl: string;
  readonly engineKind: string | null;
  readonly isolatorLoaded: boolean;
  readonly hiddenSiblings: number;
  readonly hiddenOverlays: number;
  readonly hasVideo: boolean;
  /** 当前频道 id（没在播就是空串） */
  readonly currentChannel: string;
  /** 视图当前是否真的可见（区分"被盖住点不到"与"压根没挂载"） */
  readonly viewVisible?: boolean;
  /** 视图**实际生效**的矩形（DIP）—— 断言"没盖住导航/顶栏/频道栏/底栏"用 */
  readonly viewBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /** 硬隐藏 / 软保留（看不见但保布局）的节点数 */
  readonly softKept?: number;
  /**
   * **黑底护罩残留层数**（v4.0.4，验收断言用）。
   * 正常出画后必须为 0；>0 就说明 `insertCSS` 的异步 key 没被清干净，
   * 那层 `body *{visibility:hidden}` 会把已经解码的画面整块按黑。
   */
  readonly blackoutCount?: number;
  /**
   * **央视服务端限播**（时段/版权）。
   *
   * 只如实报告，不做任何绕过 —— 真机实测 vdn 接口对干净 Chrome UA 同样回
   * `{"status":"20","play":"0"}`，页面显示「由于播出安排变更，暂不支持播放该时段内容」。
   * 界面据此在"首次自动起播"时顺延到下一台；用户手动点该台时保持停留。
   */
  readonly restricted?: boolean;
  /** 限播原文（界面提示用） */
  readonly restrictionText?: string;
}

/** 布局快照（DIP）——真机排"视图位置不对"时一眼看出主进程以为的舞台在哪 */
export interface StageLayoutSnapshot {
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly railOpen: boolean;
  readonly fullscreen: boolean;
  /** 渲染层是否已经量过一次可信的舞台矩形 */
  readonly videoRectValid: boolean;
  readonly videoDip: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
}

/**
 * **真实 Win32 几何快照**（物理像素；只给真机验收脚本用）。
 *
 * 与 `StageLayoutSnapshot` 的区别：那个是"主进程以为的 DIP"，这个是
 * `GetWindowRect` / `GetClientRect` + `ClientToScreen` 读回的**真实窗口矩形**。
 * 断言"mpv 有没有真的盖住侧栏/底栏"必须用这个 —— DIP 与物理像素之间隔着
 * 缩放与边框，靠推算永远差几个像素。
 */
export interface StageWin32Snapshot {
  readonly ok: boolean;
  /** 主窗口客户区（物理像素，屏幕坐标） */
  readonly client: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** 主窗口整窗矩形（物理像素） */
  readonly mainWindow: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /**
   * **主窗口真实可见性**（v4.2.2，Win32 `IsWindowVisible`）。
   *
   * 静默验收的铁律是"桌面上绝不出现任何窗口"——实测曾弹出一个
   * 1360×860 的纯白空框（静默模式下 4 处原生 API 漏判
   * `STARBASE_HIDE_WINDOWS`）。门禁每轮采样这个字段，恒为 false 才放行。
   */
  readonly mainVisible: boolean;
  /** mpv 窗口矩形（物理像素；没起播时 null） */
  readonly mpv: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly mpvVisible: boolean;
  /**
   * **当前活跃 mpv 引擎的 PID**（`null` = 没起播 / 已经退出）。
   *
   * 验收必须用这个而不是"系统里第一个 mpv.exe"：机器上可能残留别的实例，
   * 拿错 PID 会让 `WindowFromPoint === mpv` 这条硬断言变成"偶尔对、偶尔错"。
   */
  readonly mpvPid: number | null;
  /** HUD 窗口矩形与**真实可见性**（`IsWindowVisible`，不是 JS 缓存） */
  readonly hud: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly hudVisible: boolean;
  /**
   * **HUD 逻辑态**（v4.0.3）：`hudVisible` 是 Win32 `IsWindowVisible`，
   * 静默验收里主窗从不 show → owned window 天然不可见；这里给 HUD 自己
   * 认定的可见性 + 全屏/菜单态，供静默验收判断代码路径是否执行。
   */
  readonly hudState?: { readonly fullscreen: boolean; readonly hudVisible: boolean; readonly menuOpen: boolean } | null;
  readonly scaleFactor: number;
  readonly fullscreen: boolean;
  /** 活跃引擎种类 */
  readonly engine: string | null;
}

/** 由 Map 派生的合法通道名联合类型 */
export type IpcChannel = keyof IpcMap;

/** 运行时也要用它做白名单校验，所以导出一份数组（顺序无关） */
export const IPC_CHANNELS: readonly IpcChannel[] = [
  'app:info',
  'app:theme',
  'app:openExternal',
  'app:quit',
  'app:silent',
  'updater:check',
  'updater:download',
  'updater:cancel',
  'updater:install',
  'updater:state',
  'display:list',
  'stage:geometry',
  'stage:setVideoRect',
  'stage:setRailOpen',
  'stage:setSidebarWidth',
  'stage:setFullscreen',
  'stage:setEngine',
  'stage:layoutSnapshot',
  'stage:win32Snapshot',
  'stage:setModalOpen',
  'stage:setCinemaChrome',
  'stage:setPip',
  'ui:ready',
  'mpv:available',
  'mpv:load',
  'mpv:stop',
  'mpv:setPaused',
  'mpv:togglePause',
  'mpv:seek',
  'mpv:seekBy',
  'mpv:setVolume',
  'mpv:setMuted',
  'mpv:setSpeed',
  'mpv:state',
  'mpv:tracks',
  'mpv:setTrack',
  'mpv:addSubtitle',
  'mpv:screenshot',
  'mpv:setAspect',
  'mpv:setAudioPreset',
  'subtitle:search',
  'subtitle:mountOnline',
  'subtitle:pickLocal',
  'subtitle:mountPath',
  'subtitle:setDelay',
  'subtitle:getDelay',
  'subtitle:state',
  'subtitle:reset',
  'subtitle:hudFocus',
  'mpv:diagProps',
  'mpv:diagScreenshot',
  'fx:get',
  'fx:set',
  'fx:reset',
  'fx:fps',
  'ui:pickLocalVideo',
  'ui:openHudMenu',
  'ui:closeMenus',
  'ui:fullscreenState',
  'ui:typingFocus',
  'hud:attach',
  'hud:state',
  'hud:menuChanged',
  'quark:login',
  'quark:status',
  'quark:logout',
  'quark:list',
  'quark:search',
  'quark:mkdir',
  'quark:resolveShare',
  'quark:browseShare',
  'quark:playShare',
  'quark:playShareFile',
  'quark:playFile',
  'quark:ownerTag',
  'quark:selectEpisode',
  'quark:stepEpisode',
  'quark:cacheStats',
  'quark:playMeta',
  'quark:streamUrl',
  'quark:setQuality',
  'quark:cacheConfig',
  'quark:setCacheConfig',
  'quark:cleanLocal',
  'quark:cleanCloud',
  'live:catalog',
  'live:playMeta',
  'live:playChannel',
  'live:stepChannel',
  'live:stop',
  'live:hideNow',
  'stage:hideHud',
  'stage:wakeHud',
  'stage:toggleFullscreen',
  'stage:click',
  'stage:doubleClick',
  'stage:escape',
  'live:setVolume',
  'live:togglePause',
  'stage:sidePanel',
  'cctv:login',
  'cctv:status',
  'cctv:logout',
  'cctv:loginWindowBox',
  'cctv:qualities',
  'cctv:setQuality',
  'live:sources',
  'live:addSource',
  'live:removeSource',
  'live:pickSourceFile',
  'live:captureFrame',
  'live:embedDiag',
  /* ---- 发现大厅（阶段 4）---- */
  'discover:list',
  'discover:search',
  'discover:detail',
  'discover:poster',
  'discover:posters',
  'discover:stats',
  'discover:panSearch',
  'discover:panSearchMore',
  'discover:panSources',
  'discover:savePanSources',
  /* ---- 观看记录 / 我的收藏（阶段 4）---- */
  'library:history',
  'library:upsertHistory',
  'library:removeHistory',
  'library:clearHistory',
  'library:resumeHint',
  'library:favorites',
  'library:addFavorite',
  'library:removeFavorite',
  'library:toggleFavorite',
  'library:stats',
  'library:trackingId',
  /* ---- 一起看（v4.5.0）---- */
  'party:state',
  'party:connect',
  'party:leave',
  'party:joinRemembered',
  'party:updateConfig',
  'party:updateSavedRoom',
  'party:removeSavedRoom',
  'party:setHostOnly',
  'party:sendChat',
  'party:syncAfterMediaReady',
  'party:pushCurrentMedia',
  'party:skipBarrier',
  'party:pullAnchor',
  'party:abortPendingSync',
  'party:executeRemoteSync',
  'hud:selectEpisode',
  'hud:playBrowsedEpisode',
] as const;

/* ============================================================
   主 → 渲染 的单向事件（推送，不是 request/response）
   ============================================================ */

export interface IpcEvents {
  /** 播放状态变化（节流后推送，~4Hz）。**主窗口与 HUD 都订阅** */
  'evt:state': PlaybackState;
  /** 全屏进出。**主窗口与 HUD 都订阅** */
  'evt:fullscreen': FullscreenState;
  /** HUD 显隐（渲染层据此做淡入淡出，不必自己计时） */
  'evt:hudVisible': boolean;
  /** 主窗口控制条点了「倍速/画质/音轨/字幕」→ 转给 HUD 弹菜单 */
  'evt:openMenu': HudMenuRequest;
  /** 关菜单（Esc / 点到别处） */
  'evt:closeMenu': null;
  /** HUD 刚显示时补一份完整快照（轨道列表等） */
  'evt:snapshot': HudSnapshot;
  /** 未捕获错误（界面弹白话提示） */
  'evt:error': string;
  /**
   * 窗口态 Esc → 请求关闭当前播放（停播 + 清缓存 + 回文件列表）。
   * 由主进程的 `actEscape()` 第三段语义发出（mpv/HUD/主窗/CCTV 四层共用）。
   */
  'evt:closePlayback': null;
  /**
   * **转码档位异步到货**（v3.3.0）。
   *
   * `file/download` 起播后后台还会去 `file/v2/play` 补拉转码档；
   * 拿到就推这条事件，界面立刻把画质菜单从「只有原画」更新成
   * 「原画 + 4K/2K/1080P/720P/流畅」，不用重开这一集。
   */
  'evt:quarkQuality': { readonly qualities: readonly { readonly id: string; readonly label: string }[]; readonly selectedQuality: string };
  /**
   * **更新模块状态变化**（v3.5.0）。
   *
   * 每次变化推一份**完整快照**（不是增量）：7 个相位 + 进度字段一起走，
   * 渲染层不需要合并、也不会因为乱序而显示错误状态。
   */
  'evt:updateState': UpdateState;
  /**
   * **补帧/画质配置被主进程改写**（v3.8.1）。
   *
   * 典型场景：丢帧熔断自动降档（`fps60 → cinema2x → adaptive → off`）、
   * 4K 硬保护把 `cpu-mci` 改成 `gpu-smooth`。这些改写**必须**让界面知道，
   * 否则会出现"实际在跑轻量防抖、按钮却还死亮着 60 帧"的分裂状态。
   *
   * 推的是**完整 FxSettings 快照**（不是增量），渲染层直接 `setFx`。
   */
  'evt:fx': FxSettings;
  /**
   * **流式搜盘增量首包**（v4.2.5）。
   *
   * 任意通道/源一拿到结果就推一次：`items` 是**合并去重后的全量**（不是增量），
   * 前端直接整表替换即可 —— 不清空已显示条目、不跳滚动条。
   * `done=false` 时列表底部显示「已找到 X 条，正在继续补充更多源…」。
   */
  'evt:panPartial': PanPartialEvent;
  /** 一起看状态完整快照（v4.5.0） */
  'evt:watchParty': import('./watch-party').WatchPartyState;
  /** 一起看远端动作事件（换片/暂停/切台/加入/聊天） */
  'evt:watchPartyEvent': import('./watch-party').WatchPartyRemoteEvent;
}

/** 流式搜盘的增量推送载荷（v4.2.5） */
export interface PanPartialEvent {
  /** 前端发起搜索时拿到的递增 id；与当前不一致就整包丢弃 */
  readonly searchId: number;
  readonly query: string;
  readonly items: readonly import('./discover').PanResource[];
  /** 已汇总的源统计（含失败原因） */
  readonly sources: readonly import('./discover').PanSourceStat[];
  /** 本轮是否还有通道在补 */
  readonly done: boolean;
  /** 首个通道返回的毫秒数（仅首包含，界面可显示"0.3s 首屏"） */
  readonly firstMs?: number;
  readonly cached?: boolean;
  readonly weak?: boolean;
}

export type IpcEventName = keyof IpcEvents;

export const IPC_EVENTS: readonly IpcEventName[] = [
  'evt:state', 'evt:fullscreen', 'evt:hudVisible',
  'evt:openMenu', 'evt:closeMenu', 'evt:snapshot', 'evt:error', 'evt:closePlayback',
  'evt:quarkQuality', 'evt:updateState', 'evt:fx', 'evt:panPartial',
  'evt:watchParty', 'evt:watchPartyEvent',
] as const;

/* ============================================================
   各通道用到的具体结构
   ============================================================ */

export interface AppInfo {
  readonly version: string;
  readonly electron: string;
  readonly platform: string;
  readonly mpv: MpvAvailability;
  /** 运行时日志文件绝对路径（真机排障一眼定位） */
  readonly logPath?: string;
}

export interface MpvAvailability {
  readonly ok: boolean;
  readonly exe: string;
  readonly version: string;
  readonly reason?: string;
}

export interface PickResult {
  readonly canceled: boolean;
  readonly path?: string;
  readonly name?: string;
}

export interface FullscreenState {
  readonly fullscreen: boolean;
  readonly hudVisible: boolean;
  /** 是否有展开的 HUD 菜单（有菜单时 HUD 不许自动隐藏） */
  readonly menuOpen: boolean;
}

/** 夸克播放的实时态（给 HUD 画质菜单 + 缓存/缓冲显示用） */
/** v3.3.0：实时帧率信息（界面用白话展示补帧效果） */
export interface FxFpsInfo {
  /** 片源声明帧率（mpv `container-fps`）；未知 0 */
  readonly sourceFps: number;
  /** 实际输出帧率（mpv `estimated-vf-fps` 标称值）；未知 0 */
  readonly outputFps: number;
  /**
   * **实时有效帧率**（v4.0.2）：`max(0, 标称输出帧率 − 每秒丢帧)`，
   * 500ms 采样一次。卡顿时读数会真的掉下来（不再永远是 60.0）；
   * 暂停时为 0（界面显示「暂停」）。
   */
  readonly realFps?: number;
  /** 每秒丢帧速率（500ms 窗口，v4.0.2） */
  readonly dropsPerSec?: number;
  /** 当前是否暂停（v4.0.2，帧率读数显示「暂停」） */
  readonly paused?: boolean;
  /** 以实时帧率算的补帧增量（卡顿时变小，v4.0.2） */
  readonly realDeltaFrames?: number;
  /**
   * **补帧增量**（v3.8.0）：`outputFps - sourceFps`，相差 < 2 时记 0。
   * 界面 `+X 帧` 直接用它（轻量重采样不会改变这个值，所以必然是 0）。
   */
  readonly deltaFrames?: number;
  /** 累计丢帧 */
  readonly droppedFrames: number;
  /** 解码器丢帧 */
  readonly decoderDropped: number;
  /** 当前生效引擎 id（v3.8.0） */
  readonly engine?: string;
  /** 当前生效引擎中文名；未补帧为 null */
  readonly engineLabel?: string | null;
  /**
   * **实际是否在真补帧**（v3.8.0）。
   *
   * 与请求值不同：开关在「开」但片源 ≥48fps 时会被自动跳过，
   * 或降级成轻量模式（+0 帧）时也为 `false` —— 界面不该说"补帧已开"。
   */
  readonly smoothMotion: boolean;
  /** 处于轻量模式（有引擎但 +0 帧，v3.8.0） */
  readonly lightMode?: boolean;
  /**
   * 开关在「开」但因高帧率片源而被跳过（v3.5.1）。
   * 界面据此显示「已是高帧率，无需补帧」。
   */
  readonly smoothSkippedByHighFps?: boolean;
  /** 保护降级原因（非空时界面顶部显示白话提示，v3.8.0） */
  readonly downgradeReason?: string;
  /** 已经排好的白话文案，界面直接显示 */
  readonly text: string;
  /** 左上角 OSD 用的紧凑文案（如 `24 → 60 fps (+36 · 显卡光流)`） */
  readonly compact?: string;
}


export interface QuarkPlayMeta {
  /** 片名里的分享 id（诊断用，不含凭据） */
  readonly shareId?: string;
  /**
   * **当前播放的片名**（v4.2.1）。
   *
   * HUD 顶部与「在线搜字幕」的预填词都用它 —— 旧实现只能退到 `mpv.getTitle()`，
   * 而那串是 `http://127.0.0.1:...` 流地址，搜字幕必然 0 条。
   */
  readonly title: string;
  /** 当前集下标（0-based） */
  readonly index: number;
  readonly total: number;
  /** 画质档位（第一档永远是「原画（会员直链）」） */
  readonly qualities: readonly { readonly id: string; readonly label: string }[];
  /** 当前选中的画质 id（原画就是 'original'） */
  readonly selectedQuality: string;
  /** 本地滚动缓存：会话已缓存字节 */
  readonly cacheBytes: number;
  /** 缓存上限 */
  readonly cacheMaxBytes: number;
  /** 缓存命中字节 / 已吐出字节（界面算命中率） */
  readonly hitBytes: number;
  readonly servedBytes: number;
  /** 正在飞的上游连接数（必须 ≤ upstreamLanes） */
  readonly inflight: number;
  /** 下载速度（字节/秒，由主进程两次采样算） */
  readonly speedBps: number;
  /**
   * **当前有效的上游并发路数**（v3.3.0：正常 4 路，限流时 2 路）。
   * 界面直接展示「上游 4 路」，让用户看得见 4 路并发预读是否真的在跑。
   */
  readonly upstreamLanes: number;
  /** 是否处于限流降并发状态 */
  readonly throttled: boolean;
}

/** HUD 一次性拿到的全部渲染数据 */
export interface HudSnapshot {
  readonly state: PlaybackState;
  readonly tracks: readonly MediaTrack[];
  readonly title: string;
  readonly fullscreen: boolean;
  readonly menuOpen: boolean;
  /** v4.6.6：全屏选集面板 —— 当前剧集列表、选中下标与夸克分享目录上下文 */
  readonly episodes?: readonly ShareEpisode[];
  readonly epIndex?: number;
  readonly shareBrowse?: ShareBrowseContext | null;
  /** HUD 在屏幕上的可见矩形（物理像素），HUD 自己按它排版 */
  readonly rect: PhysicalRect;
  readonly engine: EngineKind | null;
  /** 夸克播放时的额外信息（本地视频为 undefined） */
  readonly quark?: QuarkPlayMeta;
  /** 直播播放时的额外信息（点播为 undefined） */
  readonly live?: LivePlayMeta;
}

/* ============================================================
   直播（阶段 3）：央视 18 台 + 精选卫视 + 自定义源
   ============================================================ */

/** 源类型：央视内嵌 / 精选卫视（走 mpv）/ 自定义（走 mpv） */
export type LiveSourceKind = 'cctv' | 'satellite' | 'custom';

/** 一档清晰度（央视播放器给的档位） */
export interface LiveQuality {
  /** 档位 id（播放器内部标识，切档时原样传回） */
  readonly id: string;
  /** 展示名：原画 / 蓝光 / 1080P / 超清 / 高清 / 标清 … */
  readonly label: string;
  /** 标称高度（1080 / 720 / 0=未知） */
  readonly height: number;
  /** 是否需要登录才可看（未登录时这一档不可选） */
  readonly requiresLogin: boolean;
  /** 是否是当前选中的档 */
  readonly selected: boolean;
}

/** 一个可播的直播频道 */
export interface LiveChannel {
  /** 全局唯一 id（源内唯一即可，界面用它做 key） */
  readonly id: string;
  readonly name: string;
  readonly kind: LiveSourceKind;
  /** 央视频道的官网 slug（如 `cctv1` / `cctvjilu`）；非央视留空 */
  readonly slug?: string;
  /** mpv 要播的地址（卫视/自定义）；央视留空（走内嵌页） */
  readonly url?: string;
  /** 多线路备用地址（自定义源同名合并时保留） */
  readonly urls?: readonly string[];
  /** 频道专属 HTTP 请求头（来自 #EXTVLCOPT 等） */
  readonly headers?: Readonly<Record<string, string>>;
  /** 分组（`#genre#` 里的名字 / 「央视」「卫视」/ 自定义源名） */
  readonly group: string;
  /** 台标文字（界面画圆形占位用，取名字前 2 字） */
  readonly short: string;
  /** 是否可用（解析失败/失效的源标 false，界面置灰） */
  readonly available: boolean;
}

/** 自定义源的持久化记录 */
export interface LiveSourceRecord {
  readonly id: string;
  /** 用户给这条源起的名字 */
  readonly name: string;
  /** 网络地址或本地绝对路径 */
  readonly target: string;
  /** 来源类型 */
  readonly origin: 'url' | 'file';
  /** 解析出的频道数 */
  readonly channelCount: number;
  /** 添加时间（epoch ms） */
  readonly addedAt: number;
  /** 解析失败时的白话原因（可用但 0 频道时为 undefined） */
  readonly error?: string;
}

/** 添加源的入参 */
export interface AddLiveSourceInput {
  /** 网络地址（http/https），与 filePath 二选一 */
  readonly url?: string;
  /** 本地文件绝对路径（.m3u/.m3u8/.txt） */
  readonly filePath?: string;
  /** 可选显示名 */
  readonly name?: string;
}

/** 直播播放态（HUD/界面显示） */
export interface LivePlayMeta {
  readonly channelId: string;
  readonly channelName: string;
  readonly kind: LiveSourceKind;
  /** 频道总数 / 当前下标（HUD 上/下一台用） */
  readonly index: number;
  readonly total: number;
  /** 央视：播放器给的档位列表（卫视/自定义为空） */
  readonly qualities: readonly LiveQuality[];
  /** 当前档 id（非央视为空串） */
  readonly qualityId: string;
  /** 央视登录态 */
  readonly loggedIn: boolean;
  /** 真实画面尺寸（来自 `<video>.videoWidth/Height`；未知为 0） */
  readonly videoWidth: number;
  readonly videoHeight: number;
  /** 音频是否被官网静音（正常应为 false） */
  readonly muted: boolean;
  /** 音量（0~100，全工程统一单位） */
  readonly volume: number;
  /** 实时暂停状态（央视内嵌 / mpv 统一权威值） */
  readonly paused?: boolean;
}

/** 央视账号状态 */
export interface CctvAccountStatus {
  readonly loggedIn: boolean;
  /** 昵称/账号标识（拿不到就空串，绝不显示手机号全号） */
  readonly nickname: string;
  /** 白话原因（未登录/检测中） */
  readonly reason?: string;
}
/** 切换清晰度的结果 */
export interface LiveQualitySwitchResult {
  readonly ok: boolean;
  readonly qualityId: string;
  readonly label: string;
  /** 白话失败原因 */
  readonly error?: string;
}

/**
 * HUD 上的菜单种类。
 *
 * `enhance`（v3.3.0）：画面增强面板（补帧/锐化/超分/去色带/色彩/HDR）。
 * 它和其它菜单一样**必须画在 HUD 上** —— mpv 原生窗口会盖住主窗口的 HTML。
 */
export type HudMenuKind = 'speed' | 'quality' | 'audio' | 'subtitle' | 'enhance' | 'episodes';

/* ============================================================
   夸克网盘（阶段 2）
   ============================================================ */

/** 账号状态（每次都从主进程现算，不缓存过期值） */
export interface QuarkAccountStatus {
  readonly loggedIn: boolean;
  readonly nickname: string;
  readonly vip: boolean;
  /** 已用容量（字节）；未知为 -1 */
  readonly usedBytes: number;
  /** 总容量（字节）；未知为 -1 */
  readonly totalBytes: number;
  /** 不可用时的白话原因（未登录 / 凭证失效 / 风控中） */
  readonly reason?: string;
  /**
   * **状态刷新中**：本地凭证是好的，但这次没问到远端（网络抖动 / 接口 500 / 字段变化）。
   *
   * 它与 `loggedIn:false` 是**互斥**语义：
   *   · `stale:true` + `loggedIn:true` → 界面照常进网盘，只在角落轻提示"状态刷新中"；
   *   · `loggedIn:false` → 真的失效，要重新扫码。
   * 「网络波动被误判成未登录」是这个字段要挡掉的线上问题。
   */
  readonly stale?: boolean;
}

/** 网盘里的一个条目 */
export interface QuarkEntry {
  /** 文件 id（fid）；目录也有 fid */
  readonly fid: string;
  /** 父目录 fid（v5.0.3：网盘搜索与 41017 自转存直开用于精准恢复同目录选集） */
  readonly pdirFid?: string;
  readonly name: string;
  readonly isDir: boolean;
  readonly sizeBytes: number;
  /** 修改时间（epoch ms）；未知为 0 */
  readonly modifiedAt: number;
  /** 是否视频（按扩展名判定） */
  readonly isVideo: boolean;
  /** 是否字幕 */
  readonly isSubtitle: boolean;
  /** v5.1.3：夸克列表接口自带的预览封面 URL（零额外 API 请求） */
  readonly thumbnail?: string;
  /** v5.1.3：夸克列表接口自带的视频时长（秒） */
  readonly durationSec?: number;
  /**
   * 分享条目的 `share_fid_token`（**只在分享列表里有**）。
   *
   * 转存接口必须原样带回这个 token，少了它夸克会返回 400/转存失败。
   * 之前 `toEntry` 没映射它 → `fid_token_list` 全是空串，是一个只在真机上炸的 bug。
   */
  readonly shareFidToken?: string;
}

/** 目录列表 */
export interface QuarkListing {
  /** 当前目录 fid（「我的网盘」根为 '0'） */
  readonly fid: string;
  /** 面包屑（从根到当前），用于界面导航 */
  readonly crumbs: readonly { readonly fid: string; readonly name: string }[];
  readonly entries: readonly QuarkEntry[];
}

/** 一个可播项（分享解析或网盘浏览的结果） */
export interface ShareEpisode {
  /** 在分享/网盘里的原始 fid */
  readonly fid: string;
  readonly name: string;
  readonly sizeBytes: number;
  /** 自然集数（解析不出来为 0） */
  readonly episode: number;
  /** v5.1.3：视频预览封面（经本地缓存代理或直链，零额外夸克 API 请求） */
  readonly thumbnail?: string;
  /** v5.1.3：视频时长（秒） */
  readonly durationSec?: number;
  /** 同目录匹配到的字幕（文件名，可能为空） */
  readonly subtitleName?: string;
  readonly subtitleFid?: string;
}

/**
 * 分享解析结果。
 *
 * `kind` 决定「零多余点击」的分流：
 *  · `single` —— 只有一部正片：直接转存→拉直链→进播放页，**不弹确认框**
 *  · `series` —— 多集：全集列表进右侧选集栏，只转存并起播第 1 集
 *  · `empty`  —— 没解析出可播项（附白话原因）
 */
export interface ShareResolution {
  readonly kind: 'single' | 'series' | 'empty';
  /** 解析出的分享 id（pwd_id） */
  readonly shareId: string;
  /** 提取码（没有则空串） */
  readonly passcode: string;
  /** 分享标题（用于 HUD 片名） */
  readonly title: string;
  readonly episodes: readonly ShareEpisode[];
  /** kind==='empty' 时的白话原因 */
  readonly reason?: string;
  /** 解析过程中被过滤掉的广告/垃圾文件名（界面可折叠显示，便于用户知情） */
  readonly filtered: readonly string[];
}

/** 起播请求：可以不传 episodes（由主进程用上次解析结果） */
export interface SharePlayRequest {
  readonly rawText: string;
  /**
   * **快速模式**（搜盘「直接播放」传 true）。
   *
   * 搜盘站点给的分享大量是几百条的大合集；完整展开要几十次限速请求，
   * 真机实测 2 分钟还没出画。快速模式下拿到第一个可播视频就停（1~2 次请求）。
   */
  readonly fast?: boolean;
  /** 上层已知的权威片名（发现页豆瓣片名 / 观影历史片名），防止 `2026.2160p...mkv` 覆盖展示名与字幕检索词 */
  readonly titleHint?: string;
  /** 多集分享续播时指定目标集下标 */
  readonly episodeIndex?: number;
  /** 一起看同步精确匹配同一文件 fid（优先于 episodeIndex） */
  readonly episodeFid?: string;
  /** 跨端兜底：按规范化文件名匹配同一集（sourceShareFid 未命中时使用） */
  readonly episodeName?: string;
}

/** 分享目录里的一个子文件夹（按需懒加载浏览，类似安卓版选集弹窗） */
export interface ShareBrowseFolder {
  readonly fid: string;
  readonly name: string;
}

/** 分享目录里的一个可播视频文件（带转存所需 shareFidToken 与同目录配对字幕） */
export interface ShareBrowseFile extends ShareEpisode {
  readonly shareFidToken: string;
  readonly subtitleFidToken?: string;
}

/** 分享浏览的面包屑项 */
export interface ShareBrowseCrumb {
  readonly fid: string;
  readonly name: string;
}

/** `quark:browseShare` 入参 */
export interface ShareBrowseRequest {
  /** 分享链接/文案/裸 shareId（首次打开必填；翻子目录时可只传 shareId + stoken） */
  readonly rawText?: string;
  readonly shareId?: string;
  readonly passcode?: string;
  readonly stoken?: string;
  /** 目标目录 fid（默认 '0' 根目录） */
  readonly pdirFid?: string;
  /** 已有面包屑（钻进子目录时由前端回传，便于拼接完整路径） */
  readonly crumbs?: readonly ShareBrowseCrumb[];
  /** 进入子目录时的文件夹名 */
  readonly folderName?: string;
  /** 强制跳过内存缓存 */
  readonly force?: boolean;
  /** 禁用根目录单文件夹自动穿透（显式点返回根目录时用） */
  readonly noAutoUnwrap?: boolean;
}

/** 分享单层目录浏览结果（零转存、只读懒加载） */
export interface ShareBrowsePage {
  readonly shareId: string;
  readonly passcode: string;
  readonly stoken: string;
  readonly shareTitle: string;
  readonly author: string;
  readonly pdirFid: string;
  readonly crumbs: readonly ShareBrowseCrumb[];
  readonly folders: readonly ShareBrowseFolder[];
  readonly videos: readonly ShareBrowseFile[];
  readonly filteredCount: number;
}

/** 播放页右侧选集栏复用的分享目录上下文（支持播放中切文件夹） */
export interface ShareBrowseContext {
  readonly shareId: string;
  readonly passcode: string;
  readonly stoken: string;
  readonly shareTitle: string;
  readonly author: string;
  readonly pdirFid: string;
  readonly crumbs: readonly ShareBrowseCrumb[];
  readonly folders: readonly ShareBrowseFolder[];
}

/** 从文件夹/选集浏览器指定播放某目录里的第 index 个视频 */
export interface SharePlayFileRequest {
  readonly shareId: string;
  readonly passcode: string;
  readonly stoken: string;
  readonly shareTitle: string;
  readonly author?: string;
  /** 上层豆瓣/搜索片名提示 */
  readonly titleHint?: string;
  readonly pdirFid: string;
  readonly crumbs: readonly ShareBrowseCrumb[];
  readonly folders: readonly ShareBrowseFolder[];
  readonly videos: readonly ShareBrowseFile[];
  readonly index: number;
  /** v5.0.0：历史续播快路标记（true 时保留历史断点续播，不按切集重置到 00:00） */
  readonly resumeHistory?: boolean;
}

/** 从「我的网盘」起播文件（支持携带同目录上下文构建选集与一起看同步） */
export interface OwnFilePlayRequest {
  readonly fid: string;
  readonly pdirFid?: string;
  readonly dirName?: string;
  /** 完整目录面包屑栈，用于穿透 `Season 1`/`001-176` 等弱目录名提取真实剧名 */
  readonly crumbs?: readonly { readonly fid: string; readonly name: string }[];
  readonly fileName?: string;
  readonly siblings?: readonly QuarkEntry[];
  readonly syncShareMeta?: {
    readonly shareId: string;
    readonly passcode: string;
    readonly ownerTag?: string;
    readonly batchIndex?: number;
  };
}

/** 播放自己网盘文件时的上下文（供一起看自动临时分享与同账号零转存直连） */
export interface OwnDrivePlayContext {
  readonly fid: string;
  readonly pdirFid: string;
  readonly fileName: string;
  readonly dirName?: string;
  readonly siblingVideoFids?: readonly string[];
  readonly ownerTag?: string;
  readonly syncShareId?: string;
  readonly syncPasscode?: string;
  /** >50 集分批临时分享中的批内下标（避免广播全目录下标 >=50 导致收端越界） */
  readonly syncBatchIndex?: number;
}

export interface SharePlayResult {
  readonly ok: boolean;
  /** 实际起播的那一集在列表里的下标 */
  readonly index: number;
  readonly total: number;
  readonly title: string;
  readonly episodes: readonly ShareEpisode[];
  /** 分享目录上下文（多文件夹分享时供播放页右侧选集抽屉跨文件夹切集） */
  readonly browseContext?: ShareBrowseContext;
  /** 我的网盘播放上下文（v4.6.14：一起看自动临时分享 + 同账号秒开） */
  readonly driveContext?: OwnDrivePlayContext;
  /** 本地流代理地址（给 mpv 的 URL，含会话 token）；HLS 转码流直出时为上游地址 */
  readonly streamUrl?: string;
  /** 流地址直出给 mpv 时必须带的请求头（v4.6.9：转码流不带身份会 403） */
  readonly streamHeaders?: Readonly<Record<string, string>>;
  /** 原画尺寸/码率（已知则填） */
  readonly width?: number;
  readonly height?: number;
  /** 画质选项（原画 + 转码档） */
  readonly qualities?: readonly { readonly id: string; label: string }[];
  /** 白话失败原因 */
  readonly error?: string;
  /** 本次起播的业务键（续播/去重用）：网盘文件 fid */
  readonly fid?: string;
  /** 分享链接原始文本（分享视频续播要重新解析） */
  readonly shareKey?: string;
  /**
   * **断点续播结果**（主进程判定后回传，界面据它弹 Toast）。
   * 没记录时缺省（`resume: false`）。
   */
  readonly resumeHint?: {
    readonly resume: boolean;
    readonly atSec: number;
    readonly percent: number;
    readonly currentTime: number;
    readonly duration: number;
    readonly reason: 'too-early' | 'finished' | 'invalid' | '';
  };
}

/** 缓存运行时统计（播放页/HUD 显示） */
export interface QuarkCacheStats {
  /** 当前会话占用（字节） */
  readonly sessionBytes: number;
  /** 全部会话占用（字节） */
  readonly totalBytes: number;
  /** 上限（字节） */
  readonly maxBytes: number;
  /** 已缓存的块数 */
  readonly chunks: number;
  /** 被锁定的块数（首尾 + 引用锁） */
  readonly pinnedChunks: number;
  /** 当前下载速度（字节/秒） */
  readonly speedBps: number;
  /** 正在进行的上游连接数（并发，应 ≤ QUARK_MAX_CONCURRENCY） */
  readonly inflight: number;
  /** 命中的本地字节数 / 总吐出字节数，用于界面上显示"缓存命中率" */
  readonly hitBytes: number;
  readonly servedBytes: number;
}

export type VideoAspectMode = 'auto' | '16:9' | '4:3' | 'fill' | 'stretch';
export type AudioPresetMode = 'standard' | 'vocal' | 'cinema';

export interface QuarkCacheConfig {
  /** 缓存根目录（可改到 D 盘） */
  readonly dir: string;
  /** 上限（字节）：512MB ~ 4GB */
  readonly maxBytes: number;
  /** 退播后自动清理云端 `/星幕缓存/` */
  readonly autoCleanCloud: boolean;
  /** v5.1.0：默认优先原画直链（false=默认夸克官方 4K 转码流低带宽秒开，随时可切原画） */
  readonly preferOriginal?: boolean;
}

export interface HudMenuRequest {
  readonly kind: HudMenuKind;
  /**
   * 触发按钮在 HUD 内的 DIP 坐标。
   *
   * v3.6.0：主窗口点底栏按钮时传该按钮的 `getBoundingClientRect()`，
   * HUD 据此把菜单**对齐到被点按钮的正上方**（并限制在舞台左右安全边界内）。
   * 全零表示"没有锚点"，HUD 退回默认的右侧贴边。
   */
  readonly anchorDip: DipRect;
  /**
   * 该按钮是否已经处于打开态（v3.6.0）。
   *
   * `true` = 再次点同一个按钮 → HUD 应**关闭**菜单（同键 Toggle）。
   * 主进程也拿它决定是否直接 `ui:closeMenus` 而不再推快照。
   */
  readonly toggleOff?: boolean;
}

/* ============================================================
   类型安全的调用签名（preload 与 renderer 都用它）
   ============================================================ */

export type IpcArgs<C extends IpcChannel> = IpcMap[C]['args'];
export type IpcRet<C extends IpcChannel> = IpcMap[C]['ret'];

/** preload 暴露给渲染层的最小桥（`window.star`） */
export interface StarBridge {
  invoke<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcRet<C>>;
  on<E extends IpcEventName>(event: E, cb: (payload: IpcEvents[E]) => void): () => void;
  /**
   * 拖入文件的真实磁盘路径。
   * Electron 32+ 移除了 `File.path`，必须用 `webUtils.getPathForFile`（只能在 preload 里调）。
   */
  pathForFile(file: File): string;
}
