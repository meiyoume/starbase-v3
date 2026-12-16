# 星幕影院 · CPU 多线程补帧（VapourSynth + MVTools）
#
# mpv 调用：`--vf=vapoursynth=starbase_mvtools_48.vpy:buffered-frames=8:concurrent-frames=4`
#
# 为什么不用 FFmpeg 的 `lavfi=[minterpolate]`：那是**单线程**实现，
# 1080P 24→48 只有十几帧、24→60 更撑不住，真机表现就是"开了比不开还卡"。
# MVTools 走 OpenMP（`core.num_threads` 控制），1080P 2× 能跑到 40fps+。
#
# 运行时布局（resources/vs）：
#   plugins/libmvtools.dll  ← dubhater/vapoursynth-mvtools（Windows x64）
# 插件路径从 mpv 的 PATH 找（主进程把 vs 目录与 vs/python 注入 PATH）。
#
# 目标帧率写在**文件名**里（starbase_mvtools_60.vpy）：
# mpv 只在 `vf` 字符串变化时重建滤镜链，帧率写文件名才能保证换档真生效。

import os
import json
from fractions import Fraction

import vapoursynth as vs

core = vs.core

_here = os.path.dirname(os.path.abspath(__file__))

# ---- 目标帧率：优先文件名尾数，其次 mpv 注入的全局变量 ----
_cfg_fps = 0.0
try:
    _stem = os.path.splitext(os.path.basename(__file__))[0]
    _tail = _stem.rsplit('_', 1)[-1]
    if _tail.isdigit() and float(_tail) > 0:
        _cfg_fps = float(_tail)
except Exception:
    pass
if _cfg_fps <= 0:
    try:
        _cfg_fps = float(globals().get('rifeFps') or 0)
    except Exception:
        _cfg_fps = 0.0

# ---- 片源帧率：与 starbase_rife.vpy 统一，读主进程写的 rife-config.json ----
# 旧版这里写死 24.0，25/30fps 片源会被按 24 算倍率，FlowFPS 的 num/den
# 就错了（25fps 片补出来仍是 24 的时间轴，音画不同步）。
_cfg_src_fps = 0.0
try:
    with open(os.path.join(_here, 'rife-config.json'), 'r', encoding='utf-8') as _f:
        _jc = json.load(_f)
    _cfg_src_fps = float(_jc.get('srcFps') or 0)
except Exception:
    _cfg_src_fps = 0.0

# ---- 沿 PATH 找 libmvtools.dll ----
_dll = None
for _p in (os.environ.get('PATH') or '').split(os.pathsep):
    if not _p:
        continue
    for _c in (os.path.join(_p, 'libmvtools.dll'), os.path.join(_p, 'plugins', 'libmvtools.dll')):
        if os.path.isfile(_c):
            _dll = _c
            break
    if _dll:
        break

if _dll is None:
    raise RuntimeError('找不到 libmvtools.dll（resources/vs/plugins 运行时缺失）')

if not hasattr(core, 'mv'):
    core.std.LoadPlugin(path=_dll)

src = video_in


def _ratio(target, src_fps):
    """目标帧率 → 整数分子/分母（FlowFPS 只吃 num/den）。"""
    try:
        if not target or float(target) <= 0 or not src_fps or src_fps <= 0:
            return (2, 1)
        f = (Fraction(float(target)).limit_denominator(12)
             / Fraction(float(src_fps)).limit_denominator(12)).limit_denominator(6)
        return (min(max(1, f.numerator), 8), min(max(1, f.denominator), 4))
    except Exception:
        return (2, 1)


def _fps_of(clip):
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
if src_fps <= 0:
    src_fps = _cfg_src_fps if _cfg_src_fps > 0 else 24.0
fn, fd = _ratio(_cfg_fps or (src_fps * 2), src_fps)

# `video_in` 在 mpv 里没有 fps 元数据（clip.fps is None），MVTools 的 FlowFPS
# 要求输入带帧率 —— 用容器帧率补一个 AssumeFPS（真机踩过：
# "The input clip must have a frame rate. Invoke AssumeFPS if necessary."）
try:
    _cf = src.fps
    _has_fps = _cf is not None and float(_cf) > 0
    if not _has_fps:
        _num = int(round(src_fps * 1000))
        src = core.std.AssumeFPS(src, fpsnum=_num, fpsden=1000)
except Exception:
    pass

# ---- 线程：按 CPU 核数自动分配（可用 STARBASE_MVT_THREADS 覆盖，基准测试用）----
# 留 4 核给 mpv 解码 + 界面，其余一半给 VS（帧级并行由 concurrent-frames 负责）。
try:
    _th_env = int(os.environ.get('STARBASE_MVT_THREADS') or 0)
except Exception:
    _th_env = 0
try:
    core.num_threads = _th_env if _th_env > 0 else min(6, max(2, (os.cpu_count() or 8) // 3))
except Exception:
    pass

# ---- 流场分辨率（v4.0.3 真机实测）----
# FlowFPS 单实例吞吐（本机 16 线程实测）：1080P 55.7fps / 720P 209fps / 540P 338fps。
# 但降采样会让**真实帧也变糊**（FlowFPS 的输出是从降采样帧插出来的），
# 所以 1080P 走全分辨率 + 大块搜索（块数少 4 倍，实测吞吐 180fps+），
# 只有 4K 才降到 1280 宽（4K 全分辨率分析成本是 1080P 的 4 倍，必卡）。
_SRC_W = int(src.width)
_SRC_H = int(src.height)
_FLOW_W = _SRC_W
try:
    if os.environ.get('STARBASE_MVT_FLOW_W'):
        _FLOW_W = int(os.environ.get('STARBASE_MVT_FLOW_W'))
    elif _SRC_W > 2200:
        _FLOW_W = 1280
except Exception:
    _FLOW_W = _SRC_W
_FLOW_W = max(320, min(_FLOW_W, _SRC_W))
_FLOW_H = int(round(_SRC_H * (_FLOW_W / float(_SRC_W)))) // 2 * 2
_SCALE_FLOW = _FLOW_W < _SRC_W - 2


# ---- 单帧计算量（v4.0.3 真机实测调优）----
# pel=1 + 六边形搜索 + 不做 SATD：插入帧上肉眼几乎无差，速度翻倍。
# 想要高质量可设 STARBASE_MVT_PEL=2 / SEARCH=5 / DCT=5。
def _env_int(key, dflt):
    try:
        return int(os.environ.get(key) or dflt)
    except Exception:
        return dflt


_pel = _env_int('STARBASE_MVT_PEL', 1)
_search = _env_int('STARBASE_MVT_SEARCH', 4)
_searchparam = _env_int('STARBASE_MVT_SEARCHPARAM', 2)
_dct = _env_int('STARBASE_MVT_DCT', 0)
# v4.0.3 二次调优：块 16→32（块数 1/4）、重叠 4→8（保持半块重叠）。
# 1080P 全分辨率 + blksize=32 实测能在应用内跑到 ~48fps 不掉帧；
# 小块在 1080P 上有几万块，光块调度就吃满 CPU。
_blk = _env_int('STARBASE_MVT_BLK', 32 if _SRC_W >= 1000 else 16)
_ovl = _env_int('STARBASE_MVT_OVL', _blk // 4)

work = src
if _SCALE_FLOW:
    work = core.resize.Spline36(src, width=_FLOW_W, height=_FLOW_H)

sup = core.mv.Super(work, pel=_pel, sharp=0)
mv_fw = core.mv.Analyse(sup, isb=False, blksize=_blk, overlap=_ovl,
                        search=_search, searchparam=_searchparam, dct=_dct)
mv_bw = core.mv.Analyse(sup, isb=True, blksize=_blk, overlap=_ovl,
                        search=_search, searchparam=_searchparam, dct=_dct)

# 目标帧率：按倍率算出来但**不超过文件名里的档位**（48 / 60）
try:
    _target = int(round(src_fps * fn / fd))
except Exception:
    _target = 48
if _cfg_fps > 0:
    _target = int(round(_cfg_fps))
# 24→60 实测 vo=null 吞吐 ~113fps（1080P，14 线程），60 档留得住；
# 真机若掉帧，主进程的熔断会自动降档（60 → 2× → 关），这里不预先封顶。

# ---- 插帧算法：FlowFPS（默认，实测最优）/ BlockFPS（保留开关，实测不改帧率）----
# 本机实测（tools/_mvt-algo-ab.cjs，vo=null，24fps 源，目标 60）：
#   1080P: FlowFPS → 60.00 fps / 丢 0；BlockFPS → 24.00 fps / 丢 0
#    4K  : FlowFPS → 60.00 fps / 丢 0；BlockFPS → 24.00 fps / 丢 0
# BlockFPS 在这里**根本不出补帧**（输出恒等于源帧率）：它按 num/den 重采样时
# 依赖源帧的精确时间戳，而 mpv 的 `video_in` 只有帧、没有可靠 pts，
# 于是它把每一帧原样透传。所以默认必须保持 FlowFPS。
# 需要实验可设 `STARBASE_MVT_ALGO=block` 自行验证，不要写进产品默认。
_algo = (os.environ.get('STARBASE_MVT_ALGO') or 'flow').strip().lower()
# BlockFPS 的 mask: 0=不输出向量蒙版（快）
_mask = _env_int('STARBASE_MVT_MASK', 0)
_ml = _env_int('STARBASE_MVT_ML', 80)

if _algo == 'block':
    out = core.mv.BlockFPS(work, sup, mv_bw, mv_fw, num=_target, den=1,
                           mask=_mask, ml=_ml)
else:
    out = core.mv.FlowFPS(work, sup, mv_bw, mv_fw, num=_target, den=1, mask=0, ml=80)
# ---- 输出尺寸（v4.0.4）----
# 1080P：全分辨率进出，画质无损。
# 4K：**直接输出 1280 宽，交给 mpv 的 GPU 缩放器全屏上屏**。
#   旧版这里做 `resize.Bilinear(3840x2160)`，单帧要搬 ~25MB，CPU 直接打满，
#   4K 开 CPU 补帧反而更卡。GPU 放大几乎零成本且质量更好（有 lanczos/spline）。
if _SCALE_FLOW and _SRC_W > 2200:
    pass  # 保持 1280 输出，让 GPU 放大
elif _SCALE_FLOW:
    out = core.resize.Spline36(out, width=_SRC_W, height=_SRC_H)
try:
    out = core.std.AssumeFPS(out, fpsnum=_target, fpsden=1)
except Exception:
    pass

if os.environ.get('STARBASE_MVT_DEBUG'):
    try:
        with open(os.path.join(_here, 'mvtools-debug.log'), 'a', encoding='utf-8') as _dbg:
            _dbg.write('target=%d src_fps=%.3f ratio=%d/%d flow=%dx%d threads=%s dll=%s\n'
                       % (_target, src_fps, fn, fd, _FLOW_W, _FLOW_H,
                          str(getattr(core, 'num_threads', '?')), _dll))
    except Exception:
        pass

out.set_output()
