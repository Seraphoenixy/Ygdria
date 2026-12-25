"""CI 在日志中列出变化涉及的模块和需求。全项目检查独立执行。"""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


def main():
    root = Path(__file__).resolve().parents[3]
    base = os.environ.get("BASE_SHA", "")
    if not base or not base.strip("0"):
        print("没有可比较的历史提交，本次仅执行全项目检查。")
        return
    if not re.fullmatch("[a-fA-F0-9]{40}", base):
        raise ValueError("变更基准需要完整提交标识")
    if subprocess.run(["git", "cat-file", "-e", base + "^{commit}"], cwd=root).returncode:
        print("原提交已不在检出历史中，跳过影响摘要。")
        return
    command = [sys.executable, "-B", ".ariadra/cli/ariadra.py", "--root", ".",
               "impact", "--base", base]
    data = json.loads(subprocess.check_output(command, cwd=root, encoding="utf-8"))
    affected = data["direct"] + data["related"]
    print(f"变更文件 {len(data['paths'])}，直接关联 {len(data['direct'])}，间接关联 {len(data['related'])}")
    for label, items in (
        ("需求", [key for key in affected if key.startswith("REQ-")]),
        ("设计与决策", [key for key in affected if not key.startswith("REQ-")]),
        ("工作约束", data["project_rules"]),
        ("未直接映射，需核对调用者与测试", data["unmapped"]),
        ("关联诊断", data["missing_inputs"]),
    ):
        if items:
            print(label, json.dumps(sorted(items), ensure_ascii=False))


if __name__ == "__main__":
    main()
