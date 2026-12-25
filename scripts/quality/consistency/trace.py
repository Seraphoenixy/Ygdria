"""合并设计中的实现入口与测试声明，按用例检查需求编号。"""

import argparse
from collections import Counter
from functools import lru_cache
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / ".ariadra/cli"))
from case_links import index_cases, python_cases
from catalog import associate, local, read_catalog, walk_files
from discovery import LINK
from relations import changed, impact

DETAIL = "docs/design/02-详细设计/"
SPECIAL = "docs/design/03-专项设计/"
VISUAL = "apps/web/quality/scenes.tsx"
SCENES = {VISUAL, "apps/web/quality/codeLines.tsx", "scripts/quality/startup.cjs",
          "apps/desktop/scripts/test-reader.ps1"}
PERF = "scripts/quality/performance.mts"


@lru_cache(None)
def lines(path):
    return (ROOT / path).read_text(encoding="utf-8-sig").splitlines()


def role(path):
    if (path in SCENES or path == PERF or re.search(
            r"\.(test|spec)\.[cm]?[jt]sx?$|(?:^|/)(?:test_\w+|\w+_test)\.py$|Test\.(java|kt)$", path)):
        return "verification"
    if (path.startswith(("apps/", "packages/")) and "/quality/" not in path
            and path.endswith((".ts", ".tsx", ".js", ".cjs", ".mjs", ".css", ".cpp",
                               ".rc", ".nsh", "/package.json"))):
        return "implementation"
    return "support"


def collect(paths):
    """参数化用例按声明计数。专项脚本按场景计数。"""
    js = []
    cases = {}
    for path in paths:
        if role(path) != "verification":
            continue
        group = cases[path] = []
        if path in SCENES:
            for i, line in enumerate(lines(path), 1):
                match = re.match(r"^\s*(?://|#) @case (\S+) (.+)$", line)
                if match:
                    group.append(dict(line=i, title=match[1], tag="// " + match[2]))
        elif path.endswith(".py"):
            cases[path] = python_cases(local(ROOT, path))
        elif path.endswith((".java", ".kt")):
            source = lines(path)
            for i, line in enumerate(source):
                if re.match(r"^\s*@Test\b", line):
                    group.append(dict(line=i+1, title=source[i+1].strip(),
                                      tag=source[i-1].strip() if i else ""))
        else:
            js.append(path)
    if js:
        result = subprocess.check_output(
            ["node", "scripts/quality/consistency/cases.mjs"], cwd=ROOT,
            input=json.dumps(js), encoding="utf-8",
        )
        cases.update(json.loads(result))
    return cases


@lru_cache(None)
def inventory():
    return collect(file.relative_to(ROOT).as_posix()
                   for name in ("apps", "packages", "scripts")
                   for file in walk_files(ROOT, ROOT / name))


def trace(records):
    result = {}
    for key, record in records.items():
        doc = record["document"]
        if not doc.startswith(DETAIL) or "#" not in key:
            continue
        start = int(record["location"].rsplit(":", 1)[1])
        reqs = [x for x in record["links"] if x.startswith("REQ-")]
        if len(reqs) != 1:
            raise ValueError(f"{key} 详细设计条目需要单独对应一条需求")
        req = reqs[0]
        if req in result:
            raise ValueError(f"{req} 详细设计追溯重复 {key}")
        entry = result[req] = {"design": key, "implementation": [], "verification": []}
        for line in lines(doc)[start:]:
            if re.match(r"^#{1,6} ", line):
                break
            for label, field in (("待验证", "pending"), ("实现偏差", "variance"),
                                 ("验证范围", "scope")):
                if line.startswith(f"- {label} "):
                    entry[field] = line.split("[", 1)[0].removeprefix(f"- {label} ").strip()
            if not line.startswith(("- 实现位置 ", "- 验证范围 ")):
                continue
            field = "implementation" if line.startswith("- 实现位置 ") else "verification"
            for link in LINK.finditer(line):
                path = (ROOT / doc).parent.joinpath(link[2]).resolve().relative_to(ROOT).as_posix()
                if role(path) != field or not (ROOT / path).is_file():
                    raise ValueError(f"{req} 文件用途或位置错误 {path}")
                entry[field].append(path)
        if not entry["implementation"]:
            raise ValueError(f"{req} 缺少产品入口")
        declared = set(entry["implementation"] + entry["verification"])
        if declared != set(record["source"]):
            raise ValueError(f"{req} 追溯字段与影响查询不一致 {declared ^ set(record['source'])}")
    return result


def bind(catalog, errors):
    mapping = trace(catalog.records)
    requirements = {key for key in catalog.records if key.startswith("REQ-")}
    index = index_cases(inventory(), requirements, errors)
    for req, row in mapping.items():
        targets = index.get(req, [])
        paths = {x.split("#")[0] for x in targets}
        for path in set(row["verification"]) - paths:
            errors.append(f"{req} 设计引用的测试文件没有对应标注 {path}")
        # 以用例声明为准。新用例可直接参与双向查询，无须在设计中重复登记。
        for path in sorted(paths - set(row["verification"])):
            associate(catalog, row["design"], "source", path, next(
                t.replace("#L", ":") for t in targets if t.startswith(path + "#")))
        row["verification"] = targets
    return mapping


def check(catalog):
    errors = []
    mapping = bind(catalog, errors)
    requirements = {key for key in catalog.records if key.startswith("REQ-")}
    covered = {r for k in catalog.modules for r in catalog.records[k]["links"]}
    if requirements != mapping.keys() or requirements - covered:
        raise ValueError(f"缺少详细设计或职责模块 {requirements - (mapping.keys() & covered)}")
    for key, item in catalog.records.items():
        if key in catalog.modules or not item["document"].startswith("docs/design/"):
            continue
        if not item["document"].startswith((DETAIL, SPECIAL)):
            raise ValueError(f"工程说明不能用作产品需求的实现条目 {key}")
        if item["document"].startswith(SPECIAL):
            reqs = requirements.intersection(item["links"])
            if len(reqs) != 1 or not set(item["source"]) <= set(mapping[reqs.pop()]["implementation"]):
                raise ValueError(f"配置入口未归入对应行为 {key}")
    registered = re.findall(r'^\s*\["([^"]+)",\s*\d+,\s*\d+\]',
                            "\n".join(lines("scripts/quality/capture.cjs")), re.M)
    if not registered or Counter(registered) != Counter(c["title"] for c in inventory()[VISUAL]):
        errors.append("视觉场景名称与离屏检查清单不一致")
    if errors:
        raise ValueError("\n".join(errors))
    return mapping


def query(catalog, args):
    paths = set(args.path)
    for path in paths:
        local(ROOT, path)
    if args.base is not None and (not args.base.strip() or paths or args.id):
        raise ValueError("--base 需要独立指定有效提交")
    if not paths and not args.id:
        paths = changed(ROOT, args.base)
    errors = []
    try:
        mapping = bind(catalog, errors)
    except (ValueError, OSError) as error:
        errors.append(str(error))
        mapping = {}
    report = impact(catalog, args.id, paths)
    report["missing_inputs"].extend(errors)
    selected = set(report["direct"] + report["related"])
    report["trace"] = {req: entry for req, entry in mapping.items()
                       if req in selected or entry["design"] in selected}
    report["cases"] = {}
    for path, group in inventory().items():
        if path not in paths:
            continue
        report["cases"][path] = group
    return report


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--id", action="append", default=[])
    parser.add_argument("--path", action="append", default=[])
    parser.add_argument("--base")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        catalog = read_catalog(ROOT)
        if args.check:
            rows = check(catalog)
            total = sum(map(len, inventory().values()))
            linked = {case for row in rows.values() for case in row["verification"]}
            print(f"测试声明 {total} 条，关联需求 {len(linked)} 条，工程检查 {total-len(linked)} 条",
                  file=sys.stderr)
        else:
            print(json.dumps(query(catalog, args), ensure_ascii=False, indent=2))
    except (ValueError, OSError) as error:
        sys.exit(str(error))
