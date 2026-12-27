import ctypes as c
import os
from threading import Event, Lock
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def watch(roots, state=None):
    state = (state or Path.cwd()).resolve(strict=True)
    seen = Event()
    marker = None
    api = c.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")
    system = c.CDLL("/usr/lib/libSystem.B.dylib")
    ptr, flags, ident = c.c_void_p, c.c_uint32, c.c_uint64
    callback = c.CFUNCTYPE(None, ptr, ptr, c.c_size_t, c.POINTER(c.c_char_p),
                           c.POINTER(flags), c.POINTER(ident))
    barrier = c.CFUNCTYPE(None, ptr)

    def bind(lib, name, result, *types):
        return c.CFUNCTYPE(result, *types)((name, lib))

    array = bind(api, "CFArrayCreate", ptr, ptr, ptr, c.c_long, ptr)
    string = bind(api, "CFStringCreateWithFileSystemRepresentation", ptr, ptr, c.c_char_p)
    release = bind(api, "CFRelease", None, ptr)
    create = bind(api, "FSEventStreamCreate", ptr, ptr, callback, ptr, ptr, ident, c.c_double, flags)
    schedule = bind(api, "FSEventStreamSetDispatchQueue", None, ptr, ptr)
    start = bind(api, "FSEventStreamStart", c.c_ubyte, ptr)
    flush = bind(api, "FSEventStreamFlushSync", None, ptr)
    stop = bind(api, "FSEventStreamStop", None, ptr)
    invalidate = bind(api, "FSEventStreamInvalidate", None, ptr)
    free = bind(api, "FSEventStreamRelease", None, ptr)
    make_queue = bind(system, "dispatch_queue_create", ptr, c.c_char_p, ptr)
    sync = bind(system, "dispatch_sync_f", None, ptr, ptr, barrier)
    dispose = bind(system, "dispatch_release", None, ptr)
    fence = barrier(lambda _: None)
    mutex = Lock()
    changes = set()
    errors = []

    @callback
    def receive(stream, context, count, paths, kinds, ids):
        try:
            for i in range(count):
                kind = kinds[i]
                if kind & 0xef:  # 需重扫、丢失、回卷、根变化、挂载变化
                    raise RuntimeError(f"文件事件不完整 {kind:#x}")
                if marker and paths[i] == marker and kind & 0x100:
                    seen.set()
                if kind & 0x40000 or kind & 0x20000 and kind & 0x400900:
                    path = Path(os.fsdecode(paths[i]))
                    if not path.is_absolute():
                        raise RuntimeError("事件路径不完整")
                    with mutex:
                        changes.add(path)
        except BaseException as exc:
            errors.append(exc)
            seen.set()

    def checked(value):
        if not value:
            raise RuntimeError("无法启动文件事件观察")
        return value

    def check():
        nonlocal marker
        marker = os.fsencode(state / (".events-" + os.urandom(16).hex()))
        seen.clear()
        with open(marker, "xb") as stream_file:
            created = os.fstat(stream_file.fileno())
        try:
            flush(stream)
            if not seen.wait(5):
                raise RuntimeError("未收到文件事件屏障")
            flush(stream)
            sync(queue, None, fence)
            if errors:
                raise errors[0]
            with mutex:
                result = changes.copy()
                changes.clear()
                return result
        finally:
            if not os.path.samestat(created, os.lstat(marker)):
                raise RuntimeError("事件屏障身份变更")
            os.unlink(marker)
            marker = None

    strings = []
    paths = queue = stream = started = None
    try:
        for root in set(roots) | {state}:
            strings.append(checked(string(None, os.fsencode(Path(root).resolve(strict=True)))))
        checked(strings)
        paths = checked(array(None, (ptr * len(strings))(*strings), len(strings), None))
        queue = checked(make_queue(b"owner.references", None))
        # NoDefer | WatchRoot | FileEvents
        stream = checked(create(None, receive, None, paths, -1, 0.01, 0x16))
        schedule(stream, queue)
        started = checked(start(stream))
        yield check
    finally:
        if started:
            stop(stream)
        if stream:
            invalidate(stream)
            sync(queue, None, fence)
            free(stream)
        if queue:
            dispose(queue)
        if paths:
            release(paths)
        for value in strings:
            release(value)
