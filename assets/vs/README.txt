星幕影院 ·「显卡 AI 真补帧」运行时（VapourSynth + RIFE-ncnn-Vulkan）
====================================================================

本目录是**随包分发**的轻量运行时（约 45MB，纯 C++ + Vulkan，不含 PyTorch / CUDA）。
N 卡（含 RTX 4060）、A 卡、Intel 核显走的都是同一份代码。

目录结构
--------
  python/                       便携 CPython 3.12 + VapourSynth 核心 + vapoursynth 模块
    python312.dll               解释器
    python312.zip               标准库
    VSScript.dll                VS 的 C API（mpv 用它加载脚本）
    libvapoursynth.dll          VS 核心
    libvapoursynthfilters*.dll  VS 内置滤镜
    Lib/site-packages/vapoursynth/   Python 模块（vapoursynth.pyd 等）
  RIFE.dll                      vs-rife 插件（Vulkan + ncnn）
  models/rife-v4.6_ensembleFalse/   v4.6 模型（flownet.bin + .param，约 10.6MB）
                                  v4.2.6 六模型同台实测后的唯一保留模型（见下）
  starbase_rife.vpy             VS 脚本模板（主进程按目标帧率复制成 starbase_rife_48/60.vpy）
  plugins/                      额外 VS 插件目录（avscompat 等）

来源与版本（2026-12-12 构建）
----------------------------
  VapourSynth R82          vapoursynth/vapoursynth  release  VapourSynth64-Portable-R82.zip
                           内含 wheel: vapoursynth-82-cp312-abi3-win_amd64.whl
  RIFE 插件 r9_mod_v33     styler00dollar/VapourSynth-RIFE-ncnn-Vulkan
                           librife_windows_x86-64.dll（5.0MB，纯 Vulkan）
  模型 rife-v4.6          同一仓库 models/rife-v4.6_ensembleFalse/
  Python 3.12.10 embed     mirrors.tuna.tsinghua.edu.cn/python/3.12.10/

模型选型（v4.2.6，2026-12-15）
-----------------------------
RTX 4060 Laptop 上把 rife-v4.25-lite / v4.25 / v4.26 / v4.22-lite / v4.15-lite
与内置 v4.6 同台盲测（tools/_rife-model-bench.cjs，1080P 与 4K 10-bit HEVC，
2× 48fps，16 秒稳态 + 应用内 A/B）：**v4.6 仍是综合第一**——
1080P/4K 独立探针都能跑稳 1440 流场宽（GPU 峰值 45%/53%），应用内 1080@1280
GPU 均值 64~71%、零丢帧；5 个候选更吃 GPU（应用内 1280 就掉帧或要降到
1024/1152），全部淘汰。队列参数 (gpu_thread=3, buffered=8, concurrent=4)
应用内 A/B 亦为最优；`sc` 默认关（运行时无 misc.SCDetect，`sc=True` 空转）。
换模型时把新目录放进 models/ 并在 starbase_rife.vpy 改 `_MODEL_NAME` 即可，
`rifeRuntimeAvailable()` 会自动识别含 flownet.bin + flownet.param 的模型目录。

为什么核心 DLL 和 python312.dll 放在同一个目录
----------------------------------------------
CPython 3.8+ 的扩展模块**不再搜索 PATH** 来找依赖 DLL，只认
「应用目录 + os.add_dll_directory()」。`vapoursynth.pyd` 依赖
`libvapoursynth.dll`，所以两者必须和 `python312.dll` 同目录 —— 否则
`import vapoursynth` 会报 `DLL load failed while importing vapoursynth`。

为什么要为 mpv 注入环境变量
--------------------------
mpv 通过 `--vf=vapoursynth=…` 用 `LoadLibrary` 找 `VSScript.dll`，靠 PATH；
VS 的 Python 靠 `PYTHONHOME` / `PYTHONPATH` 找标准库与 site-packages。
主进程在 spawn mpv 时把 `vs/python`、`vs` 塞进 PATH 并设好这两个变量
（见 `src/main/main.ts` 的 `vsExtraEnv()`）。

为什么目标帧率写在脚本名字里
--------------------------
mpv 的 `vapoursynth` 滤镜**只认它自己的选项**，任何自定义 `key=value`
（例如 `rifeFps=60`）都会在解析时 fatal 退出（`Error parsing option …`）。
而且 mpv 只在 `vf` **字符串变化**时才重建滤镜链 —— 只改旁挂配置，`vf` 没变，
就会一直跑上一次建好的倍率（真机症状：选 60 帧读数永远 48）。

所以主进程把脚本复制成 `starbase_rife_<目标帧率>.vpy`，脚本自己从 `__file__`
解析帧率；片源帧率写在旁边的 `rife-config.json`（mpv 的 `video_in` 没有 fps
元数据，`clip.fps` 是 `Fraction(0,1)`）。

调试：设环境变量 `STARBASE_RIFE_DEBUG=1` 时脚本会把实际 cfg / 帧率 / 倍率
写一行到同目录的 `rife-debug.log`。

没有独显的机器
--------------
自动路由不会选 RIFE（`decideEngine` 只在 `tier === 'discrete'` 时自动选它）：
≤1080P 走 CPU 光流、4K 走 GPU 防抖。用户仍可在「增强 → 引擎」里手动选「显卡 AI」。
