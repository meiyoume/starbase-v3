# 星幕影院 · 显卡 AI 真补帧（VapourSynth + RIFE-ncnn-Vulkan）
#
# mpv 调用：`--vf=vapoursynth=starbase_rife.vpy:rifeFps=60:uhd=0`
# mpv 会把滤镜参数作为**全局变量**注进本脚本：`rifeFps` / `uhd`。
#
# 运行时布局（resources/vs）：
#   python/   CPython 3.12 + VSScript.dll + libvapoursynth*.dll + vapoursynth 模块
#   RIFE.dll  vs-rife 插件（librife_windows_x86-64.dll 改名）
#   models/rife-v4.6_ensembleFalse/{flownet.bin,flownet.param}
#
# RIFE.dll 的路径不写死 —— mpv 进程的 PATH 里带着 vs/python 与 vs（主进程注入），
# 顺着 PATH 找到插件与其兄弟目录 models/，再显式 LoadPlugin。

import json
import os
import sys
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
# mpv 只在 vf 字符串变化时重建滤镜链，帧率写进文件名才能保证切换档位真生效；
# 配置里那份只作兜底（文件名不带数字时）。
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
_model_dir = os.path.join(os.path.dirname(_dll), 'models', 'rife-v4.6_ensembleFalse')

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
    """片源帧率：VS 的 clip.fps 是 Fraction；拿不到就用 mpv 注入的 container_fps。"""
    try:
        f = clip.fps
        if f is not None:
            try:
                return float(f.numerator) / float(f.denominator)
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


src_fps = _fps_of(src)
# video_in 没有 fps 元数据 → 用主进程量好的片源帧率兜底
if src_fps <= 0:
    src_fps = _cfg_src_fps
fn, fd = _ratio(_cfg_fps or (src_fps * 2), src_fps)
# 4K / 1440p 默认 uhd（半分辨率流场，显存/算力减半）；
# 1080P 的 60 帧档也走 uhd（5/2 分数倍比 2× 吃力，v4.0.2 实测后定案）。
try:
    _big = int(src.width) >= 2560 or int(src.height) >= 1440
except Exception:
    _big = False
try:
    _uhd = bool(int(os.environ.get('STARBASE_RIFE_UHD') or -1) == 1)
    if int(os.environ.get('STARBASE_RIFE_UHD') or -1) < 0:
        _uhd = _big or _cfg_fps >= 60
except Exception:
    _uhd = _big or _cfg_fps >= 60

# ---- 流场分辨率（v4.0.2 真机实测定案）----
# RTX 4060 Laptop + ncnn Vulkan（非 TensorRT）实测单帧吞吐：
#   1080P 流场 ~19fps / 720P 流场 ~38fps / 540P 流场 ~65fps（device 1 = 独显！
#   device 0 是核显，只有 1.6fps —— 所以脚本必须显式选独显，见 gpu_id）。
# 4K 输出要 48fps、1080P 输出要 48~60fps，只能把**插帧输入**降到 720P/540P，
# 插完再放大回原尺寸；这是「真流畅」与「像素级细节」之间唯一能兑现的取舍。
_SRC_W = int(src.width)
_SRC_H = int(src.height)
_FLOW_W = _SRC_W
try:
    if os.environ.get('STARBASE_RIFE_FLOW_W'):
        _FLOW_W = int(os.environ.get('STARBASE_RIFE_FLOW_W'))
    elif _SRC_W > 1000:
        # 1080P / 1440P / 4K 统一 540P 流场：48fps 与 60fps 都要稳定不掉帧，
        # 720P 流场实测只有 ~38fps，撑不住 48。输出尺寸另按 _OUT_W 封顶 1080p。
        _FLOW_W = 960
except Exception:
    _FLOW_W = _SRC_W
_FLOW_W = max(320, min(_FLOW_W, _SRC_W))
_FLOW_H = int(round(_SRC_H * (_FLOW_W / float(_SRC_W)))) // 2 * 2
_SCALE_FLOW = _FLOW_W < _SRC_W - 2

# 诊断钩子：STARBASE_RIFE_DEBUG=1 才写一行到脚本旁 rife-debug.log
if os.environ.get('STARBASE_RIFE_DEBUG'):
    try:
        with open(os.path.join(_here, 'rife-debug.log'), 'a', encoding='utf-8') as _dbg:
            _dbg.write('cfg=%.3f src_fps=%.3f clip_fps=%r ratio=%d/%d uhd=%s flow=%dx%d\n'
                       % (_cfg_fps, src_fps, getattr(src, 'fps', None), fn, fd, str(_uhd), _FLOW_W, _FLOW_H))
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
# 场景切换检测（默认开；A/B 实测时才关）
_sc = os.environ.get('STARBASE_RIFE_SC') != '0'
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

# RIFE 只吃 RGB 32bit float；Bilinear 比 Bicubic 快一截（v4.0.2，画质差异在补帧前不可见）
if _SCALE_FLOW:
    rgb = core.resize.Bilinear(src, width=_FLOW_W, height=_FLOW_H, format=vs.RGBS, matrix_in_s='709')
else:
    rgb = core.resize.Bilinear(src, format=vs.RGBS, matrix_in_s='709')

_rife_kwargs = dict(
    model=23,            # rife-v4.6 (ensemble=False)，与本包 models/ 一致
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

# **VS 的 resize 是 zimg 跑在 CPU 上**：把 540p 直接放大到 3840x2160，每帧搬
# ~25MB，48fps 下 CPU 直接压死（实测 realFps 只剩 16）。所以输出尺寸封顶到
# 1080p：CPU 只放大到 1080p（便宜），剩下的 2× 交给 mpv/gpu-next 在显卡上做。
if _SCALE_FLOW:
    # 4K 封顶 720p 输出（CPU 放大 540p→720p 很便宜），2K→4K 的 3× 交给 mpv GPU
    _OUT_W = 1280 if _SRC_W >= 2560 else min(_SRC_W, 1920)
    _OUT_H = int(round(_SRC_H * (_OUT_W / float(_SRC_W)))) // 2 * 2
else:
    _OUT_W = _SRC_W
    _OUT_H = _SRC_H

# 回到片源原格式与输出尺寸（YUV420P8 / P10 都按入参还原）
out = core.resize.Bilinear(interp, width=_OUT_W, height=_OUT_H, format=src.format.id, matrix_s='709')
if src_fps > 0:
    out = core.std.AssumeFPS(out, fpsnum=int(round(src_fps * fn)), fpsden=fd)
out.set_output()
