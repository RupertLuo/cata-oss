// Renderer help content. Destinations only navigate; they never submit work.
export const guideTopics = [
  {
    id: "task", group: "开始使用", label: "新建任务", title: "把想完成的事，直接告诉 Cata",
    description: "提问、写作、分析资料，都可以从一个任务开始。",
    steps: ["点击「新建任务」，说明目标、背景和希望得到的结果。", "需要依据时，在输入框添加文件或资料，再选择合适的模型。", "确认内容后发送；结果和后续追问会保留在同一个任务中。"],
    example: "帮我整理这份材料的核心结论，列出证据、疑点和下一步行动。",
    tip: "不确定怎么写？「快速启动」提供现成的任务入口。发送后才开始执行。",
    action: "打开新任务", destination: "conversation",
  },
  {
    id: "feed", group: "开始使用", label: "订阅与推荐", title: "从你的关注，建立每天的信息入口",
    description: "公众号和行业信息汇聚到首页「为你推荐」，同一事件的报道可以一起阅读。",
    steps: ["打开微信公众号，点击「立即订阅公众号」或管理入口，选择感兴趣的信息源。", "订阅后等待文章同步与整理，再回到首页「为你推荐」。也可以先浏览行业信息。", "打开推荐查看摘要与相关报道；有价值的事件可收藏，需要深入了解时再点击「继续研究」。"],
    tip: "刚订阅时可能需要等待同步；页面出现加载失败时先重试。生成速读和继续研究会使用个人积分。",
    action: "选择公众号", destination: "wechat",
    secondary: { label: "先浏览行业信息", destination: "rss" },
  },
  {
    id: "library", group: "开始使用", label: "资料与收藏", title: "留下资料，让下一次研究接着进行",
    description: "在首页「Readlist」整理阅读材料，在「已收藏」回看保存的内容。",
    steps: ["阅读公众号、行业信息或研报时，留下需要反复参考的材料，在「Readlist」集中查看。", "打开资料预览；在推荐卡片或详情中点击收藏，保存整组报道。", "将推荐卡片拖到侧栏任务或输入框，也可右键选择「发送到对话」，再输入问题并发送。"],
    tip: "加入对话只准备引用；你可以继续编辑问题，再决定何时发送。",
    action: "打开 Readlist", destination: "library",
  },
  {
    id: "research", group: "研究与创作", label: "研报仓库", title: "先找材料，再带着证据研究",
    description: "查找研报，阅读原文，把相关材料用于后续分析。",
    steps: ["进入研报仓库，用公司、行业或主题关键词查找资料。", "打开报告阅读，核对发布日期和研究范围。", "将需要的材料加入资料或对话，再明确提出对比、总结或深入分析的问题。"],
    tip: "先缩小主题和时间范围，更容易找到适合当前问题的材料。",
    action: "打开研报仓库", destination: "researchRepository",
  },
  {
    id: "market", group: "研究与创作", label: "看盘与企业", title: "把市场变化放回研究背景中",
    description: "在首页「看盘」查看行情，也可以关注企业动态。",
    steps: ["打开「看盘」，选择想查看的市场或标的。", "结合行情、新闻与已有资料，判断哪些变化值得进一步核实。", "使用「结合行情继续研究」发起分析；关注企业可从企业页面管理。"],
    tip: "看盘目前为 Beta；行情与分析供研究参考，注意数据时间。主动研究会启动 AI 任务。",
    action: "打开看盘", destination: "market",
    secondary: { label: "关注企业", destination: "followedCompanies" },
  },
  {
    id: "meeting", group: "研究与创作", label: "会议纪要", title: "从会议材料中整理结论与行动项",
    description: "通过会议纪要入口处理录音材料，回看转写和整理结果。",
    steps: ["进入会议纪要，按页面提示选择录音或导入已有音频。", "准备好材料后启动处理，并在页面查看进度。", "核对转写中的人名、数字和结论，再整理需要跟进的行动项。"],
    tip: "开始录音前，确认参与者知情，并按页面提示配置录音权限。",
    action: "打开会议纪要", destination: "meeting",
  },
  {
    id: "ppt", group: "研究与创作", label: "PPT Pro", title: "把观点和材料变成演示文稿",
    description: "新建演示文稿，或基于已有 PPT 继续修改。",
    steps: ["进入 PPT Pro，选择新建或修改已有演示文稿。", "填写主题、受众与内容要求，按需添加参考资料和模板。", "确认后开始生成，查看结果，再提出具体的修改要求。"],
    example: "面向业务团队，做一份季度复盘：核心成果、问题原因和下季度计划。",
    tip: "先说明演示对象和要传达的结论，再补充视觉风格。生成会启动 AI 任务。",
    action: "打开 PPT Pro", destination: "pptPro",
  },
  {
    id: "todos", group: "日常工作", label: "待办", title: "把需要跟进的事记下来",
    description: "用自然语言记录事项，在首页或待办页查看和完成。",
    steps: ["打开待办，或点击首页待办栏的「+」。", "描述要做的事和时间，检查识别出的事项与日期。", "完成后勾选复选框；推荐详情中的内容也可以加入待办。"],
    example: "明天下午三点核对季度数据，周五前整理复盘材料。",
    tip: "日期、项目和优先级越清楚，越方便后续安排。",
    action: "打开待办", destination: "todos",
  },
  {
    id: "skills", group: "日常工作", label: "技能与快速启动", title: "用现成能力开始一项专业工作",
    description: "快速启动提供任务入口，技能库帮助你了解可用的专业能力。",
    steps: ["打开快速启动，选择与你的目标相符的任务。", "补充自己的问题和资料，确认后开始。", "在技能库查看可用技能与工具；普通对话也能根据任务使用适合的技能。"],
    tip: "例如：先订阅信息源，再在新任务中提出「整理我今天订阅的新闻」。",
    action: "打开快速启动", destination: "quickstart",
    secondary: { label: "浏览技能库", destination: "integrations" },
  },
  {
    id: "workspace", group: "日常工作", label: "项目与设置", title: "让长期工作保持有序",
    description: "把相关任务放在项目中，并按自己的习惯调整工作台。",
    steps: ["在侧栏「项目」中打开或创建项目，把相关任务归在一起。", "从侧栏返回历史任务继续追问；暂时不用的任务可以归档。", "打开设置调整工作习惯，查看账号、模型和服务状态。"],
    tip: "继续已有任务可以保留上下文；开始新主题时，再新建任务。",
    action: "打开设置", destination: "settings",
  },
] as const;

export type GuideTopicId = typeof guideTopics[number]["id"];
export type GuideDestination = typeof guideTopics[number]["destination"]
  | "rss" | "followedCompanies" | "integrations";
