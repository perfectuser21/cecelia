"""美国发布宿主入口。仅归档和出具回执，镜像移除由持锁的发布进程决定。"""
from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path("/root/cecelia-release-archives")
DOCKER_ROOT = "/mnt/openclaw_data/docker"
DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/nonexistent"}
MIB = 1024 ** 2
VERSION = r"(?:0|[1-9][0-9]*)"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def parse_request(data):
    pairs = json.loads(data, object_pairs_hook=list)
    request = dict(pairs)
    require(data.lstrip().startswith(b"{") and len(pairs) == len(request), "归档请求含重复键")
    require(isinstance(request, dict) and set(request) == {"tag", "id", "daemon_id"}
            and all(isinstance(v, str) for v in request.values())
            and re.fullmatch(fr"cecelia-brain:{VERSION}\.{VERSION}\.{VERSION}", request["tag"])
            and re.fullmatch(r"sha256:[0-9a-f]{64}", request["id"])
            and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", request["daemon_id"]),
            "归档身份无效")
    return request


def inspect(request):
    def docker(*args):
        return json.loads(subprocess.check_output([*DOCKER, *args], env=ENV, timeout=30))

    info = docker("info", "--format", "{{json .}}")
    require(info["ID"] == request["daemon_id"] and info["DockerRootDir"] == DOCKER_ROOT
            and info["OSType"] == "linux", "宿主 Docker 身份变化")
    image, = docker("image", "inspect", request["tag"])
    require(image["Id"] == image["Descriptor"]["digest"] == request["id"]
            and image["RepoTags"] == [request["tag"]]
            and image["RepoDigests"] in ([], ["cecelia-brain@" + request["id"]])
            and type(image["Size"]) is int and image["Size"] > 0, "待归档镜像身份变化")
    return image["Size"]


def check_directory(path):
    meta = path.lstat()
    require(stat.S_ISDIR(meta.st_mode) and meta.st_uid == 0
            and stat.S_IMODE(meta.st_mode) == 0o700
            and meta.st_dev == ROOT.parent.stat().st_dev != os.stat(DOCKER_ROOT).st_dev,
            "归档目录权限或设备不符")


def report_budget(phase, available, planned):
    print(f"[archive] phase={phase} available_bytes={max(0, available)} "
          f"required_bytes={planned} shortfall_bytes={max(0, planned - available)}", file=sys.stderr)


def budget(path, remaining=0):
    disk = os.statvfs(path)
    require(disk.f_frsize > 0 and disk.f_blocks > 0
            and disk.f_blocks >= disk.f_bfree >= disk.f_bavail >= 0,
            "归档盘容量未知")
    used = (disk.f_blocks - disk.f_bfree) * disk.f_frsize
    free = disk.f_bavail * disk.f_frsize
    # GNU df 向上取整，linux-root-disk 在 80% 告警。另留 staging 下限及目录、校验和、审计开销。
    planned = remaining + MIB
    available = min(free - 512 * MIB, 79 * (used + free) // 100 - used)
    if available < planned:
        report_budget("current", available, planned)
        raise ValueError("归档盘余量不足")
    return available


def save(path, tag, limit):
    budget(path.parent, limit)
    with path.open("xb") as out, subprocess.Popen(
        [*DOCKER, "save", tag], env=ENV, stdout=subprocess.PIPE
    ) as docker:
        try:
            with subprocess.Popen(["/usr/bin/gzip", "-1"], env=ENV, stdin=docker.stdout,
                                  stdout=subprocess.PIPE) as compressor:
                docker.stdout.close()
                try:
                    while chunk := compressor.stdout.read(MIB):
                        require(len(chunk) <= limit, "归档超出写入上限")
                        budget(path.parent, limit)
                        out.write(chunk)
                        limit -= len(chunk)
                    require(compressor.wait() == 0 and docker.wait() == 0, "镜像保存失败")
                finally:
                    if compressor.poll() is None:
                        compressor.kill()
        finally:
            if docker.poll() is None:
                docker.kill()
        out.flush()
        os.fsync(out.fileno())


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs), "归档元数据含重复键")
    return fields


def read_blobs(path):
    sizes, documents = {}, {}
    remaining = 16 * MIB
    with gzip.open(path, "rb") as source, tarfile.open(fileobj=source, mode="r|") as archive:
        for member in archive:
            name = member.name.removeprefix("./")
            if member.isdir() and name in ("blobs", "blobs/sha256"):
                continue
            require(member.isfile() and name not in sizes and len(sizes) < 4096,
                    "重复或非法归档项")
            sizes[name] = member.size
            stream = archive.extractfile(member)
            if name in ("manifest.json", "index.json", "oci-layout"):
                require(member.size <= remaining, "镜像元数据过大")
                remaining -= member.size
                documents[name] = json.load(stream, object_pairs_hook=unique_fields)
                continue
            require(re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", name), "归档路径无效")
            digest = hashlib.sha256()
            data = bytearray()
            while chunk := stream.read(MIB):
                digest.update(chunk)
                if member.size <= remaining and (data or chunk.startswith(b"{")):
                    data.extend(chunk)
            require(name == "blobs/sha256/" + digest.hexdigest(), "镜像 blob 摘要错误")
            if data:
                remaining -= len(data)
                documents[name] = data
        stream = archive.fileobj
        require(stream.tell() == archive.offset + 512 and stream.read(512) == bytes(512),
                "归档截断")
        while tail := stream.read(65536):
            require(len(tail) % 512 == 0 and not tail.strip(b"\0"), "归档尾部异常")
    return sizes, documents


def verify_image(path, request):
    sizes, documents = read_blobs(path)
    manifest, = documents["manifest.json"]
    entries = documents["index.json"]["manifests"]
    root, = [item for item in entries if item["digest"] == request["id"]]
    used = {"index.json", "manifest.json", "oci-layout"}
    annotations = root["annotations"]
    require(documents["oci-layout"]["imageLayoutVersion"] == "1.0.0"
            and documents["index.json"]["schemaVersion"] == 2
            and annotations["io.containerd.image.name"] == "docker.io/library/" + request["tag"]
            and annotations["org.opencontainers.image.ref.name"] == request["tag"].split(":")[1]
            and manifest["RepoTags"] == [request["tag"]] and root["digest"] == request["id"],
            "归档标签或镜像 ID 不符")

    if len(entries) > 1:
        require(root.get("mediaType") == "application/vnd.oci.image.index.v1+json"
                and set(root) == {"digest", "size", "mediaType", "annotations"}
                and set(annotations) == {"io.containerd.image.name", "org.opencontainers.image.ref.name"},
                "附属证明缺少唯一镜像索引")

    def blob(item):
        digest = item["digest"]
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", digest), "镜像描述符无效")
        name = "blobs/sha256/" + digest[7:]
        require(type(item["size"]) is int and item["size"] == sizes.get(name, -1)
                and item["size"] > 0, "缺少镜像层或大小不符")
        used.add(name)
        return name

    images, proofs = [], []
    seen = set()

    def visit(item):
        name = blob(item)
        require(name not in seen, "重复的镜像清单")
        seen.add(name)
        doc = json.loads(documents[name], object_pairs_hook=unique_fields)
        require(doc["schemaVersion"] == 2, "镜像清单版本无效")
        if len(entries) > 1:
            media = ("application/vnd.oci.image.index.v1+json" if "manifests" in doc
                     else "application/vnd.oci.image.manifest.v1+json")
            require(item.get("mediaType") == doc.get("mediaType") == media, "镜像描述符类型不符")
        if "manifests" in doc:
            require(doc["manifests"] and "layers" not in doc and "config" not in doc, "镜像索引无效")
            for child in doc["manifests"]:
                visit(child)
            return
        config = blob(doc["config"])
        layers = [blob(layer) for layer in doc["layers"]]
        require(layers, "缺少镜像层")
        if config == manifest["Config"] and layers == manifest["Layers"]:
            images.append(item["digest"])
        else:
            proofs.append((item, doc))

    visit(root)
    require(len(images) == 1, "Docker 与 OCI 清单不一致")
    target = images[0]
    for item, doc in proofs:
        require(item.get("annotations") == {"vnd.docker.reference.type": "attestation-manifest",
                                            "vnd.docker.reference.digest": target}, "索引证明关联错误")
        verify_proof(item, doc, target, documents, blob)
    for item in entries:
        if item is root:
            continue
        require(set(item) == {"mediaType", "digest", "size", "annotations"}
                and item["annotations"] == {"io.containerd.manifest.subject": target},
                "附属证明关联错误")
        name = blob(item)
        require(name not in seen, "重复的附属证明")
        seen.add(name)
        verify_proof(item, json.loads(documents[name], object_pairs_hook=unique_fields),
                     target, documents, blob)
    require(used == sizes.keys(), "归档含无关文件")


def verify_proof(item, doc, target, documents, blob):
    media = "application/vnd.oci.image.manifest.v1+json"
    require(item.get("mediaType") == doc.get("mediaType") == media
            and set(doc) == {"schemaVersion", "mediaType", "config", "layers"}
            and doc["schemaVersion"] == 2 and doc["layers"], "证明清单无效")
    config = doc["config"]
    require(set(config) == {"mediaType", "size", "digest"}
            and config.get("mediaType") == "application/vnd.oci.image.config.v1+json"
            and json.loads(documents[blob(config)], object_pairs_hook=unique_fields) == {
                "architecture": "unknown", "os": "unknown", "config": {},
                "rootfs": {"type": "layers", "diff_ids": [layer["digest"] for layer in doc["layers"]]}
            }, "证明配置无效")
    for layer in doc["layers"]:
        require(set(layer) == {"mediaType", "size", "digest", "annotations"}
                and layer.get("mediaType") == "application/vnd.in-toto+json", "证明层类型错误")
        statement = json.loads(documents[blob(layer)], object_pairs_hook=unique_fields)
        predicate = statement.get("predicateType")
        require(statement.get("_type") in ("https://in-toto.io/Statement/v0.1",
                                           "https://in-toto.io/Statement/v1")
                and predicate in ("https://slsa.dev/provenance/v0.2", "https://slsa.dev/provenance/v1")
                and layer.get("annotations") == {"in-toto.io/predicate-type": predicate}
                and isinstance(statement.get("predicate"), dict) and statement["predicate"]
                and isinstance(statement.get("subject"), list) and statement["subject"]
                and all(subject.get("digest") == {"sha256": target[7:]}
                        for subject in statement["subject"]), "证明内容与镜像不符")


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, content):
    with path.open("x") as out:
        out.write(content)
        out.flush()
        os.fsync(out.fileno())


def verify(directory, request, create):
    check_directory(directory)
    image = directory / "image.tar.gz"
    checksum = directory / "image.tar.gz.sha256"
    audit = directory / "receipt.json"
    for path in ([image] if create else [image, checksum, audit]):
        meta = path.lstat()
        require(stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and meta.st_nlink == 1
                and stat.S_IMODE(meta.st_mode) == 0o600, "归档文件不安全")
    subprocess.run(["/usr/bin/gzip", "-t", image], check=True, env=ENV)
    verify_image(image, request)
    digest = hashlib.sha256()
    with image.open("rb") as stream:
        while chunk := stream.read(MIB):
            digest.update(chunk)
    receipt = dict(request, sha256=digest.hexdigest(), bytes=image.stat().st_size)
    line = f"{digest.hexdigest()}  {image.name}\n"
    if create:
        write(checksum, line)
    require(checksum.read_text() == line, "已存校验和不符")
    subprocess.run(["/usr/bin/sha256sum", "-c", checksum.name], cwd=directory,
                   check=True, env=ENV, stdout=subprocess.DEVNULL)
    if create:
        write(audit, json.dumps(receipt) + "\n")
    require(json.loads(audit.read_text()) == receipt, "归档审计不符")
    sync_directory(directory)
    return receipt


@contextmanager
def pending_archive(base):
    signals = (signal.SIGHUP, signal.SIGTERM, signal.SIGINT)

    def interrupt(signum, frame):
        signal.pthread_sigmask(signal.SIG_BLOCK, signals)
        raise SystemExit(128 + signum)

    mask = signal.pthread_sigmask(signal.SIG_BLOCK, signals)
    previous = {}
    try:
        for sig in signals:
            previous[sig] = signal.signal(sig, interrupt)
        with tempfile.TemporaryDirectory(dir=base, prefix=".pending-") as tmp:
            try:
                signal.pthread_sigmask(signal.SIG_SETMASK, mask)
                yield Path(tmp)
            finally:
                signal.pthread_sigmask(signal.SIG_BLOCK, signals)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)


def archive(request):
    size = inspect(request)
    check_directory(ROOT.parent)
    check_directory(ROOT)
    base = ROOT / "release-v1"
    base.mkdir(mode=0o700, exist_ok=True)
    check_directory(base)
    sync_directory(ROOT)
    directory = base / (request["tag"].split(":")[1] + "-" + request["id"][7:])
    fd = os.open(base, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        limit = 2 * size + 16 * MIB
        exists = os.path.lexists(directory)
        budget(base, 0 if exists else limit)
        if exists:
            receipt = verify(directory, request, False)
        else:
            with pending_archive(base) as staging:
                save(staging / "image.tar.gz", request["tag"], limit)
                receipt = verify(staging, request, True)
                staging.rename(directory)
        os.fsync(fd)
        available = budget(base)
        require(inspect(request) == size, "镜像身份或占用变化")
        report_budget("next", available, limit + MIB)
        return receipt
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    require(len(sys.argv) == 1, "归档入口不接受参数")
    raw = sys.stdin.buffer.read(1025)
    require(len(raw) <= 1024 and raw.count(b"\n") == 1 and raw.endswith(b"\n"), "归档请求无效")
    print(json.dumps(archive(parse_request(raw))))
