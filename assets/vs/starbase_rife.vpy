# 星幕影院 · 显卡 AI 真补帧（VapourSynth + RIFE-ncnn-Vulkan）
#
# mpv 调用：`--vf=vapoursynth=starbase_rife_48.vpy`
# 目标帧率取**文件名里的数字**（`starbase_rife_{48,50,60}.vpy`）——
# mpv 只在 vf 字符串变化时重建滤镜链，帧率必须进文件名才会真生效。
#
# 运行时布局（resources/vs）：
#   python/   CPython 3.12 + VSScript.dll + libvapoursynth*.dll + vapoursynth 模块
#   RIFE.dll  vs-rife 插件（librife_windows_x86-64.dll 改名）
#   models/rife-v4.6_ensembleFalse/{flownet.bin,flownet.param}
#
# RIFE.dll 的路径不写死 —— mpv 进程的 PATH 里带着 vs/python 与 vs（主进程注入），
# 顺着 PATH 找到插件与其兄弟目录 models/，再显式 LoadPlugin。
#
# ============================================================================
# v4.2.4「补帧发糊」根治（真机 + RTX 4060 Laptop 实测）
#
# 旧实现在 137-140 行把一切 >1000px 宽的片源**一刀切压到 960×540**，进出 RIFE
# 又全是 `core.resize.Bilinear`，4K 输出还封顶 720P —— 原片帧与插帧一起变糊，
# 用户看到的就是"开了显卡补帧画面明显发糊"。
#
# 现在：
#   ① 流场宽度按「片源宽度 × 目标帧率」查实测表（不再一刀切），并保留环境变量
#      覆盖用于 A/B 实测；
#   ② YUV↔RGBS 与所有缩放统一 `Spline36`（旧 Bilinear 是三重揉糊的主因）；
#   ③ `_FLOW_W < _SRC_W` 时**直接以流场尺寸输出**，把放大交给 mpv 的 GPU 着色器
#      —— 旧实现用 CPU 把 540p 硬拉到 1080p/720p，48fps 下 CPU 直接压死；
#   ④ 2× 整数倍且不缩放时，**偶数原片帧无损直通**（`std.Interleave`），
#      连原片帧的 RGB↔YUV 往返软化都省掉 —— 原片帧 100% 无损锐利。
# ============================================================================
#
# v4.2.6「6 模型同台实测」结论（RTX 4060 Laptop，`tools/_rife-model-bench.cjs`）：
#   rife-v4.6_ensembleFalse 仍在综合表现上第一（1080P/4K 都跑稳 1440 流场宽，
#   GPU 峰值 45%/53%；应用内 1080@1280 GPU 均值 64~71%、零丢帧）。
#   5 个候选（v4.25-lite / v4.25 / v4.26 / v4.22-lite / v4.15-lite）更吃 GPU，
#   应用内 1280 就会掉帧或需要降到 1024/1152 —— 故**唯一保留 v4.6**。
#   模型/流场/线程可用环境变量覆盖（`_rife-model-bench.cjs` 盲测用）：
#     STARBASE_RIFE_MODEL / STARBASE_RIFE_MODEL_NUM / STARBASE_RIFE_MODEL_DIR
#     STARBASE_RIFE_FLOW_W / STARBASE_RIFE_GPU_THREAD / STARBASE_RIFE_SC
# ============================================================================

import json
import os
from fractions import Fraction

import vapoursynth as vs

core = vs.core
core.max_cache_size = 512

# ---- 目标帧率 + 片源帧率：主进程写在脚本旁边的 rife-config.json ----
# mpv 的 vapoursynth 滤镜不接受自定义参数；`video_in` 也不带 fps 元数据
# （clip.fps is None），所以两个数都由主进程量好写进来。
_cfg_fps = 0.0
_cfg_src_fps = 0.0
_cfg = {}
_here = os.path.dirname(os.path.abspath(__file__))
try:
    with open(os.path.join(_here, 'rife-config.json'), 'r', encoding='utf-8') as _f:
        _cfg = json.load(_f)
    _cfg_fps = float(_cfg.get('fps') or 0)
    _cfg_src_fps = float(_cfg.get('srcFps') or 0)
except Exception:
    _cfg_fps = 0.0
    _cfg_src_fps = 0.0

# ---- 目标帧率优先取**文件名里的数字**（starbase_rife_60.vpy）----
try:
    _stem = os.path.splitext(os.path.basename(__file__))[0]
    _tail = _stem.rsplit('_', 1)[-1]
    if _tail.isdigit() and float(_tail) > 0:
        _cfg_fps = float(_tail)
except Exception:
    pass

# ---- 沿 PATH 找 RIFE.dll（找不到就让 mpv 报错，不静默降级）----
_dll = None
for _p in (os.environ.get('PATH') or '').split(os.pathsep):
    if not _p:
        continue
    _c = os.path.join(_p, 'RIFE.dll')
    if os.path.isfile(_c):
        _dll = _c
        break

if _dll is None:
    raise RuntimeError('找不到 RIFE.dll（resources/vs 运行时缺失）')

# 插件已注册过就跳过（同一进程多次起播时会重复进来）
if not hasattr(core, 'rife'):
    core.std.LoadPlugin(path=_dll)

# model_path 是**模型文件夹本身**（里面就是 flownet.bin/param），
# 给了它就覆盖 model 编号 —— 不依赖插件的 CWD 推断。
# v4.2.6：环境变量覆盖（仅 `_rife-model-bench.cjs` 盲测用；线上走内置默认）。
_MODEL_NAME = os.environ.get('STARBASE_RIFE_MODEL') or 'rife-v4.6_ensembleFalse'
try:
    _MODEL_NUM = int(os.environ.get('STARBASE_RIFE_MODEL_NUM') or 23)
except Exception:
    _MODEL_NUM = 23
_model_dir = os.environ.get('STARBASE_RIFE_MODEL_DIR') or os.path.join(
    os.path.dirname(_dll), 'models', _MODEL_NAME)

src = video_in  # mpv 注入的输入 clip


def _ratio(target, src_fps):
    """目标帧率 → 整数倍率（插件只吃 factor_num / factor_den）。24→60 = 5/2。"""
    try:
        if not target or float(target) <= 0 or not src_fps or src_fps <= 0:
            return (2, 1)
        f = (Fraction(float(target)).limit_denominator(12)
             / Fraction(float(src_fps)).limit_denominator(12)).limit_denominator(6)
        return (min(max(1, f.numerator), 8), min(max(1, f.denominator), 4))
    except Exception:
        return (2, 1)


def _fps_of(clip):
    """片源帧率：VS 的 clip.fps 在 VFR 下为 Fraction(0,1)，只有 >0 才采纳；否则优先读 mpv 注入的 container_fps。"""
    try:
        f = clip.fps
        if f is not None:
            try:
                v = float(f.numerator) / float(f.denominator)
                if v > 0:
                    return v
            except Exception:
                v = float(f)
                if v > 0:
                    return v
    except Exception:
        pass
    try:
        v = float(globals().get('container_fps') or 0)
        return v if v > 0 else 0.0
    except Exception:
        return 0.0


def _exact_fps_frac(fps):
    """还原精确有理数帧率（23.976→24000/1001，29.97→30000/1001），避免 AssumeFPS 四舍五入破坏 _Duration 导致音画漂移。"""
    if not fps or fps <= 0:
        return (24, 1)
    if abs(fps - 24000.0 / 1001.0) < 0.025:
        return (24000, 1001)
    if abs(fps - 30000.0 / 1001.0) < 0.025:
        return (30000, 1001)
    if abs(fps - 60000.0 / 1001.0) < 0.05:
        return (60000, 1001)
    if abs(fps - round(fps)) < 0.01:
        return (max(1, int(round(fps))), 1)
    f = Fraction(float(fps)).limit_denominator(10000)
    return (max(1, f.numerator), max(1, f.denominator))


src_fps = _fps_of(src)
# video_in 没有 fps 元数据 → 用主进程量好的片源帧率兜底
if src_fps <= 0:
    src_fps = _cfg_src_fps
fn, fd = _ratio(_cfg_fps or (src_fps * 2), src_fps)

_SRC_W = int(src.width)
_SRC_H = int(src.height)


# ---- 流场宽度：按「片源宽度 + 目标帧率」查表（v4.2.5 4K 10-bit 实测）----
#
# ⚠ **v4.2.4 的整张表作废**：那批数据是在 `gpuId=-1`（ncnn 默认 device 0 =
# Intel 核显）上跑出来的！所以 1080P 才 1440 封顶、4K 也 1440 封顶。
# v4.2.5 起压测统一显式指定 `gpuId=1`（RTX 4060 Laptop），并改用 4K
# 10-bit HEVC + d3d11va-copy + spline36 的真实播放链。
#
# 判据（用户硬标准）：16 秒稳态 `estimated-vf-fps >= 46.5`、稳态新增丢帧 <= 2、
# `playedSec / wallSec >= 0.96`；在此前提下取**最高**档。
#
# 实测（`tools/_rife-16s.cjs`，GPU_ID=1，离屏 -3200-3200，gpu_thread=3）：
#
#   ┌──────────────┬───────┬─────────┬───────┬──────┬──────────┐
#   │ 片源         │ 目标  │ 流场宽  │ fps   │ 丢帧 │ 结论     │
#   ├──────────────┼───────┼─────────┼───────┼──────┼──────────┤
#   │ 4K 10bit     │ 48    │ 1728    │ 48    │ 407  │ ✗        │
#   │ 4K 10bit     │ 48    │ 1600    │ 48    │ 0/118│ ✗ 不稳   │
#   │ 4K 10bit     │ 48    │ 1536    │ 48    │ 161  │ ✗        │
#   │ 4K 10bit     │ 48    │ 1440    │ 48    │ 374  │ ✗（DWM） │
#   │ 4K 10bit     │ 48    │ 1344    │ 48    │ 0/8  │ ✗ 不稳   │
#   │ 4K 10bit     │ 48    │ 1280    │ 48    │ 0/0  │ ✅ 选中  │
#   │ 1080P        │ 48    │ 1728    │ 43.6  │ —    │ ✗ 吞吐   │
#   │ 1080P        │ 48    │ 1600    │ 48.2  │ —    │ ✗ 临界   │
#   │ 1080P        │ 48    │ 1536    │ 51.3  │ 0/0  │ ✅ 选中  │
#   │ 1080P        │ 48    │ 1440    │ 61.3  │ —    │ 备用     │
#   │ 4K 10bit     │ 60    │ 1024    │ 39    │ —    │ ✗ 吞吐   │
#   │ 4K 10bit     │ 60    │ 960     │ 57    │ —    │ ✗ 临界   │
#   │ 4K 10bit     │ 60    │ 896     │ 61.3  │ —    │ ✅ 选中  │
#   └──────────────┴───────┴─────────┴───────┴──────┴──────────┘
#
# 另：4K 10-bit 进 RIFE 的降采样改用 `Bicubic`（`_DOWN`，见下）——
# Spline36 在 4K→1280 上多吃 ~15% CPU，肉眼差异远小于换来的帧率余量。
#
# v4.2.6 复核（6 模型同台，`tools/_rife-model-bench.cjs`）：
#   · 独立探针里 v4.6 在 1080P/4K 都能跑稳 1440（GPU 峰值 45%/53%）；
#   · **应用内**（Electron+HUD 常驻开销）v4.6 1080@1440 GPU 均值 88/峰值 100、
#     丢 100 帧，而 1280 均值 64~71/峰值 89~97、零丢帧 —— 所以 1080@48 仍取 1280；
#   · 4K@48 取保守的 1280（真机 4K 片源解码负载比测试片更高，留余量）。
#   · 队列参数 A/B（应用内）：(gpu_thread=3, buffered=8, concurrent=4) 最优，
#     12/2 队列会把播放拖慢到 0.55~0.62；故保持不变。
_FLOW_TABLE = (
    # (片源宽下限, 片源宽上限, 目标帧率上限, 流场宽)  流场宽 0 = 原生 1:1
    (0,    1000,  999, 0),
    # v4.2.5：1536 在**应用内**（Electron 渲染进程 + HUD 同抢 GPU）实测
    # playedRate=0.913 —— 独立探针是 1.0，差的正是宿主进程的常驻开销。
    # 降到 1280 后应用内复测达标，仍是"满足硬标准的最高档"。
    (1000, 2000,  48,  1280),   # 1080P 级 + ≤48fps
    (1000, 2000,  999, 1152),   # 1080P 级 + 60fps
    (2000, 99999, 48,  1280),   # 4K 级 + ≤48fps（10-bit 实测最高稳定）
    (2000, 99999, 999, 896),    # 4K 级 + 60fps
)

_FLOW_W = 0
try:
    if os.environ.get('STARBASE_RIFE_FLOW_W'):
        _FLOW_W = int(os.environ['STARBASE_RIFE_FLOW_W'])
    else:
        _fps_key = _cfg_fps or (_cfg_src_fps * 2 if _cfg_src_fps else 48)
        for _wmin, _wmax, _fmax, _fw in _FLOW_TABLE:
            if _wmin <= _SRC_W < _wmax and _fps_key <= _fmax:
                _FLOW_W = _fw
                break
except Exception:
    _FLOW_W = 0

# 0 或 >= 片源宽 → 原生 1:1（不缩放）
if _FLOW_W <= 0 or _FLOW_W >= _SRC_W - 2:
    _FLOW_W = _SRC_W
_FLOW_W = max(320, min(_FLOW_W, _SRC_W))
_FLOW_H = int(round(_SRC_H * (_FLOW_W / float(_SRC_W)))) // 2 * 2
_SCALE_FLOW = _FLOW_W < _SRC_W - 2

# ---- RIFE 的 uhd 开关 ----
# `uhd=True` 让插件在**半分辨率光流**上跑：插出来的帧仍是全分辨率
# （用全分辨率源帧做 warping），只是光流精度略降 —— 画质损失几乎不可见，
# 算力却省一半。上面整张实测表都是 `uhd=1` 跑出来的，所以默认就是 True；
# 环境变量可覆盖（A/B 实测用）。
try:
    _uhd_env = int(os.environ.get('STARBASE_RIFE_UHD') or -1)
    _uhd = bool(_uhd_env == 1) if _uhd_env >= 0 else True
except Exception:
    _uhd = True

# 诊断钩子：STARBASE_RIFE_DEBUG=1 才写一行到脚本旁 rife-debug.log
if os.environ.get('STARBASE_RIFE_DEBUG'):
    try:
        with open(os.path.join(_here, 'rife-debug.log'), 'a', encoding='utf-8') as _dbg:
            _dbg.write('cfg=%.3f src_fps=%.3f clip_fps=%r ratio=%d/%d uhd=%s flow=%dx%d scale=%s\n'
                       % (_cfg_fps, src_fps, getattr(src, 'fps', None), fn, fd, str(_uhd),
                          _FLOW_W, _FLOW_H, str(_SCALE_FLOW)))
    except Exception:
        pass

# 算力分配：VS 自己默认吃满所有核，会和 mpv 解码抢核（1080P 丢帧暴涨的主因之一）
if not os.environ.get('STARBASE_RIFE_VS_THREADS'):
    try:
        core.num_threads = max(2, min(8, (os.cpu_count() or 8) - 4))
    except Exception:
        pass
_gpu_thread = 3
try:
    _gpu_thread = max(1, int(os.environ.get('STARBASE_RIFE_GPU_THREAD') or 3))
except Exception:
    _gpu_thread = 3
# **场景切换检测（v4.2.6：默认关）**。
# 插件的 `sc=True` 只在源帧带 `_SceneChangeNext` 时才生效（要挂
# `core.misc.SCDetect`），而随包运行时只含 resize/std/text —— 没有
# SCDetect，开 `sc` 是空转（应用内 A/B 实测 sc=0/1 帧时间完全一致）。
# 所以默认 False，环境变量 `STARBASE_RIFE_SC=1` 仍可手动开。
_sc = os.environ.get('STARBASE_RIFE_SC') == '1'
# **Vulkan 设备选择**（v4.0.2）：双显卡笔记本上 device 0 往往是核显，
# RIFE 建在核显上会"能跑但每秒十几帧"——真机必须显式选独显。
_gpu_id = -1
try:
    _gpu_id = int(os.environ.get('STARBASE_RIFE_GPU_ID') or -9999)
except Exception:
    _gpu_id = -9999
if _gpu_id == -9999:
    # 主进程探测出的独显下标（rife-config.json 的 gpuId）；拿不到就走 ncnn 默认
    try:
        _gpu_id = int((_cfg or {}).get('gpuId', -1))
    except Exception:
        _gpu_id = -1

# ---- 进 RIFE：YUV → RGBS（+ 必要时的降采样）----
# `Spline36` 取代 `Bilinear`：Bilinear 是三重揉糊里最伤细节的一环，
# 一次 1920→960 的 Bilinear 降采样就能把字幕边缘糊成灰边。
# 只做格式转换（不缩放）时 zimg 不走缩放核，Spline36 与 Bilinear 等价成本。
# ---- 动态跟随源片色彩矩阵（修复 4K HDR BT.2020 被硬写 709 导致偏色/发灰）----
_matrix_s = '709'
try:
    _m_prop = src.get_frame(0).props.get('_Matrix', None)
    if _m_prop == 9:
        _matrix_s = '2020ncl'
    elif _m_prop == 10:
        _matrix_s = '2020cl'
    elif _m_prop == 5:
        _matrix_s = '470bg'
    elif _m_prop == 6:
        _matrix_s = '170m'
    elif _m_prop == 1:
        _matrix_s = '709'
except Exception:
    _matrix_s = '709'

_rgb_kwargs = {'format': vs.RGBS, 'matrix_in_s': _matrix_s}
# 4K 10-bit 真机：Spline36 降采样在拷贝回 GPU 前极吃 CPU（48fps 下掉到 30 帧），
# Bicubic 成本约一半且 4K→1280 的肉眼差异远小于帧率收益。
# **只有 4K 级降采样才降级**（1080P→1536 仍是 Spline36，实测零丢帧）。
_DOWN = (os.environ.get('STARBASE_RIFE_DOWN') or 'auto')
_down_fn = getattr(core.resize, _DOWN if _DOWN in ('Spline36', 'Bicubic', 'Bilinear', 'Lanczos') else 'Spline36')
if _DOWN == 'auto' and _SRC_W >= 2000:
    _down_fn = core.resize.Bicubic
if _SCALE_FLOW:
    rgb = _down_fn(src, width=_FLOW_W, height=_FLOW_H, **_rgb_kwargs)
else:
    rgb = core.resize.Spline36(src, **_rgb_kwargs)

_rife_kwargs = dict(
    model=_MODEL_NUM,    # v4.2.6：默认 23 = rife-v4.6_ensembleFalse，随内置模型走
    factor_num=fn,
    factor_den=fd,
    model_path=_model_dir,
    gpu_thread=_gpu_thread,
    uhd=_uhd,
    sc=_sc,             # 场景切换检测：转场不做无意义插帧
)
if _gpu_id >= 0:
    _rife_kwargs['gpu_id'] = _gpu_id

if os.environ.get('STARBASE_RIFE_DEBUG'):
    try:
        with open(os.path.join(_here, 'rife-debug.log'), 'a', encoding='utf-8') as _dbg:
            _dbg.write('gpu_id=%d gpu_thread=%d sc=%s uhd=%s vs_threads=%s\n'
                       % (_gpu_id, _gpu_thread, str(_sc), str(_uhd), str(getattr(core, 'num_threads', '?'))))
    except Exception:
        pass

interp = core.rife.RIFE(rgb, **_rife_kwargs)

if _SCALE_FLOW:
    # ---- 降采样管线：**以流场尺寸输出**，放大交给 mpv 的 GPU 着色器 ----
    # 旧实现用 CPU 把 540p 拉到 1080p（48fps 下搬 ~25MB/帧，realFps 只剩 16）；
    # 现在只做同尺寸的格式转换（RGBS → 原格式），零缩放、零大块内存搬运。
    out = core.resize.Spline36(interp, format=src.format.id, matrix_s=_matrix_s)
else:
    # ---- 原生 1:1 管线 ----
    interp_yuv = core.resize.Spline36(interp, format=src.format.id, matrix_s=_matrix_s)
    # 2× 整数倍：**偶数原片帧无损直通**（仅当 src_fps > 0 有可靠 AssumeFPS 时启用，
    # 否则偶数原帧保留原 _Duration、奇数帧为半时长会导致总时长拉长 50%）。
    if fn == 2 and fd == 1 and src_fps > 0:
        out = core.std.Interleave([src, interp_yuv[1::2]])
    else:
        out = interp_yuv

if src_fps > 0:
    _in_num, _in_den = _exact_fps_frac(src_fps)
    out = core.std.AssumeFPS(out, fpsnum=_in_num * fn, fpsden=_in_den * fd)
out.set_output()
