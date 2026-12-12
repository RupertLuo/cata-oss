// Boundary: Workbench Renderer launcher catalog; declares visible options without executing workflows.

export interface LauncherOption {
  id: string;
  label: string;
  description: string;
  disabled?: boolean;
}

export interface LauncherSelectParameter {
  id: string;
  kind: "select";
  title: string;
  summary: string;
  defaultValue: string;
  options: readonly LauncherOption[];
}

export interface LauncherYearRangeParameter {
  id: string;
  kind: "yearRange";
  title: string;
  summary: string;
  defaultValue: string;
  minimum: number;
  maximum: number;
}

export type LauncherParameter = LauncherSelectParameter | LauncherYearRangeParameter;

export interface LauncherProductDefinition {
  id: string;
  title: string;
  summary: string;
  guidance?: string;
  badge: string;
  icon: string;
  status: "ready" | "pending";
  requiredSkillId: string | null;
  parameters: readonly LauncherParameter[];
}

export interface LauncherStage {
  id: string;
  number: string;
  title: string;
  summary: string;
  items: readonly LauncherProductDefinition[];
}

type OptionDefinition = readonly [
  id: string,
  label: string,
  description: string,
  disabled?: boolean,
];

function select(
  id: string,
  title: string,
  summary: string,
  defaultValue: string,
  definitions: readonly OptionDefinition[],
): LauncherSelectParameter {
  return {
    id,
    kind: "select",
    title,
    summary,
    defaultValue,
    options: definitions.map(([optionId, label, description, disabled]) => ({
      id: optionId,
      label,
      description,
      ...(disabled ? { disabled: true } : {}),
    })),
  };
}

const stages: LauncherStage[] = [
  {
    id: "opportunity-judgement",
    number: "1",
    title: "机会研究与判断",
    summary: "重点根据行业研究、公司材料形成行业机会判断分析",
    items: [
      {
        id: "industry-research-report",
        title: "行业研究报告生成",
        summary: "从主题或公司名单进入行业研究，形成行业观点、机会地图或一页通览。",
        badge: "研",
        icon: "file-text",
        status: "ready",
        requiredSkillId: "market-research-report",
        parameters: [
          select("reportShape", "报告形态", "决定报告组织方式、篇幅和重点。", "deep", [
            ["deep", "行业深度报告", "完整呈现产业结构、竞争格局、机会约束、估值、尽调和跟踪框架，20-50页"],
            ["alpha", "Alpha机会地图", "强调可研究环节、潜在项目线索、标的筛选标准、约束因素等，10-20页"],
            ["onepage", "一页通览", "压缩为核心判断、关键图表、结论边界、主要风险和下一步动作。"],
          ]),
          select("readerBackground", "阅读用户背景", "控制解释密度、术语处理和附件生成。", "professional", [
            ["beginner", "行业初学者", "正文降低黑话密度，附件增加行业基础知识和核心术语释义。"],
            ["professional", "专业读者", "直接进入行业判断、产业结构、竞争格局、估值和跟踪。"],
          ]),
          select("researchScope", "研究边界", "限定市场范围、数据口径和公司样本。", "china", [
            ["china", "中国市场", "强调国内政策、数据、客户、供应链等"],
            ["global", "全球市场", "强调全球需求、技术路线、头部公司、供应链分工和跨国竞争格局。"],
            ["china-us", "中美市场比较", "强调技术差距、政策限制、供应链安全、国产替代和可替代环节。"],
            ["custom", "用户自定义", "按用户输入的地域、时间范围、产业链环节或投资阶段组织报告。"],
          ]),
        ],
      },
      {
        id: "company-research-report",
        title: "公司研究报告生成",
        summary: "围绕单一公司形成业务、竞争、财务、管理层、风险与关键事件研究报告。",
        guidance: "建议上传企业 BP并补充公司名称、关注重点和报告用途；没有 BP 也可以直接描述公司结合公开资料开展研究。",
        badge: "企",
        icon: "building-2",
        status: "ready",
        requiredSkillId: "company-research-report",
        parameters: [],
      },
      {
        id: "deep-report",
        title: "论文级报告生成",
        summary: "基于系统检索、严谨论证和可核验引用，生成结构完整的论文级深度研究报告。",
        badge: "论",
        icon: "book-open",
        status: "ready",
        requiredSkillId: "deep-report",
        parameters: [],
      },
      {
        id: "industry-chain-map",
        title: "产业链分析",
        summary: "分析上下游、关键环节、代表公司和行业机会",
        badge: "链",
        icon: "git-branch",
        status: "ready",
        requiredSkillId: "map-industry-chain",
        parameters: [select("mapScope", "图谱范围", "决定公司清单和来源口径。", "china", [
          ["china", "中国重点", "以国内政策、供应链、A 股/港股公司和国产替代为主。"],
          ["global-china", "全球+中国", "全球结构和中国代表公司并列，适合新兴技术和跨境产业。"],
          ["custom", "自定义范围", "由任务目标里的地区、技术路线或客户场景限定。"],
        ])],
      },
      {
        id: "competitive-analysis",
        title: "竞争格局分析",
        summary: "分析竞争对手、竞争地图和差异化判断",
        badge: "竞",
        icon: "radar",
        status: "ready",
        requiredSkillId: "competitive-analysis",
        parameters: [select("comparisonBasis", "比较维度", "决定竞争地图和对比表的主轴。", "product-market", [
          ["product-market", "产品与市场", "产品功能、客户群、价格带、渠道和商业模式。"],
          ["technology-supply", "技术与供应链", "技术路线、核心壁垒、供应链位置和国产替代。"],
          ["strategy-finance", "战略与财务", "规模、增长、盈利、融资能力和战略选择。"],
        ])],
      },
    ],
  },
  {
    id: "valuation-benchmark",
    number: "2",
    title: "估值与对标",
    summary: "把项目放进可比体系，形成估值、交易和回报判断。",
    items: [
      {
        id: "a-share-comps-analysis",
        title: "可比公司定位与分析",
        summary: "筛选 A 股可比公司，横向比较财务质量、成长性和相对估值倍数。",
        badge: "A",
        icon: "bar-chart-3",
        status: "ready",
        requiredSkillId: "find-a-share-comps",
        parameters: [select("analysisDepth", "分析深度", "决定输出是快速对标还是完整财务与估值分析。", "full", [
          ["full", "财务+估值全量", "财务质量、成长性、经营指标和估值倍数都纳入。"],
          ["valuation-first", "估值优先", "重点看 P/E、EV/EBITDA、EV/Revenue 和估值差异。"],
          ["financial-first", "财务优先", "重点看收入增长、利润率、现金流、杠杆和经营质量。"],
        ])],
      },
      {
        id: "transaction-valuation-samples",
        title: "可比交易案例查询",
        summary: "查询可用于估值对标的控股收购、并购或重大资产交易案例，提取交易倍数和定价口径。",
        badge: "交",
        icon: "search-check",
        status: "ready",
        requiredSkillId: "find-ma-comparable-transactions",
        parameters: [select("transactionScope", "交易范围", "决定是否只看控股收购，还是扩展相邻样本。", "control-acquisition", [
          ["control-acquisition", "控股收购", "只保留取得控制权的股权、资产或业务收购。"],
          ["a-share-disclosure", "A股披露优先", "优先上市公司公告、重组报告书和估值报告。"],
          ["cross-border", "跨境样本", "针对境外标的或跨境交易，兼顾地区可比性。"],
        ])],
      },
      {
        id: "dcf-model",
        title: "DCF 估值模型",
        summary: "构建现金流预测、WACC、TV、敏感性和估值区间。",
        badge: "D",
        icon: "bar-chart-3",
        status: "ready",
        // This is an independent financial-model Skill. Cata Office is an editor-only
        // surface and must never be selected as an Agent generation capability.
        requiredSkillId: "financial-model",
        parameters: [select("modelFocus", "模型重点", "决定优先展开的模型区块。", "full-dcf", [
          ["full-dcf", "完整 DCF", "预测期现金流、WACC、终值、敏感性和估值区间均展开。"],
          ["assumptions-only", "假设表优先", "先搭业务驱动和关键假设，不急于完整估值。"],
          ["sensitivity", "敏感性优先", "重点看折现率、终值、增长率、毛利率等变量对估值影响。"],
        ])],
      },
    ],
  },
  {
    id: "diligence-investment",
    number: "3",
    title: "尽调与投决",
    summary: "把风险、条款、结构和投资建议整理成可以决策的材料。",
    items: [
      {
        id: "dd-checklist",
        title: "尽调清单",
        summary: "生成尽调请求清单、状态追踪和红旗事项。",
        badge: "清",
        icon: "clipboard-check",
        status: "ready",
        requiredSkillId: "dd-checklist",
        parameters: [select("checklistMode", "清单模式", "决定清单颗粒度和红旗提示强度。", "comprehensive", [
          ["comprehensive", "综合尽调清单", "覆盖业务、财务、法务、税务、行业和管理层访谈。"],
          ["red-flags", "红旗优先", "优先生成风险排查、缺证追踪和高优先级问题。"],
          ["materials-request", "资料请求版", "适合直接发给公司或中介的资料清单。"],
        ])],
      },
      {
        id: "management-interview-outline",
        title: "管理层访谈提纲生成",
        summary: "生成针对管理层访谈的问题提纲、追问路径和红旗探查点。",
        badge: "访",
        icon: "mic",
        status: "ready",
        requiredSkillId: "dd-meeting-prep",
        parameters: [],
      },
      {
        id: "equity-structure-diagram",
        title: "股权结构图生成",
        summary: "基于股权表、工商资料或交易文件，生成来源可追溯、关系可核验的股权结构图。",
        badge: "股",
        icon: "network",
        status: "ready",
        requiredSkillId: "complex-structure-diagram",
        parameters: [],
      },
      {
        id: "investment-agreement-review",
        title: "投资协议审阅",
        summary: "识别条款冲突、投资人风险和谈判点。",
        badge: "约",
        icon: "file-pen",
        status: "ready",
        requiredSkillId: "investment-agreement-review",
        parameters: [
          select("documentSet", "文件范围", "决定审阅口径和缺失文件提示。", "investment-agreement", [
            ["investment-agreement", "投资协议", "重点审出资、交割、陈述保证、违约和退出安排。"],
            ["shareholder-agreement", "股东协议", "重点审治理、表决、优先权、限制转让和退出。"],
            ["term-sheet", "Term Sheet", "重点审关键商务条款、保护性条款和后续正式协议缺口。"],
            ["mixed-documents", "整套交易文件", "多文件交叉审，重点找冲突和缺口。"],
          ]),
        ],
      },
    ],
  },
  {
    id: "portfolio-followup",
    number: "4",
    title: "投后跟踪",
    summary: "追踪投后企业和专项问题，形成定期投后报告",
    items: [
      {
        id: "post-investment-report",
        title: "投后报告生成",
        summary: "汇总经营、财务、融资和风险事项，形成投后跟踪报告。",
        badge: "后",
        icon: "trending-up",
        status: "pending",
        requiredSkillId: null,
        parameters: [],
      },
      {
        id: "professional-memo",
        title: "专业事项分析备忘录",
        summary: "围绕投后、条款、治理、合规或专项问题生成正式分析备忘录。",
        badge: "备",
        icon: "file-pen",
        status: "ready",
        requiredSkillId: "professional-memo-writing",
        parameters: [],
      },
      {
        id: "precedent-case-search",
        title: "案例检索",
        summary: "检索问询、披露、会计处理或交易安排的可借鉴案例，形成可核验的案例证据包。",
        badge: "例",
        icon: "search-check",
        status: "ready",
        requiredSkillId: "finding-market-comparable-cases",
        parameters: [select("precedentType", "案例类型", "决定优先检索的来源和整理字段。", "inquiry-reply", [
          ["inquiry-reply", "问询回复", "找交易所、监管问询和回复中的关注点、论证路径和证据要求。"],
          ["disclosure-wording", "披露表述", "找招股书、重组报告书、公告或年报中的可借鉴写法。"],
          ["accounting-treatment", "会计处理", "找收入确认、合并范围、股份支付、金融工具等处理口径。"],
          ["deal-arrangement", "交易安排", "找交易结构、对赌、回购、业绩承诺、锁定期或治理安排先例。"],
        ])],
      },
    ],
  },
];

export const QUICKSTART_STAGES: readonly LauncherStage[] = deepFreeze(stages);

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}
