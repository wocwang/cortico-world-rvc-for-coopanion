import gc
import logging
import os
import threading
import time
import weakref
from collections import OrderedDict

import torch


logger = logging.getLogger(__name__)

ENV_NAME = "RVC_CUDA_GRAPH"
MAX_CACHE_ENV = "RVC_CUDA_GRAPH_MAX_CACHE"
MAX_BYTES_ENV = "RVC_CUDA_GRAPH_MAX_MB"
MIN_FREE_ENV = "RVC_CUDA_GRAPH_MIN_FREE_MB"
# 12 GB 卡上实测：一张 20~40 秒切片的人声图 + 合成图，单张私有显存池能到 1 GB 以上。
# 旧默认 8 张会把 9 GB 以上留在 CUDA Graph 私有池里，随后任何一次分配都会 OOM。
# 现在每个 owner 只留 1 张，并在捕新图之前先释放旧图，避免「旧图 + 新图」同时占池。
_DEFAULT_MAX_ENTRIES = 1
_DEFAULT_MAX_MB = 1536
_DEFAULT_MIN_FREE_MB = 3072

_probe_lock = threading.Lock()
_probe_result = None
_pool_lock = threading.Lock()
_graph_pools = {}
# 所有 owner 上的图缓存；请求结束后统一释放，避免私有池跨请求累积。
_caches = weakref.WeakSet()


def _device_type(device):
    if isinstance(device, torch.device):
        return device.type
    return str(device).split(":", 1)[0].lower()


def _cuda_device(device):
    parsed = device if isinstance(device, torch.device) else torch.device(device)
    if parsed.index is None:
        parsed = torch.device("cuda", torch.cuda.current_device())
    return parsed


def _env_int(name, default, minimum=0):
    try:
        return max(minimum, int(os.environ.get(name, str(default))))
    except (TypeError, ValueError):
        return default


def _free_bytes(device):
    try:
        return int(torch.cuda.mem_get_info(_cuda_device(device))[0])
    except Exception:
        return 0


def _empty_cache():
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _graph_pool(device):
    """返回每张卡共享的一份 graph memory pool token。

    同一进程里不同输入形状各抓一张图时，共享 pool 让这些图复用同一块显存区域，
    而不是每张图各自私有一份、随长度种类线性累积。
    """
    cuda_device = _cuda_device(device)
    index = cuda_device.index if cuda_device.index is not None else torch.cuda.current_device()
    with _pool_lock:
        pool = _graph_pools.get(index)
        if pool is None:
            with torch.cuda.device(cuda_device):
                pool = torch.cuda.graph_pool_handle()
            _graph_pools[index] = pool
        return pool


def _is_oom(error):
    try:
        oom = getattr(torch.cuda, "OutOfMemoryError", None)
        if oom is not None and isinstance(error, oom):
            return True
    except Exception:
        pass
    return "out of memory" in str(error).lower()


def _clone_output(value):
    if torch.is_tensor(value):
        return value.clone()
    if isinstance(value, tuple):
        return tuple(_clone_output(item) for item in value)
    if isinstance(value, list):
        return [_clone_output(item) for item in value]
    if isinstance(value, dict):
        return {key: _clone_output(item) for key, item in value.items()}
    return value


def detect_cuda_graph_support(device):
    if _device_type(device) != "cuda" or not torch.cuda.is_available():
        return False
    if not hasattr(torch.cuda, "CUDAGraph") or not hasattr(torch.cuda, "graph"):
        return False
    cuda_device = _cuda_device(device)
    try:
        with torch.cuda.device(cuda_device):
            current = torch.cuda.current_stream(cuda_device)
            warmup = torch.cuda.Stream(device=cuda_device)
            warmup.wait_stream(current)
            with torch.cuda.stream(warmup):
                probe = torch.arange(32, device=cuda_device, dtype=torch.float32)
                for _ in range(3):
                    expected = probe.square().add_(1)
            current.wait_stream(warmup)
            torch.cuda.synchronize(cuda_device)
            graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(graph):
                captured = probe.square() + 1
            probe.copy_(torch.arange(32, device=cuda_device, dtype=torch.float32))
            graph.replay()
            torch.cuda.synchronize(cuda_device)
            valid = torch.equal(
                captured.cpu(), torch.arange(32, dtype=torch.float32).square() + 1
            )
            del captured, expected, graph, probe
            return bool(valid)
    except Exception:
        logger.exception("CUDA Graph support probe failed on %s", cuda_device)
        return False


def configure_cuda_graph(device):
    global _probe_result
    explicit = os.environ.get(ENV_NAME)
    if explicit in {"0", "1"}:
        if explicit == "0":
            return False
        if _device_type(device) != "cuda":
            os.environ[ENV_NAME] = "0"
            return False
    with _probe_lock:
        if _probe_result is None:
            _probe_result = detect_cuda_graph_support(device)
        os.environ[ENV_NAME] = "1" if _probe_result else "0"
    return bool(_probe_result)


def cuda_graph_enabled(device):
    return (
        os.environ.get(ENV_NAME) == "1"
        and _device_type(device) == "cuda"
        and torch.cuda.is_available()
    )


def _tensor_signature(tensor):
    return (
        tuple(tensor.shape),
        tuple(tensor.stride()),
        str(tensor.dtype),
        str(tensor.device),
        bool(tensor.requires_grad),
    )


class _CapturedCall:
    def __init__(self, function, inputs):
        started = time.perf_counter()
        self.lock = threading.RLock()
        self.inputs = tuple(torch.empty_like(value) for value in inputs)
        for static, value in zip(self.inputs, inputs):
            static.copy_(value)
        device = self.inputs[0].device
        current = torch.cuda.current_stream(device)
        warmup = torch.cuda.Stream(device=device)
        warmup.wait_stream(current)
        with torch.cuda.stream(warmup), torch.no_grad():
            for _ in range(3):
                output = function(*self.inputs)
        current.wait_stream(warmup)
        torch.cuda.synchronize(device)
        del output
        self.bytes = 0
        free_before = _free_bytes(device)
        self.graph = torch.cuda.CUDAGraph()
        with torch.cuda.device(device):
            with torch.cuda.graph(self.graph, pool=_graph_pool(device)), torch.no_grad():
                self.output = function(*self.inputs)
        torch.cuda.synchronize(device)
        free_after = _free_bytes(device)
        # 图私有池不会出现在 torch.cuda.memory_allocated 里，只能用空闲显存的下降量估算。
        self.bytes = max(0, free_before - free_after)
        self.capture_ms = (time.perf_counter() - started) * 1000.0
        self.done_event = None

    def replay(self, inputs):
        with self.lock:
            stream = torch.cuda.current_stream(self.inputs[0].device)
            if self.done_event is not None:
                stream.wait_event(self.done_event)
            for static, value in zip(self.inputs, inputs):
                static.copy_(value, non_blocking=True)
            self.graph.replay()
            output = _clone_output(self.output)
            self.done_event = torch.cuda.Event(blocking=False)
            self.done_event.record(stream)
            return output

    def release(self):
        self.done_event = None
        self.output = None
        self.inputs = ()
        self.graph = None


class _GraphCache:
    def __init__(self):
        self.entries = OrderedDict()
        self.failures = set()
        self.lock = threading.RLock()
        self.capture_count = 0
        self.replay_count = 0
        self.fallback_count = 0
        self.eviction_count = 0
        self.oom_count = 0
        self.bytes = 0
        self.capture_ms = 0.0
        _caches.add(self)

    def _limits(self):
        return (
            _env_int(MAX_CACHE_ENV, _DEFAULT_MAX_ENTRIES, 1),
            _env_int(MAX_BYTES_ENV, _DEFAULT_MAX_MB, 64) * 1024 * 1024,
            _env_int(MIN_FREE_ENV, _DEFAULT_MIN_FREE_MB, 0) * 1024 * 1024,
        )

    def clear(self):
        with self.lock:
            entries = list(self.entries.values())
            self.entries.clear()
            self.bytes = 0
            self.failures.clear()
        for entry in entries:
            entry.release()
        del entries
        gc.collect()
        _empty_cache()

    def _run_eager(self, function, inputs):
        """显存已经吃紧时的兜底：先跑 eager，失败再清空图池重试一次。"""
        try:
            return function(*inputs)
        except Exception as error:
            if not _is_oom(error):
                raise
            self.oom_count += 1
            logger.warning("CUDA OOM in eager path; clearing CUDA graphs and retrying once")
            self.clear()
            return function(*inputs)

    def _evict_before_capture(self):
        """捕新图前先腾位置：否则旧图 + 新图的私有池会同时驻留，12 GB 卡照样会炸。"""
        max_entries, _, _ = self._limits()
        evicted = []
        while len(self.entries) >= max_entries:
            _signature, entry = self.entries.popitem(last=False)
            evicted.append(entry)
            self.bytes -= entry.bytes
            self.eviction_count += 1
        if evicted:
            for entry in evicted:
                entry.release()
            del evicted
            gc.collect()
            _empty_cache()

    def _evict(self):
        max_entries, max_bytes, _ = self._limits()
        evicted = []
        # 至少保留刚捕获的这张（在末尾）；超预算的旧图先释放。
        while len(self.entries) > 1 and (
            len(self.entries) > max_entries or self.bytes > max_bytes
        ):
            _signature, entry = self.entries.popitem(last=False)
            evicted.append(entry)
            self.bytes -= entry.bytes
            self.eviction_count += 1
        if evicted:
            for entry in evicted:
                entry.release()
            del evicted
            gc.collect()
            _empty_cache()

    def run(self, key, function, inputs):
        signature = key + tuple(_tensor_signature(value) for value in inputs)
        _, max_bytes, min_free = self._limits()
        with self.lock:
            if signature in self.failures:
                self.fallback_count += 1
                return self._run_eager(function, inputs)
            entry = self.entries.get(signature)
            if entry is None:
                # 空闲显存不够就别再捕图：一张图动辄 1 GB，捕到一半必 OOM。
                if free := _free_bytes(inputs[0].device):
                    if free < min_free:
                        self.fallback_count += 1
                        return self._run_eager(function, inputs)
                self._evict_before_capture()
                try:
                    entry = _CapturedCall(function, inputs)
                except Exception as error:
                    if _is_oom(error):
                        self.oom_count += 1
                        logger.warning(
                            "CUDA OOM while capturing %s; clearing graphs and using eager", key
                        )
                        self.clear()
                    else:
                        self.failures.add(signature)
                        logger.exception(
                            "CUDA Graph capture failed for %s; using eager", key
                        )
                    self.fallback_count += 1
                    return self._run_eager(function, inputs)
                self.entries[signature] = entry
                self.bytes += entry.bytes
                self.capture_count += 1
                self.capture_ms += entry.capture_ms
                # 单张图就超过整块预算：不值得缓存，立即释放后走 eager，避免把卡吃满。
                if entry.bytes > max_bytes:
                    removed = self.entries.pop(signature, None)
                    if removed is not None:
                        self.bytes -= removed.bytes
                    entry.release()
                    del removed, entry
                    self.fallback_count += 1
                    gc.collect()
                    _empty_cache()
                    return self._run_eager(function, inputs)
                self._evict()
            else:
                self.entries.move_to_end(signature)
        try:
            output = entry.replay(inputs)
        except Exception as error:
            if not _is_oom(error):
                raise
            self.oom_count += 1
            logger.warning("CUDA OOM while replaying %s; clearing graphs and using eager", key)
            with self.lock:
                removed = self.entries.pop(signature, None)
                if removed is not None:
                    self.bytes -= removed.bytes
                    removed.release()
                del removed
            self.clear()
            return self._run_eager(function, inputs)
        with self.lock:
            self.replay_count += 1
        return output


def run_cuda_graph(owner, namespace, function, *inputs):
    if not inputs or not cuda_graph_enabled(inputs[0].device):
        return function(*inputs)
    cache = getattr(owner, "_rvc_cuda_graph_cache", None)
    if cache is None:
        cache = _GraphCache()
        setattr(owner, "_rvc_cuda_graph_cache", cache)
    return cache.run((str(namespace),), function, tuple(inputs))


def clear_cuda_graph_cache(owner):
    cache = getattr(owner, "_rvc_cuda_graph_cache", None)
    if cache is not None:
        cache.clear()
        delattr(owner, "_rvc_cuda_graph_cache")


def release_all_cuda_graphs():
    """请求结束后释放所有图私有池；不销毁缓存对象，模型下次仍可重新捕获。"""
    for cache in list(_caches):
        try:
            cache.clear()
        except Exception:
            logger.exception("failed to release CUDA graph cache")
    _empty_cache()


def get_cuda_graph_stats(owner):
    cache = getattr(owner, "_rvc_cuda_graph_cache", None)
    if cache is None:
        return {
            "entries": 0,
            "failures": 0,
            "captures": 0,
            "replays": 0,
            "fallbacks": 0,
            "evictions": 0,
            "oom": 0,
            "bytes": 0,
            "capture_ms": 0.0,
        }
    with cache.lock:
        return {
            "entries": len(cache.entries),
            "failures": len(cache.failures),
            "captures": cache.capture_count,
            "replays": cache.replay_count,
            "fallbacks": cache.fallback_count,
            "evictions": cache.eviction_count,
            "oom": cache.oom_count,
            "bytes": cache.bytes,
            "capture_ms": cache.capture_ms,
        }
