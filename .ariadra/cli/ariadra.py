"""Ariadra 本地工程资料辅助命令。"""

import argparse
import json
from pathlib import Path
import sys

if __name__ == "__main__":
    # Skill 可以安装在目标项目内，命令执行期间保持文件清单不变。
    sys.dont_write_bytecode = True

from catalog import local, read_catalog
from relations import changed, impact, inspect
from outline import check_outline
from consistency import check_consistency


def run(args):
    root = args.root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("目标根路径必须是目录")
    catalog = read_catalog(root)
    if args.command == "next-id":
        return {"id": catalog.next_id(args.kind)}, 0
    if args.command == "impact":
        if args.base is not None and not args.base.strip():
            raise ValueError("--base 需要非空提交名称")
        if args.base is not None and (args.path or args.id):
            raise ValueError("--base 不能与 --id 或 --path 同时使用")
        paths = set(args.path)
        for path in paths:
            local(root, path)
        if not paths and not args.id:
            paths = changed(root, args.base)
        return impact(catalog, args.id, paths), 0
    report = inspect(catalog)
    check_outline(catalog, report, args.item)
    if (args.links or args.module_graphs or args.facts is not None) and not args.consistency:
        raise ValueError("--links、--module-graphs 和 --facts 需与 --consistency 同时使用")
    if args.consistency:
        check_consistency(catalog, report, args.links, args.module_graphs, args.facts)
    return report, int(bool(report["errors"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True, help="已存在的目标项目根目录")
    cmds = parser.add_subparsers(dest="command", required=True)
    check = cmds.add_parser("check", help="检查需求层级、资料与追溯关系")
    check.add_argument("--item", action="append", default=[], help="用户确认的配置项名称，可重复指定")
    check.add_argument("--consistency", action="store_true", help="检查需求至实现的关联和本地链接")
    check.add_argument("--module-graphs", action="store_true", help="要求总体分解、层内分解和协作图齐全")
    check.add_argument("--links", action="append", default=[], help="额外检查指定 Markdown 的链接，可重复")
    check.add_argument("--facts", metavar="FILE", help="项目内配置事实 JSON，- 表示标准输入")
    cmds.add_parser("next-id", help="按同类最大序号查询下一编号，不预留").add_argument(
        "kind", choices=["REQ", "ARCH", "ADR"])
    diff = cmds.add_parser("impact", help="按编号、路径或 Git 变更定位资料")
    diff.add_argument("--id", action="append", default=[])
    diff.add_argument("--path", action="append", default=[])
    diff.add_argument("--base", help="比较指定提交和当前工作区，默认 HEAD")
    try:
        result, status = run(parser.parse_args())
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"ariadra: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return status


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    raise SystemExit(main())
