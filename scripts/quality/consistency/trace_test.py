"""验证项目追溯的正向、反向查询和异常分支。"""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import trace
from relations import impact


class TraceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalog = trace.read_catalog(trace.ROOT)
        cls.rows = trace.check(cls.catalog)

    # 工程检查 共享实现与视觉检查的反向查询
    def test_reverse(self):
        cases = {
            "packages/editor/src/table-layout.ts": {"REQ-020", "REQ-137", "REQ-150"},
            "apps/web/quality/codeLines.tsx": {"REQ-019"},
            "apps/web/src/hooks/useSync.editing.test.tsx": {"REQ-060"},
            "scripts/quality/baselines/table.png": set(),
            "apps/web/quality/PhoneWorkspace.tsx": set(),
            "scripts/quality/capture.cjs": set(),
        }
        for path, expected in cases.items():
            with self.subTest(path=path):
                found = impact(self.catalog, [], {path})
                self.assertEqual({x for x in found["related"] if x.startswith("REQ-")}, expected)

    # 工程检查 实现与用例的双向可达性
    def test_every_entry_is_reachable(self):
        by_path = {}
        for req, row in self.rows.items():
            result = impact(self.catalog, [req], set())
            self.assertIn(row["design"], result["related"])
            for path in row["implementation"] + [x.split("#")[0] for x in row["verification"]]:
                by_path.setdefault(path, set()).add(req)
        for path, expected in by_path.items():
            actual = impact(self.catalog, [], {path})["related"]
            self.assertFalse(expected.difference(actual), path)

    # 工程检查 详细设计缺失或重复
    def test_missing_and_duplicate(self):
        key = self.rows["REQ-020"]["design"]
        item = self.catalog.records[key]
        with patch.dict(self.catalog.records, {}):
            del self.catalog.records[key]
            with self.assertRaisesRegex(ValueError, "REQ-020"):
                trace.check(self.catalog)
        with self.assertRaisesRegex(ValueError, "重复"):
            trace.trace({key: item, key + "副本": item})
        with self.assertRaisesRegex(ValueError, "单独"):
            trace.trace({key: {**item, "links": ["REQ-020", "REQ-038"]}})

    # 工程检查 产品入口与验证文件混用
    def test_wrong_file(self):
        key = self.rows["REQ-020"]["design"]
        item = self.catalog.records[key]
        doc = item["document"]
        original = trace.lines
        text = "\n".join(original(doc))
        for old, new, reason in [
            ("packages/editor/src/table-layout.ts", "scripts/quality/baselines/table.png", "用途"),
            ("packages/editor/src/table-layout.ts", "packages/editor/src/table-actions.test.ts", "用途"),
        ]:
            with self.subTest(new=new):
                self.assertIn(old, text)
                changed = text.replace(old, new).splitlines()
                with patch.object(trace, "lines", lambda p: changed if p == doc else original(p)):
                    with self.assertRaisesRegex(ValueError, reason):
                        trace.trace({key: item})

    # 工程检查 没有测试的需求仍能查询产品入口
    def test_requirement_without_tests(self):
        key = self.rows["REQ-020"]["design"]
        item = self.catalog.records[key]
        path = "packages/editor/src/table-layout.ts"
        source = ["#### 表格编辑", "- 关联需求 REQ-020", f"- 实现位置 [列宽](../../../{path})"]
        with patch.object(trace, "lines", return_value=source):
            data = trace.trace({key: {**item, "location": "table:1", "source": [path]}})
        self.assertEqual(data["REQ-020"]["implementation"], [path])
        self.assertEqual(data["REQ-020"]["verification"], [])

    # 工程检查 同一文件内的漏标、无效编号和参数化声明
    def test_case_annotations(self):
        with TemporaryDirectory() as directory:
            file = Path(directory) / "mixed.test.ts"
            file.write_text("""
import { test as sample } from "vitest";
// REQ-020
it.each([1,2])("width %s", n => expect(n).toBeGreaterThan(0));
test("missing", () => expect(1).toBe(1));
// REQ-999
sample("bad", () => expect(1).toBe(1));
// 工程检查 测试环境
test.skipIf(false)("environment", () => expect(true).toBe(true));
// it("comment", () => {});
""", encoding="utf-8")
            cases = trace.collect([str(file)])
        errors = []
        index = trace.index_cases(cases, {"REQ-020"}, errors)
        self.assertEqual(len(cases[str(file)]), 4)
        self.assertEqual(index["REQ-020"], [f"{file}#L4"])
        self.assertEqual(len(errors), 2)
        self.assertIn("#L5", errors[0])
        self.assertIn("REQ-999", errors[1])


if __name__ == "__main__":
    unittest.main()
