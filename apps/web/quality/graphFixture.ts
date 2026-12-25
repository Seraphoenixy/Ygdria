import type { GraphData } from "@ygdria/contracts";
import type { YgdriaClient } from "@ygdria/api-client";

const groups = [
  [
    "软件安全工程",
    "风险评估",
    "危险分析方法",
    "故障树分析",
    "要求分配",
    "SWE-138 软件安全验证",
    "安全审计",
    "架构设计",
    "系统边界",
    "适用标准",
    "安全性分析",
  ],
  [
    "项目管理",
    "里程碑",
    "技术评审",
    "交付物",
    "配置管理",
    "项目计划",
    "成本估算",
    "采购管理",
    "变更控制",
  ],
  [
    "测试与验证",
    "覆盖率分析",
    "系统测试",
    "测试计划",
    "集成测试",
    "单元测试",
    "验收记录",
    "问题跟踪",
  ],
  ["知识管理", "文档规范", "术语表", "方法与工具", "参考资料", "笔记模板", "经验教训"],
  ["质量保证", "质量度量", "过程改进", "审计记录", "缺陷管理", "不符合项", "检查清单"],
  ["会议纪要", "技术分享", "下周计划", "资料索引"],
];

const graph: GraphData = { nodes: [], edges: [] };
const link = (source: string, target: string) => graph.edges.push({ source, target, kind: "link" });
groups.forEach((titles, group) =>
  titles.forEach((title, index) => {
    const id = group + "-" + index;
    graph.nodes.push({ id, title, isProtected: id === "1-7" });
    if (group === 5) return;
    if (index) link(group + "-" + (index < 6 ? 0 : (index % 4) + 1), id);
    else if (group) link("0-" + group, id);
  }),
);

export const graphClient = {
  graph: async () => graph,
  tree: async () => [
    { placementId: "root", parentPlacementId: null, isSystem: true },
    ...groups.flatMap((titles, group) =>
      titles.slice(0, 4).map((title, index) => ({
        title,
        noteId: group + "-" + index,
        placementId: group + "-" + index,
        parentPlacementId: index ? group + "-0" : "root",
        isProtected: group === 1 && index === 2,
        type: index === 3 ? "code" : "text",
      })),
    ),
  ],
} as unknown as YgdriaClient;
