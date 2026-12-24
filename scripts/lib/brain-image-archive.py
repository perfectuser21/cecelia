"""从 docker image save 流校验并估算尚未展开的候选层。"""
import gzip
import hashlib
import json
import sys
import tarfile
import zlib


class StrictHeader(tarfile.TarInfo):
    @classmethod
    def fromtarfile(cls, archive):
        try:
            return super().fromtarfile(archive)
        except tarfile.InvalidHeaderError as error:
            raise ValueError("归档头损坏") from error


class DigestReader:
    def __init__(self, source):
        self.source = source
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, size):
        chunk = self.source.read(size)
        self.digest.update(chunk)
        self.size += len(chunk)
        return chunk


def check_end(archive):
    # tarfile 遇到第一个空块或坏头都会停止，仍需核对结束块并读到 gzip 校验尾。
    stream = archive.fileobj
    if stream.tell() != archive.offset + 512 or stream.read(512) != bytes(512):
        raise ValueError("归档截断")
    while chunk := stream.read(65536):
        if len(chunk) % 512 or chunk.strip(b"\0"):
            raise ValueError("归档尾部异常")


def measure_layer(blob):
    compressed = DigestReader(blob)
    allocated = 0
    with gzip.GzipFile(fileobj=compressed, mode="rb") as source:
        raw = DigestReader(source)
        with tarfile.open(fileobj=raw, mode="r|", bufsize=65536, tarinfo=StrictHeader) as layer:
            while member := layer.next():
                layer.members.clear()
                allocated += 4096 + (member.size + 4095) // 4096 * 4096
            check_end(layer)
    return compressed.digest.hexdigest(), "sha256:" + raw.digest.hexdigest(), max(raw.size, allocated)


def measure(expected):
    layers = None
    blobs = {}
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|", bufsize=65536, tarinfo=StrictHeader) as archive:
        for member in archive:
            if not member.isfile():
                continue
            blob = archive.extractfile(member)
            if member.name == "manifest.json":
                if layers is not None or member.size > 4 * 1024 * 1024:
                    raise ValueError("镜像清单异常")
                manifest, = json.load(blob)
                layers = manifest["Layers"]
            elif member.name.startswith("blobs/sha256/") and blob.peek(2)[:2] == b"\x1f\x8b":
                digest, diff_id, size = measure_layer(blob)
                if member.name != "blobs/sha256/" + digest or member.name in blobs:
                    raise ValueError("镜像层摘要异常")
                blobs[member.name] = (diff_id, size)
        check_end(archive)
    if not layers or not isinstance(layers, list) or [blobs[name][0] for name in layers] != expected:
        raise ValueError("镜像层缺失或顺序不符")
    return sum(blobs[name][1] for name in layers)


if __name__ == "__main__":
    try:
        print(measure(json.loads(sys.argv[1])))
    except (ValueError, LookupError, TypeError, OSError, EOFError, tarfile.TarError, zlib.error) as error:
        sys.exit(f"候选镜像归档占用未知：{error}")
