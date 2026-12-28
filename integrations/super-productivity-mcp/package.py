"""Сборка и побайтовая проверка двух архивов Bridge без подключения к SP."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parent
RELEASE = ROOT / "release"
VERSION = "2.3.0-kanban20.4"
NOTICES = {"LICENSE.txt": RELEASE / "mcp" / "LICENSE.txt", "LICENSE-SP.txt": ROOT.parents[1] / "LICENSE"}
PLUGIN = ("manifest.json", "plugin.js", "index.html", "icon.svg", *NOTICES)
SERVER = ("Dockerfile", "pyproject.toml", *NOTICES) + tuple("superproductivity_mcp/" + name + ".py" for name in (
    "__init__", "__main__", "bridge", "daemon", "entrypoint", "local_rest", "server"))
ZIP = ROOT / f"superproductivity-mcp-plugin-{VERSION}.zip"
TAR = ROOT / f"superproductivity-mcp-{VERSION}.tar.gz"


def check(ok, message):
    if not ok:
        raise ValueError(message)


def plugin_code():
    return (ROOT / "source/kanban20-upstream.js").read_bytes() + b"\n" + (ROOT / "bridge-main.js").read_bytes()


def inputs(folder, names):
    directory = RELEASE / folder
    content = {}
    for name in names:
        file = NOTICES.get(name, directory / name)
        check(file.resolve() == file and file.is_file(), f"Ожидался обычный файл {name}")
        content[name] = file.read_bytes()
    return content


def build_archives(plugin, server):
    z, t = io.BytesIO(), io.BytesIO()
    with zipfile.ZipFile(z, "w") as archive:
        for name, data in plugin.items():
            info = zipfile.ZipInfo(name, (2026, 12, 20, 0, 0, 0))
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
    with gzip.GzipFile(fileobj=t, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as archive:
            for name, data in server.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
    return {ZIP: z.getvalue(), TAR: t.getvalue()}


def verify(plugin, server):
    with zipfile.ZipFile(ZIP) as archive:
        check(archive.testzip() is None and tuple(archive.namelist()) == PLUGIN, "Неверная структура ZIP")
        for name, data in plugin.items():
            check(archive.read(name) == data, f"ZIP отличается: {name}")
    with tarfile.open(TAR) as archive:
        check(tuple(archive.getnames()) == SERVER, "Неверная структура MCP")
        for member in archive:
            check(member.isfile() and archive.extractfile(member).read() == server[member.name],
                  f"MCP отличается: {member.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("assemble", "build", "check"))
    action = parser.parse_args().action
    output = RELEASE / "plugin/plugin.js"
    if action == "assemble":
        check(output.resolve() == output, "Подмена пути plugin.js")
        output.write_bytes(plugin_code())
    check(output.read_bytes() == plugin_code(), "Сначала выполните assemble")
    subprocess.run(["node", "--check", str(output)], check=True)
    if action == "assemble":
        return
    plugin, server = inputs("plugin", PLUGIN), inputs("mcp", SERVER)
    manifest = json.loads(plugin["manifest.json"])
    check(manifest["version"] == VERSION and manifest["minSupVersion"] == "20.4.0"
          and manifest["id"] == "sp-mcp-bridge" and manifest["iFrame"] is True, "Манифест не соответствует выпуску")
    check(VERSION.encode() in plugin["index.html"] and VERSION.encode() in plugin["plugin.js"]
          and VERSION.encode() in server["superproductivity_mcp/__init__.py"], "Разные версии Bridge и MCP")
    files = build_archives(plugin, server)
    sums = "".join(f"{hashlib.sha256(data).hexdigest()}  {file.name}\n" for file, data in files.items())
    if action == "build":
        for file, data in files.items():
            file.write_bytes(data)
        (ROOT / "SHA256SUMS").write_text(sums)
    verify(plugin, server)
    check(all(file.read_bytes() == data for file, data in files.items()), "Повторная сборка не совпадает")
    check((ROOT / "SHA256SUMS").read_text() == sums, "Неверные контрольные суммы")
    print(sums, end="")


if __name__ == "__main__":
    main()
