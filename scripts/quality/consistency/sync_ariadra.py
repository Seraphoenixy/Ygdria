"""将指定 Ariadra Skill 的只读命令复制到项目，供本地和 CI 使用。"""

import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("skill", type=Path, help="Ariadra Skill 目录")
    parser.add_argument("--check", action="store_true", help="只比对已固定的版本")
    args = parser.parse_args()
    source = args.skill / "scripts"
    if not all((source / name).is_file() for name in ("ariadra.py", "consistency.py", "diagrams.py")):
        parser.error("指定目录不包含支持模块图检查的 Ariadra")
    target = Path(__file__).resolve().parents[3] / ".ariadra" / "cli"
    files = {p.name: p.read_text("utf-8") for p in source.glob("*.py")}
    stale = {p.name for p in target.glob("*.py")} - files.keys()
    if stale:
        parser.error(f"存在多余的检查脚本，请先核对 {sorted(stale)}")
    for name, text in sorted(files.items()):
        path = target / name
        if path.is_file() and path.read_text("utf-8") == text:
            continue
        if args.check:
            parser.error(f"检查脚本版本不一致 {path}")
        target.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))
        print(path)


if __name__ == "__main__":
    main()
