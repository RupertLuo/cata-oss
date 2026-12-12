// Renderer task suggestions; prompts remain editable before execution.
import {
  Building2,
  ClipboardCheck,
  FileText,
  LineChart,
  Presentation,
  Table2,
} from "lucide-react";

export interface WelcomeStarter {
  id: "industry" | "company" | "diligence" | "slides" | "sheets" | "docs";
  title: string;
  summary: string;
  prompt: string;
  skillId?: string;
}

export const WELCOME_STARTERS = [
  {
    id: "industry",
    title: "行业研究报告",
    summary: "市场、产业链、格局与机会",
    icon: LineChart,
    prompt:
      "请生成一份行业研究报告。请先确认研究行业、时间范围与核心问题，再基于当前资料梳理市场空间、产业链、竞争格局、关键趋势和投资机会。",
    skillId: "market-research-report",
  },
  {
    id: "company",
    title: "公司研究报告",
    summary: "业务、财务、壁垒与风险",
    icon: Building2,
    prompt:
      "请生成一份公司研究报告。请基于当前资料梳理公司业务、商业模式、竞争优势、财务表现、关键风险与估值关注点，并列出仍需补充验证的问题。",
    skillId: "company-research-report",
  },
  {
    id: "diligence",
    title: "尽调材料审阅",
    summary: "矛盾、缺口、风险与追问",
    icon: ClipboardCheck,
    prompt:
      "请审阅当前资料，识别事实矛盾、数据口径差异、信息缺口和潜在风险，输出问题清单、证据出处及下一轮管理层访谈问题。",
    skillId: "due_diligence_report",
  },
  {
    id: "slides",
    title: "制作 PPT",
    summary: "进入 PPT Pro 专用工作台",
    icon: Presentation,
    prompt:
      "请帮我制作一份演示文稿。先与我确认主题、受众、使用场景和页数，再基于我提供的资料组织故事线、关键结论和图表，生成可编辑的 PPT。",
  },
  {
    id: "sheets",
    title: "数据分析",
    summary: "从表格中找到关键变化",
    icon: Table2,
    prompt:
      "请帮我分析一份数据表。先确认数据文件与分析目标，检查缺失值和统计口径，再提炼趋势、差异与异常，输出含图表和分析结论的 Excel 文件。",
  },
  {
    id: "docs",
    title: "撰写文档",
    summary: "从零散素材到完整文稿",
    icon: FileText,
    prompt:
      "请帮我撰写一份结构清晰的专业文档。先确认主题、读者和文档类型，再基于我提供的素材拟定提纲、完善论据，生成可编辑的 Word 文档。",
  },
] satisfies readonly (WelcomeStarter & { icon: typeof LineChart })[];

export const WELCOME_SHOWCASES = [
  {
    id: "research",
    starterId: "industry",
    label: "深度研究",
    title: "从一个问题，到一份有据可查的研究",
    description: "梳理产业链、对比竞争格局，让资料里的线索成为清晰的判断。",
    tags: ["行业全景", "竞争格局", "来源追溯"],
    action: "试试行业研究",
    artifact: "行业研究报告",
    subtitle: "从全景到关键机会",
    sections: ["01  市场与产业链", "02  竞争格局", "03  趋势与机会"],
  },
  {
    id: "slides",
    starterId: "slides",
    label: "演示创作",
    title: "把想法讲清楚，也让成果更出彩",
    description:
      "从汇报素材出发，整理故事线、提炼核心观点，制作可编辑的演示文稿。",
    tags: ["汇报提纲", "图表表达", "可编辑 PPT"],
    action: "试试制作 PPT",
    artifact: "下一次汇报，从这里开始",
    subtitle: "观点 · 证据 · 行动",
    sections: ["核心观点", "关键证据", "下一步行动"],
  },
  {
    id: "sheets",
    starterId: "sheets",
    label: "数据分析",
    title: "让每一张表格，都能回答业务问题",
    description:
      "整理数据口径、识别趋势与异常，用图表和结论呈现值得关注的变化。",
    tags: ["数据整理", "趋势对比", "Excel 交付"],
    action: "试试数据分析",
    artifact: "业务数据分析",
    subtitle: "用数据理解变化",
    sections: ["指标", "本期", "趋势"],
  },
  {
    id: "diligence",
    starterId: "diligence",
    label: "材料审阅",
    title: "资料再多，也不遗漏关键问题",
    description:
      "交叉核对材料中的事实与数字，整理信息缺口和风险，准备下一轮追问。",
    tags: ["交叉核验", "风险清单", "访谈问题"],
    action: "试试尽调审阅",
    artifact: "尽调问题清单",
    subtitle: "让每个问题都有出处",
    sections: ["核对数据口径", "标记信息缺口", "整理访谈问题"],
  },
] as const;
