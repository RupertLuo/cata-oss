"""Render the twelve Market figure groups from the checked-in research fixture."""

from __future__ import annotations

import argparse
import json
import textwrap
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Circle, FancyBboxPatch, Rectangle


ROOT = Path(__file__).resolve().parents[3]
MARKET = ROOT / "deep-research/examples/market-research-fixture"
MANUSCRIPT = Path(__file__).with_name("mixed-manuscript-v3.md")
BLUE = "#176B87"
TEAL = "#64CCC5"
NAVY = "#053B50"
ORANGE = "#E07A3F"
GOLD = "#D9A441"
GRAY = "#667085"
LIGHT = "#EAF2F5"
RED = "#B5474D"
GREEN = "#2E7D5B"
LIMITATIONS = {
    "market-definition": "结构位置不表示金额比例。",
    "history-forecast": "折线为 analyst scenarios",
    "tam-sam-som": "圆面积为结构示意",
    "regions-segments": "97.4825% coverage",
    "drivers-trends": "announced/ordered status",
    "competition": "图中全国结构不代表地方准入。",
    "customers": "inference/evidence gap 不能被图形当作观测事实。",
    "technology": "10% 是 analyst tracking threshold，不是 official forecast；maturity placement 不是采用率。",
    "regulation": "未把 regional schedule 改写为 adoption。",
    "risk": "R10 的低分并未隐藏其 conclusion-invalidating consequence。",
    "strategy": "`Selective Investment`、`Build Capabilities` 是定位标签，不是批准。",
    "financials": "三情景均为 2025–2029 analyst scenario，ROI 负值完整显示；EBITDA 不等于 cash flow。",
}

TRACE_SPECS = {
    "market-definition": ("Figure 1 把 2024 US residential boundary、四阶段 actors/roles、真实 flow direction 与 power/value capture 放在同一证据边界内。", [("Figure 1 把 2024 US residential boundary、四阶段 actors/roles、真实 flow direction 与 power/value capture 放在同一证据边界内。", "## 1. 问题、定义与证据边界")], [": Table 1. Market Size and Forecast"]),
    "history-forecast": ("Figure 2 将 2014–2024 actual 与 2025–2030 scenarios 视觉分界；这项语义同步到摘要、正文、表格与结论，不能把预测柱误读为历史观察。", [("Figure 2 将 2014–2024 actual 与 2025–2030 scenarios 视觉分界；这项语义同步到摘要、正文、表格与结论，不能把预测柱误读为历史观察。", "## 综合摘要"), ("Figure 1–12 把该结论的边界展开为实际图形：尤其 Figure 2 的 actual/forecast 分界、Figure 10 的风险阈值和 Figure 12 的负 ROI 均与摘要、正文、表格及引文一致；图形未提供新的准入、现金流或投资证据，因此不改变“不批准扩张”的结论。", "## 5. 综合结论、反证与决策边界")], [": Table 1. Market Size and Forecast"]),
    "tam-sam-som": ("Figure 3 将 2024 TAM/SAM actual 与 scenario-based 2030 SOM 分开呈现，圆面积不代表金额比例。", [("Figure 3 将 2024 TAM/SAM actual 与 scenario-based 2030 SOM 分开呈现，圆面积不代表金额比例。", ": Table 1. Market Size and Forecast")], [": Table 1. Market Size and Forecast"]),
    "regions-segments": ("Figure 4 同时显示 2024 区域金额/份额和 2020–2024 ownership-segment CAGR。", [("Figure 4 同时显示 2024 区域金额/份额和 2020–2024 ownership-segment CAGR。", ": Table 3. Market Segmentation")], [": Table 2. Regional Market Breakdown", ": Table 3. Market Segmentation"]),
    "drivers-trends": ("Figure 5 仅用可比的 probability/impact scores 定位 drivers，并在真实 calendar-year 轴上区分 observed 与 announced trends。", [("Figure 5 仅用可比的 probability/impact scores 定位 drivers，并在真实 calendar-year 轴上区分 observed 与 announced trends。", "### Drivers and trends evidence synthesis")], [": Table 10. PESTLE"]),
    "competition": ("Figure 6 将 Top 10、真实 Others、单列 adjustment、Porter evidence/implication 与具名 strategic groups 放在同一全国结构视图。", [("Figure 6 将 Top 10、真实 Others、单列 adjustment、Porter evidence/implication 与具名 strategic groups 放在同一全国结构视图。", "### Competition visual synthesis")], [": Table 4. Top 10 + Others", ": Table 6. Competitive Positioning Matrix", ": Table 7. Strategic Group Map", ": Table 9. Porter's Five Forces"]),
    "customers": ("Figure 7 显示 bundled service 占 mapped revenue 88.7%，并把真实 size/growth/company-margin proxy、journey 与 value mapping 连起来。", [("Figure 7 显示 bundled service 占 mapped revenue 88.7%，并把真实 size/growth/company-margin proxy、journey 与 value mapping 连起来。", "### Customer evidence synthesis")], [": Table 3. Market Segmentation"]),
    "technology": ("Figure 8 将 observed adoption、三段 roadmap、实际 core/infrastructure/integration stack 与 maturity evidence/confidence 分开呈现。", [("Figure 8 将 observed adoption、三段 roadmap、实际 core/infrastructure/integration stack 与 maturity evidence/confidence 分开呈现。", "### Technology evidence synthesis")], ["### Technology evidence synthesis"]),
    "regulation": ("Figure 9 把有日期的 Order 2222 regional events 放在真实时间轴，并把无日期的 ERCOT 留在轴外。", [("Figure 9 把有日期的 Order 2222 regional events 放在真实时间轴，并把无日期的 ERCOT 留在轴外。", "### Regulatory evidence synthesis")], ["### Regulatory evidence synthesis"]),
    "risk": ("Figure 10 保留 R1–R12 的 probability-impact score、category、mitigation、residual impact 与 evidence。", [("Figure 10 保留 R1–R12 的 probability-impact score、category、mitigation、residual impact 与 evidence。", ": Table 14. Risk Assessment"), ("Figure 1–12 把该结论的边界展开为实际图形：尤其 Figure 2 的 actual/forecast 分界、Figure 10 的风险阈值和 Figure 12 的负 ROI 均与摘要、正文、表格及引文一致；图形未提供新的准入、现金流或投资证据，因此不改变“不批准扩张”的结论。", "## 5. 综合结论、反证与决策边界")], [": Table 14. Risk Assessment"]),
    "strategy": ("Figure 11 显示 BCG/opportunity/priority 象限和 Build/Buy/Partner/Ignore 条件，但不伪造缺失的 compatible opportunity value。", [("Figure 11 显示 BCG/opportunity/priority 象限和 Build/Buy/Partner/Ignore 条件，但不伪造缺失的 compatible opportunity value。", "### Strategy visual synthesis")], [": Table 11. SWOT/TOWS", ": Table 12. BCG Matrix"]),
    "financials": ("Figure 12 同时展示 scenario assumptions、revenue/growth/EBITDA/share/ROI 与 293.5846m USD/year counterfactual FCF。", [("FPL 基准情景 2029 收入为 `11,372.8572m USD`，但使用公司级 proxy 的 NPV 为 `-4,440.3169m USD`、ROI 为 -96.4054%，项目期内未回收（Figure 12）。", "## 综合摘要"), ("Figure 12 同时展示 scenario assumptions、revenue/growth/EBITDA/share/ROI 与 293.5846m USD/year counterfactual FCF。", ": Table 16. Three-Scenario Analysis"), ("Figure 1–12 把该结论的边界展开为实际图形：尤其 Figure 2 的 actual/forecast 分界、Figure 10 的风险阈值和 Figure 12 的负 ROI 均与摘要、正文、表格及引文一致；图形未提供新的准入、现金流或投资证据，因此不改变“不批准扩张”的结论。", "## 5. 综合结论、反证与决策边界")], [": Table 15. Five-Year Financial Forecast", ": Table 16. Three-Scenario Analysis", ": Table 17. Formula and Benchmark", ": Table 18. Sensitivity Analysis"]),
}


def source_ids_from(value: object) -> list[str]:
    """Collect retained source IDs from the records actually used by a panel."""
    found: list[str] = []
    if isinstance(value, dict):
        for key, child in value.items():
            if key == "source_ids" and isinstance(child, list): found.extend(str(item) for item in child)
            elif key == "source_ids" and isinstance(child, str): found.extend(child.split())
            else: found.extend(source_ids_from(child))
    elif isinstance(value, list):
        for child in value: found.extend(source_ids_from(child))
    return list(dict.fromkeys(found))


def load_inputs() -> tuple[dict, dict, str]:
    source = json.loads((MARKET / "source-record.json").read_text(encoding="utf-8"))
    calc = json.loads((MARKET / "calculation-output.json").read_text(encoding="utf-8"))
    manuscript = MANUSCRIPT.read_text(encoding="utf-8")
    for marker in ("Table 1. Market Size and Forecast", "Table 9. Porter's Five Forces", "Table 15. Five-Year Financial Forecast"):
        if marker not in manuscript:
            raise ValueError(f"source manuscript is missing {marker}")
    return source, calc, manuscript


def setup(title: str, subtitle: str = "", figsize: tuple[int, int] = (12, 8)) -> tuple[plt.Figure, plt.Axes]:
    fig, ax = plt.subplots(figsize=figsize, dpi=300)
    fig.patch.set_facecolor("white")
    fig.suptitle(title, x=0.06, y=0.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    if subtitle:
        fig.text(0.06, 0.91, subtitle, ha="left", fontsize=9.5, color=GRAY)
    fig.subplots_adjust(left=.125, right=.94, bottom=.14, top=.84)
    return fig, ax


def finish(fig: plt.Figure, output: Path, sources: list[str], note: str = "") -> None:
    source_line = "Sources: " + "; ".join(dict.fromkeys(sources))
    if note:
        source_line += ". " + note
    footer = fig.add_axes([0, 0, 1, .085], facecolor="white", zorder=1000)
    footer.set_xticks([]); footer.set_yticks([])
    for spine in footer.spines.values(): spine.set_visible(False)
    footer.text(.06, .16, textwrap.fill(source_line, 120), ha="left", va="bottom", fontsize=8, color=GRAY)
    fig.savefig(output, dpi=300, facecolor="white")
    plt.close(fig)


def box(ax: plt.Axes, x: float, y: float, w: float, h: float, title: str, body: str, color: str = BLUE) -> None:
    ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.012", fc="white", ec=color, lw=1.8))
    ax.text(x + 0.025, y + h - 0.045, textwrap.fill(title, 20), va="top", fontsize=9, fontweight="bold", color=color)
    ax.text(x + 0.025, y + h - 0.12, textwrap.fill(body, 26), va="top", fontsize=8, color="#263238", linespacing=1.3)


def figure_market_definition(source: dict, calc: dict, output: Path) -> dict:
    ecosystem = source["ecosystem"]
    fig, ax = setup("Market definition and ecosystem", "US residential electricity; 2024 boundary and observed value flow", (16, 10))
    ax.set_xlim(0, 1); ax.set_ylim(0, 1); ax.axis("off")
    stages = ecosystem["stages"]
    xs = np.linspace(0.02, 0.755, len(stages))
    for i, (stage, x) in enumerate(zip(stages, xs)):
        name = stage.get("name", stage.get("stage", f"Stage {i + 1}"))
        actors = "; ".join(stage["actor_categories"])
        desc = f"Actors: {actors}. Role: {stage['role']}"
        box(ax, float(x), 0.59, 0.225, 0.29, str(name).title(), str(desc), [NAVY, BLUE, TEAL, ORANGE][i % 4])
        if i < len(stages) - 1:
            ax.annotate("", xy=(x + 0.245, 0.735), xytext=(x + 0.225, 0.735), arrowprops={"arrowstyle": "->", "color": GRAY})
    flow_types=" · ".join(f"{item['type']}: {item['path']}" for item in ecosystem["flows"])
    ax.text(.5,.53,textwrap.fill("Recorded flows — "+flow_types,150),ha="center",va="top",fontsize=8,color=GRAY)
    ax.text(.5,.45,textwrap.fill("Power/value capture — "+ecosystem["power_and_value"],150),ha="center",va="top",fontsize=8,color=GRAY)
    market = calc["market"]
    box(ax, 0.04, 0.15, 0.27, 0.22, "Core and adjacent markets", f"Core: residential supply (${market['top_down_tam_usd_m']:,.0f}m)\nAdjacent: delivery-only; energy-only; CCA; behind-the-meter", GREEN)
    box(ax, 0.365, 0.15, 0.27, 0.22, "Enabling technologies", "metering and telemetry; solar; storage; managed EV charging; DER aggregation", BLUE)
    layers = ecosystem["regulatory_layers"]
    layer_text = "; ".join(str(item.get("name", item.get("layer", ""))) for item in layers)
    box(ax, 0.69, 0.15, 0.27, 0.22, "Scope and regulation", f"FPL current SAM ${market['sam_usd_m']:,.1f}m; {layer_text}", ORANGE)
    ax.text(0.5, 0.09, "Excluded: commercial, industrial, wholesale, territories and EIA adjustment rows", ha="center", fontsize=9, color=RED)
    sources=source_ids_from(ecosystem)+["EIA-EPA-1.2","EIA-861-2024"]
    sources=list(dict.fromkeys(sources))
    finish(fig, output, sources, "Amounts are nominal USD millions.")
    return meta("market-definition", output, "Figure 1. Market definition and ecosystem boundary for the 2024 US residential electricity analysis.", "## 1. 问题、定义与证据边界", sources, ["nominal USD millions", "market boundary"])


def figure_growth(source: dict, calc: dict, output: Path) -> dict:
    fig, ax = setup("Historical and forecast growth", "Observed actuals remain distinct from analyst scenarios")
    history = calc["history"]
    years = [x["year"] for x in history]
    values = [x["revenue_usd_m"] / 1000 for x in history]
    base = calc["forecast"]["base"]
    fy = [x["year"] for x in base]
    fv = [x["revenue_usd_m"] / 1000 for x in base]
    ax.bar(years, values, color=BLUE, label="Observed actual")
    ax.bar(fy, fv, color=TEAL, hatch="//", edgecolor=NAVY, label="Base forecast")
    ax.plot(fy, [x["revenue_usd_m"] / 1000 for x in calc["forecast"]["conservative"]], color=GRAY, marker="o", label="Conservative")
    ax.plot(fy, [x["revenue_usd_m"] / 1000 for x in calc["forecast"]["optimistic"]], color=ORANGE, marker="o", label="Optimistic")
    ax.axvline(2024.5, color=RED, ls="--", lw=1.5)
    ax.text(2024.55, 345, "forecast begins", color=RED, fontsize=9)
    for x, y in zip(years + fy, values + fv):
        ax.text(x, y + 3, f"{y:.0f}", ha="center", fontsize=8, rotation=90)
    ax.set_ylabel("Residential revenue (USD billions, nominal)")
    ax.set_xticks(years + fy); ax.tick_params(axis="x", rotation=45); ax.set_ylim(0, 370)
    ax.grid(axis="y", alpha=.2); ax.legend(ncol=4, loc="upper left")
    ax.text(2014, 337, "2014–2024 CAGR 3.3259%", fontsize=9, fontweight="bold")
    finish(fig, output, ["EIA-EPA-1.2"], "Forecasts are scenarios, not observed values.")
    return meta("history-forecast", output, "Figure 2. US residential revenue history (2014–2024 actual) and 2025–2030 scenarios.", ": Table 1. Market Size and Forecast", ["EIA-EPA-1.2"], ["nominal USD billions", "year", "percent CAGR"])


def figure_market_scope(source: dict, calc: dict, output: Path) -> dict:
    market = calc["market"]
    fig, ax = setup("TAM/SAM/SOM", "Nested circles show decision scope; area is not proportional")
    ax.set_xlim(0, 11.5); ax.set_ylim(0, 7); ax.set_aspect("equal"); ax.axis("off")
    for radius, color, alpha in ((3.0, BLUE, .16), (2.15, TEAL, .25), (1.35, ORANGE, .32)):
        ax.add_patch(Circle((4.2, 3.35), radius, fc=color, ec=color, alpha=alpha, lw=2))
    ax.text(4.2, 5.75, f"TAM 2024\n${market['top_down_tam_usd_m']:,.0f}m", ha="center", fontsize=12, fontweight="bold", color=NAVY)
    ax.text(4.2, 4.45, f"SAM 2024\n${market['sam_usd_m']:,.1f}m", ha="center", fontsize=11, fontweight="bold", color=BLUE)
    som = market["som_2030_usd_m"]
    ax.text(4.2, 3.15, f"SOM 2030 base\n${som['base']:,.1f}m", ha="center", fontsize=10, fontweight="bold", color="#7A3E13")
    ax.text(7.65, 4.9, "Definitions", fontsize=12, fontweight="bold", color=NAVY)
    ax.text(7.65, 4.15, "TAM  Total Addressable Market\nSAM  Serviceable Addressable Market\nSOM  Serviceable Obtainable Market", fontsize=9.5, linespacing=1.6)
    ax.text(7.65, 2.35, f"2030 range\nConservative ${som['conservative']:,.0f}m\nBase ${som['base']:,.0f}m\nOptimistic ${som['optimistic']:,.0f}m", fontsize=9.5, linespacing=1.5)
    finish(fig, output, ["EIA-EPA-1.2", "EIA-861-2024", "NEE-2024-10K"], "Circle areas are schematic; labels carry the values.")
    return meta("tam-sam-som", output, "Figure 3. TAM, current-territory SAM and scenario-based 2030 SOM definitions.", ": Table 1. Market Size and Forecast", ["EIA-EPA-1.2", "EIA-861-2024", "NEE-2024-10K"], ["nominal USD millions", "2024 actual", "2030 scenario"])


def figure_regions(source: dict, calc: dict, output: Path) -> dict:
    fig, axes = plt.subplots(1, 2, figsize=(12, 8), dpi=300)
    fig.suptitle("Regions and segments", x=.06, y=.965, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    regions = calc["regions"]
    axes[0].pie([x["revenue_usd_m"] for x in regions], labels=[f"{x['name']}\n${x['revenue_usd_m']/1000:.1f}bn" for x in regions], autopct="%1.1f%%", startangle=90, colors=[BLUE, TEAL, GOLD, ORANGE, NAVY], wedgeprops={"width": .38, "edgecolor": "white"})
    axes[0].set_title("2024 geography\n(97.48% mapped coverage)", color=NAVY, fontweight="bold")
    start,end=source["ownership_history"][0],source["ownership_history"][-1]
    segments=[]
    for name in start:
        if name!="year": segments.append((name,((end[name]/start[name])**.25-1)*100))
    segments=sorted(segments,key=lambda item:item[1],reverse=True)[:7][::-1]
    axes[1].barh([x[0] for x in segments],[x[1] for x in segments],color=TEAL)
    for i,(_,value) in enumerate(segments): axes[1].text(value+.3,i,f"{value:.1f}%",va="center",fontsize=8)
    market_cagr=((sum(v for k,v in end.items() if k!="year")/sum(v for k,v in start.items() if k!="year"))**.25-1)*100
    axes[1].axvline(market_cagr,color=ORANGE,ls="--",label=f"mapped-market average {market_cagr:.1f}%")
    axes[1].set_xlabel("2020–2024 revenue CAGR (%)"); axes[1].legend(fontsize=8)
    axes[1].set_title("Fastest seven ownership segments", color=NAVY, fontweight="bold")
    axes[1].grid(axis="x", alpha=.2); axes[1].set_xlim(0,max(x[1] for x in segments)+5)
    fig.tight_layout(rect=(.04, .08, .98, .91))
    finish(fig, output, ["EIA-861-2020", "EIA-861-2024"], "Regional coverage is 97.48%; bars rank the seven fastest ownership-segment CAGRs.")
    return meta("regions-segments", output, "Figure 4. 2024 regional composition and 2020–2024 ownership-segment growth.", ": Table 3. Market Segmentation", ["EIA-861-2020", "EIA-861-2024"], ["percent share", "2020–2024 CAGR", "nominal USD millions"])


def figure_drivers(source: dict, calc: dict, output: Path) -> dict:
    fig=plt.figure(figsize=(16,8),dpi=300)
    grid=fig.add_gridspec(2,2,width_ratios=(1,1.12),hspace=.38,wspace=.55)
    matrix_ax=fig.add_subplot(grid[:,0]); pestle_ax=fig.add_subplot(grid[0,1]); timeline_ax=fig.add_subplot(grid[1,1])
    fig.suptitle("Drivers and trends", x=.06, y=.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    entries = calc["driver_matrix"]["entries"]
    coordinates: dict[tuple[int, int], list[str]] = {}
    for item in entries:
        matrix_ax.scatter(item["probability_1_5"], item["impact_1_5"], s=220, color=ORANGE if item["impact_1_5"] >= 4 else BLUE, edgecolor="white")
        coordinates.setdefault((item["probability_1_5"], item["impact_1_5"]), []).append(item["id"])
    for (probability, impact), ids in coordinates.items():
        matrix_ax.text(probability + .07, impact + .07, ", ".join(ids), fontsize=8, fontweight="bold")
    matrix_ax.set(xlim=(.5, 5.5), ylim=(.5, 5.5), xlabel="Probability (1–5)", ylabel="Impact (1–5)")
    matrix_ax.set_xticks(range(1, 6)); matrix_ax.set_yticks(range(1, 6)); matrix_ax.grid(alpha=.25); matrix_ax.set_title("Quantified driver matrix", color=NAVY, fontweight="bold")
    matrix_ax.axvline(3,color=GRAY,ls="--",lw=.8); matrix_ax.axhline(3,color=GRAY,ls="--",lw=.8)
    for x,y,label in ((.75,5.25,"Monitor"),(3.15,5.25,"Prioritize"),(.75,.7,"Low priority"),(3.15,.7,"Watch / validate")): matrix_ax.text(x,y,label,fontsize=8,color=GRAY)
    pestle_ax.axis("off"); pestle_ax.set_title("PESTLE — two material factors per dimension",color=NAVY,fontweight="bold")
    dimensions=("Political","Economic","Social","Technological","Legal","Environmental")
    for i,dimension in enumerate(dimensions):
        factors=[x["factor"] for x in source["pestle"] if x["dimension"]==dimension and x["status"]=="material"][:2]
        pestle_ax.text(.01,.91-i*.145,dimension,transform=pestle_ax.transAxes,fontweight="bold",fontsize=8,color=[BLUE,ORANGE,GREEN,NAVY,RED,GOLD][i])
        pestle_ax.text(.25,.91-i*.145,textwrap.fill("; ".join(factors),42),transform=pestle_ax.transAxes,va="top",fontsize=8)
    trends = [x for x in source["trends"] if x.get("timeline_display")]
    timeline_ax.set_title("Observed and announced trend timeline", color=NAVY, fontweight="bold")
    for i, trend in enumerate(trends):
        years=[int(part) for part in trend["timeline"].split()[0].split("-")]
        start,end=years[0],years[-1]
        color=TEAL if trend["status"]=="observed_industry_change" else ORANGE
        timeline_ax.plot([start,end],[i,i],color=color,lw=5,solid_capstyle="round")
        timeline_ax.scatter([start,end],[i,i],color=color,s=24,zorder=3)
    timeline_ax.set_yticks(range(len(trends)),[textwrap.fill(f"[{x['category']}] {x['name']}",30) for x in trends],fontsize=8)
    timeline_ax.set_xlim(2013.5,2030.5); timeline_ax.set_xticks((2014,2018,2022,2026,2030)); timeline_ax.set_xlabel("Calendar year")
    timeline_ax.plot([],[],color=TEAL,lw=5,label="observed")
    timeline_ax.plot([],[],color=ORANGE,lw=5,label="announced / ordered")
    timeline_ax.axvline(2026.68,color=RED,ls="--",lw=1,label="current cutoff 2026-09-07")
    timeline_ax.grid(axis="x",alpha=.2); timeline_ax.legend(fontsize=8,loc="lower right",ncol=1)
    legend = "  ".join(f"{x['id']}: {x['name']}" for x in entries)
    fig.text(.06, .90, "Equal markers: current-impact units are incompatible; no bubble encoding", fontsize=8, color=RED)
    fig.text(.06, .10, textwrap.fill(legend, 135), fontsize=8, color="#263238")
    fig.subplots_adjust(left=.08,right=.96,bottom=.21,top=.86)
    sources=list(dict.fromkeys(source_ids_from(entries)+source_ids_from(source["pestle"])+source_ids_from(trends)))
    finish(fig, output, sources, "Driver scores are evidence-bounded 1–5 judgments.")
    return meta("drivers-trends", output, "Figure 5. Evidence-bounded driver matrix and observed/announced market trend timeline.", "### Drivers and trends evidence synthesis", sources, ["probability 1–5", "impact 1–5", "time period"])


def figure_competition(source: dict, calc: dict, output: Path) -> dict:
    fig, axes = plt.subplots(2, 2, figsize=(16, 10), dpi=300)
    fig.suptitle("Competition", x=.06, y=.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    top = calc["concentration"]["top_10"]
    concentration=calc["concentration"]
    observed=source["concentration_extract"]["observed_revenue_thousand_usd"]/1000
    top_revenue=sum(item["revenue_usd_m"] for item in top)
    others_revenue=observed-top_revenue
    adjustment=concentration["share_denominator_usd_m"]-observed
    rows=top+[
        {"name":"Others (1,426 entities)","share_2024_pct":others_revenue/concentration["share_denominator_usd_m"]*100,"revenue_usd_m":others_revenue},
        {"name":"EIA adjustment row (excluded)","share_2024_pct":adjustment/concentration["share_denominator_usd_m"]*100,"revenue_usd_m":adjustment},
    ]
    names = [x["name"] for x in rows][::-1]
    shares = [x["share_2024_pct"] for x in rows][::-1]
    colors=[RED,GRAY]+[BLUE]*10
    bars=axes[0, 0].barh(names, shares, color=colors)
    for bar,row in zip(bars,rows[::-1]):
        decimals=4 if row["name"].startswith(("Others", "EIA adjustment")) else 0
        axes[0,0].text(bar.get_width()+.3,bar.get_y()+bar.get_height()/2,f"{row['share_2024_pct']:.2f}% · ${row['revenue_usd_m']:,.{decimals}f}m",va="center",fontsize=8)
    axes[0, 0].set_xlabel("Share of $244,367m adjusted 2024 revenue (%)")
    axes[0,0].set_xlim(0,100)
    axes[0, 0].set_title(f"Top 10 + Others · CR4 {concentration['cr4_pct']:.2f}% · CR8 {concentration['cr8_pct']:.2f}%\nHHI lower bound {concentration['hhi_lower_bound']:.2f}", color=NAVY, fontweight="bold",fontsize=10)
    axes[0,0].tick_params(axis="y",labelsize=8)
    axes[0, 1].axis("off"); axes[0, 1].set_title("Porter's Five Forces",color=NAVY,fontweight="bold")
    table=MANUSCRIPT.read_text(encoding="utf-8").split(": Table 9. Porter's Five Forces",1)[1].split(": Table 10.",1)[0]
    porter_rows=[]
    for line in table.splitlines():
        cells=[cell.strip() for cell in line.strip().strip("|").split("|")]
        if line.startswith("|") and len(cells)==4 and cells[0] not in {"force","---"}: porter_rows.append(cells)
    for i,(force,rating,evidence,implication) in enumerate(porter_rows):
        axes[0,1].text(.03,.94-i*.19,f"{force}: {rating}",transform=axes[0,1].transAxes,va="top",fontweight="bold",fontsize=8,color=[BLUE,ORANGE,GREEN,RED,NAVY][i])
        axes[0,1].text(.03,.85-i*.19,textwrap.fill(f"{evidence} → {implication}",72),transform=axes[0,1].transAxes,va="top",fontsize=8)
    positions: dict[tuple[int, int], list[str]] = {}
    for rank, item in enumerate(top, 1):
        p = item["positioning"]
        axes[1, 0].scatter(p["national_scale_1_10"], p["reported_service_model_1_10"], s=55 + item["share_2024_pct"] * 35, alpha=.75)
        positions.setdefault((p["national_scale_1_10"], p["reported_service_model_1_10"]), []).append(f"#{rank}")
    for (scale, model), names_at_position in positions.items():
        axes[1, 0].text(scale, model, "/".join(names_at_position), ha="center", va="center", fontsize=8, fontweight="bold")
    axes[1, 0].set(xlim=(0, 11), ylim=(0, 11), xlabel="National scale (1–10)", ylabel="Reported service model (1–10)"); axes[1, 0].grid(alpha=.2); axes[1, 0].set_title("Positioning", color=NAVY, fontweight="bold")
    for share in (1,4): axes[1,0].scatter([],[],s=55+share*35,label=f"{share}% national share")
    axes[1,0].legend(title="Bubble area",fontsize=8,title_fontsize=8,loc="lower right")
    axes[1, 1].axis("off"); axes[1, 1].set_title("Observed strategic groups", color=NAVY, fontweight="bold")
    groups = source["strategic_group_examples"]
    title_y = (.93, .58, .18)
    for i, (name, members) in enumerate(groups.items()):
        axes[1, 1].text(.03, title_y[i], name.replace("_", " ").title(), transform=axes[1, 1].transAxes, fontweight="bold", fontsize=9, color=[BLUE, ORANGE, GREEN][i])
        observed=sum(item["share_2024_pct"] for item in top if item["name"] in members)
        share_note=f"Top-10 member share: {observed:.2f}%" if observed else "No named member in Top 10; share N/A"
        member_note=", ".join(members[:3])+(f"; +{len(members)-3} more retained in source" if len(members)>3 else "")
        axes[1, 1].text(.03, title_y[i] - .08, textwrap.fill(member_note, 62)+"\n"+share_note, transform=axes[1, 1].transAxes, fontsize=8, va="top")
    fig.tight_layout(rect=(.04, .13, .98, .91))
    sources=["EIA-861-2020","EIA-861-2024","FERC-MARKETS"]
    finish(fig, output, sources, "Others excludes the separately shown EIA adjustment row; strategic-group share is reported only when a named member appears in the Top 10.")
    return meta("competition", output, "Figure 6. National concentration, entity positioning and observed strategic groups in residential electricity.", "### Competition visual synthesis", sources, ["nominal USD millions", "percent share", "HHI lower bound", "position score 1–10"])


def figure_customers(source: dict, calc: dict, output: Path) -> dict:
    customer = source["customer_analysis"]
    fig, axes = plt.subplots(2, 2, figsize=(14, 9), dpi=300)
    fig.suptitle("Customers", x=.06, y=.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    behavior = next(x for x in customer["segmentation"] if x["view"] == "buying_behavior")
    segments = behavior["segments"]
    denominator=behavior["denominator_usd_m"]
    values=[x["revenue_2024_usd_m"] for x in segments]
    bars=axes[0, 0].bar([x["name"].split()[0].title() for x in segments], [v/1000 for v in values], color=[BLUE, TEAL, ORANGE])
    for bar,value in zip(bars,values): axes[0,0].text(bar.get_x()+bar.get_width()/2,bar.get_height()+3,f"{value/denominator*100:.1f}%",ha="center",fontsize=8)
    axes[0, 0].set_ylabel("Revenue (USD billions)"); axes[0, 0].set_title(f"2024 buying behavior · denominator ${denominator:,.1f}m", color=NAVY, fontweight="bold")
    candidates = customer["attractiveness"]["candidates"]
    company_rows=source["concentration_extract"]["top_10"]
    for candidate in candidates:
        needle="Florida Power & Light" if candidate["segment"].startswith("current") else "Duke Energy Florida"
        row=next(item for item in company_rows if needle in item["name"])
        revenue=row["revenue_usd_m"]/1000
        growth=((row["revenue_usd_m"]/row["revenue_2020_usd_m"])**.25-1)*100
        margin=candidate["evidence_by_factor"]["profitability"]["operating_margin_pct"]
        axes[0,1].scatter(revenue,growth,s=margin*18,color=TEAL if candidate is candidates[0] else ORANGE,edgecolor=NAVY,alpha=.8)
        label=needle.replace("Florida Power & Light","FPL")
        axes[0,1].text(revenue-.10 if label=="FPL" else revenue+.12,growth-.12 if label=="FPL" else growth+.12,label,fontsize=8,ha="right" if label=="FPL" else "left",va="top" if label=="FPL" else "bottom")
    axes[0,1].set(xlim=(3,10.5),ylim=(5.7,10.4),xlabel="2024 residential revenue (USD bn)",ylabel="2020–2024 revenue CAGR (%)")
    axes[0,1].grid(alpha=.2); axes[0,1].set_title("Segment size × growth; bubble = company margin proxy",color=NAVY,fontweight="bold")
    for margin in (25,40): axes[0,1].scatter([],[],s=margin*18,color="white",edgecolor=NAVY,label=f"{margin}% margin")
    axes[0,1].legend(title="Bubble area",fontsize=8,title_fontsize=8)
    axes[1, 0].axis("off"); axes[1, 0].set_title("Six-stage journey", color=NAVY, fontweight="bold")
    for i, j in enumerate(customer["journey"]):
        stage = j['stage'].replace('implementation-onboarding', 'implementation / onboarding').replace('-', ' ').title()
        detail=(f"A: {textwrap.shorten(j['activities'][0],30,placeholder='…')} | "
                f"Pain: {textwrap.shorten(j['pains'][0],27,placeholder='…')} | "
                f"Touch: {textwrap.shorten(', '.join(j['touchpoints']),25,placeholder='…')} | {j['evidence_status'].replace('_',' ')}")
        axes[1, 0].text(.02, .94-i*.16, f"{i+1} {stage}\n{textwrap.fill(detail,88)}", transform=axes[1, 0].transAxes, va="top", fontsize=8, color=BLUE if i%2==0 else NAVY)
    axes[1, 1].axis("off"); axes[1, 1].set_title("Value proposition mapping", color=NAVY, fontweight="bold")
    for i, item in enumerate(customer["value_proposition"]["mapping"]):
        mapping=f"{item['product']} → Job: {item['job']} | Relief: {item['pain_reliever']} | Gain: {item['gain_creator']}"
        axes[1,1].text(.02,.91-i*.30,textwrap.fill(mapping,64),transform=axes[1,1].transAxes,va="top",fontsize=8,color=[BLUE,ORANGE,GREEN][i])
    fig.tight_layout(rect=(.04, .13, .98, .91))
    sources=source_ids_from(customer)
    finish(fig, output, sources, "Profitability uses broader utility-company operating margin; retention evidence remains a gap.")
    return meta("customers", output, "Figure 7. Customer segmentation, attractiveness, journey and evidence-bounded value proposition.", "### Customer evidence synthesis", sources, ["nominal USD millions", "percent share", "2020–2024 CAGR", "company operating-margin proxy"])


def figure_technology(source: dict, calc: dict, output: Path) -> dict:
    tech = source["technology_analysis"]
    fig, axes = plt.subplots(2, 2, figsize=(14, 9), dpi=300)
    fig.suptitle("Technology", x=.06, y=.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    curve = tech["adoption"]["curve"]
    axes[0, 0].plot([x["year"] for x in curve], [x["rate_pct"] for x in curve], marker="o", color=BLUE, lw=2)
    axes[0, 0].axhline(10, color=ORANGE, ls="--", label="Analyst tracking threshold (not forecast)")
    axes[0, 0].set_ylabel("Net-metering account share (%)"); axes[0, 0].legend(fontsize=8); axes[0, 0].grid(alpha=.2); axes[0, 0].set_title("Observed adoption, 2014–2024", color=NAVY, fontweight="bold")
    axes[0, 1].axis("off"); axes[0, 1].set_title("Roadmap and dependencies", color=NAVY, fontweight="bold")
    for i, item in enumerate(tech["roadmap"]):
        y=.90-i*.30
        status="analyst scenario" if item["milestone"].startswith("analyst scenario") else "official schedule"
        detail=f"{status} · {item['milestone']}\nInflection: {item['inflection']}\nDepends on: {', '.join(item['dependencies'])}"
        axes[0, 1].text(.02, y, item["window"], transform=axes[0, 1].transAxes, fontweight="bold", color=ORANGE,fontsize=8)
        axes[0, 1].text(.19, y, textwrap.fill(detail, 62), transform=axes[0, 1].transAxes, va="top", fontsize=8)
    hype = tech["hype_cycle"]
    phases = hype["phases"]
    technologies_by_phase = {phase: [] for phase in phases}
    for item in hype["technologies"]: technologies_by_phase[item["phase"]].append(f"{item['name']} ({item['confidence']}) — {item['phase_evidence']}")
    for idx, phase in enumerate(phases):
        y=.90-idx*.19
        axes[1,0].add_patch(Rectangle((0,y-.07),1,.15,transform=axes[1,0].transAxes,fc=[LIGHT,"#F8E6D9","#E4F2F1","#E4F2F1","#F3E9CA"][idx],ec="white"))
        axes[1,0].text(.01,y,textwrap.fill(phase.title(),24),transform=axes[1,0].transAxes,va="center",fontsize=8,fontweight="bold",color=NAVY)
        axes[1,0].text(.34,y,textwrap.fill(" / ".join(technologies_by_phase[phase]),64),transform=axes[1,0].transAxes,va="center",fontsize=8)
    axes[1, 0].axis("off"); axes[1, 0].set_title("Analyst placement · confidence + evidence shown", color=NAVY, fontweight="bold")
    axes[1, 1].axis("off"); axes[1, 1].set_title("Actual stack and adoption barriers", color=NAVY, fontweight="bold")
    for i, layer in enumerate(tech["stack"]):
        axes[1,1].text(.03,.90-i*.20,f"{layer['layer'].title()}: {', '.join(layer['items'])}",transform=axes[1,1].transAxes,fontsize=8,color=[BLUE,ORANGE,GREEN][i])
    axes[1,1].text(.03,.27,"Emerging/enabling classification: evidence gap (not retained)",transform=axes[1,1].transAxes,fontsize=8,color=RED)
    axes[1,1].text(.03,.16,textwrap.fill("Barriers: "+", ".join(tech["adoption"]["barriers"]),70),transform=axes[1,1].transAxes,fontsize=8,color=NAVY)
    fig.tight_layout(rect=(.04, .13, .98, .91))
    sources=source_ids_from(tech)
    finish(fig, output, sources, "The 10% line and 5–10 year milestone are analyst scenarios, not official forecasts; maturity placements are not Gartner positions.")
    return meta("technology", output, "Figure 8. Technology adoption, roadmap, barriers and analyst-judgment maturity placement.", "### Technology evidence synthesis", sources, ["percent of accounts", "year", "schedule/scenario status", "confidence"])


def figure_regulation(source: dict, calc: dict, output: Path) -> dict:
    reg = source["regulatory_analysis"]
    fig, axes = plt.subplots(1, 2, figsize=(14, 9), dpi=300)
    fig.suptitle("Regulation", x=.06, y=.95, ha="left", fontsize=18, fontweight="bold", color=NAVY)
    regions = reg["regional_implementations"]
    dated=[item for item in regions if item.get("date")]
    year_values=[float(item["date"][:4]) for item in dated]
    colors=[GREEN if x["status"]=="implemented" else ORANGE if "proposed" in x["status"] else BLUE for x in dated]
    widths=[year-2023 for year in year_values]
    axes[0].barh([x["region"] for x in dated], widths, left=2023, color=colors)
    axes[0].set_xlim(2023, 2032); axes[0].set_xlabel("Implementation timing"); axes[0].set_title("Order 2222 regional timing", color=NAVY, fontweight="bold")
    axes[0].axvline(2026.68,color=RED,ls="--",lw=1.2,label="current cutoff 2026-09-07")
    for i,(item,year) in enumerate(zip(dated,year_values)): axes[0].text(year+.08, i, textwrap.fill(f"{item['date']} · {item['status']} · {item['exception']}",42), va="center", fontsize=8)
    axes[0].text(.02,.02,"ERCOT — outside FERC scope; no implementation date",transform=axes[0].transAxes,fontsize=8,color=RED)
    axes[0].legend(fontsize=8,loc="lower right")
    axes[1].axis("off"); axes[1].set_title("Controlling layers and status", color=NAVY, fontweight="bold")
    for i, rule in enumerate(reg["rules"]):
        status=rule["status"]
        axes[1].text(.02,.86-i*.29,rule["name"],transform=axes[1].transAxes,fontweight="bold",color=[BLUE,ORANGE,GREEN][i])
        axes[1].text(.02,.80-i*.29,textwrap.fill(f"Jurisdiction: {rule['jurisdiction']}. Effective/enforced: {status['effective']}; {status['enforced']}.",63),transform=axes[1].transAxes,va="top",fontsize=8)
    fig.tight_layout(rect=(.04,.13,.98,.89))
    sources=source_ids_from(reg)
    finish(fig, output, sources, "ERCOT is displayed outside the time axis because the source records no implementation date.")
    return meta("regulation", output, "Figure 9. Regulatory layers, operative status and region-specific Order 2222 timing.", "### Regulatory evidence synthesis", sources, ["calendar date", "legal status", "jurisdiction"])


def figure_risk(source: dict, calc: dict, output: Path) -> dict:
    risk=calc["risk_strategy"]["risk"]
    fig,axes=plt.subplots(1,2,figsize=(16,10),dpi=300,gridspec_kw={"width_ratios":[.8,1.45]})
    fig.suptitle("Risk",x=.06,y=.95,ha="left",fontsize=18,fontweight="bold",color=NAVY)
    grid=np.fromfunction(lambda i,j:(i+1)*(j+1),(5,5))
    axes[0].imshow(grid,origin="lower",cmap="RdYlGn_r",vmin=1,vmax=25,extent=(.5,5.5,.5,5.5),alpha=.72)
    for item in risk["registry"]:
        axes[0].scatter(item["probability_1_5"],item["impact_1_5"],s=190,c="white",edgecolor=NAVY,zorder=3)
        axes[0].text(item["probability_1_5"],item["impact_1_5"],item["id"],ha="center",va="center",fontsize=8,fontweight="bold")
    axes[0].set(xlabel="Probability (1–5)",ylabel="Impact (1–5)",xticks=range(1,6),yticks=range(1,6)); axes[0].set_title("5×5 registry heatmap",color=NAVY,fontweight="bold")
    axes[1].axis("off"); axes[1].set_title("Risk, category, mitigation and retained evidence",color=NAVY,fontweight="bold")
    for i,item in enumerate(risk["registry"]):
        score=item["score"]; band="high" if score>=15 else "medium" if score>=8 else "low"
        mitigation=item["mitigation"]
        col=i//6; row=i%6; x=.02+col*.50; y=.96-row*.16
        details=(f"{item['id']} · {item['category']} · {score} {band} — {item['name']}\n"
                 f"Prevent: {textwrap.shorten(mitigation['prevention'],55,placeholder='…')} | Respond: {textwrap.shorten(mitigation['response'],55,placeholder='…')}\n"
                 f"Residual: {textwrap.shorten(mitigation['residual_impact'],55,placeholder='…')} | Evidence: {', '.join(item['source_ids'])}")
        axes[1].text(x,y,textwrap.fill(details,64,replace_whitespace=False),transform=axes[1].transAxes,fontsize=8,va="top",color=RED if band=="high" else ORANGE if band=="medium" else GREEN)
    axes[1].text(.02,.005,"Bands: 1–7 low · 8–14 medium · 15–25 high",transform=axes[1].transAxes,fontweight="bold",fontsize=9,color=NAVY)
    fig.tight_layout(rect=(.05,.12,.98,.89))
    sources=source_ids_from(risk)
    finish(fig,output,sources,"Scores are probability × impact; prevention, response and residual impact are shown for every risk.")
    return meta("risk",output,"Figure 10. Twelve-risk probability-impact matrix with the approved three-band thresholds.",": Table 14. Risk Assessment",sources,["probability 1–5","impact 1–5","score 1–25","1-7 low","8-14 medium","15-25 high","R1","R10","R12"])


def figure_strategy(source: dict, calc: dict, output: Path) -> dict:
    strategy=calc["risk_strategy"]["strategy"]
    fig,axes=plt.subplots(2,3,figsize=(16,10),dpi=300)
    fig.suptitle("Strategy",x=.06,y=.95,ha="left",fontsize=18,fontweight="bold",color=NAVY)
    swot_ax=axes[0,0]; swot_ax.axis("off"); swot_ax.set_title("SWOT",color=NAVY,fontweight="bold")
    swot_labels={"strengths":"largest EIA residential entity; regulated network/authority","weaknesses":"single-state regulation; company-level economic proxy","opportunities":"current-account resilience; DER/managed load","threats":"cost recovery/capital intensity; retail substitution"}
    for i,(key,label,color) in enumerate((('strengths','S',GREEN),('weaknesses','W',RED),('opportunities','O',BLUE),('threats','T',ORANGE))):
        swot_ax.text(.01,.91-i*.23,f"{label}  "+textwrap.fill(swot_labels[key],42),transform=swot_ax.transAxes,va="top",fontsize=8,color=color,fontweight="bold")
    tows_ax=axes[1,0]; tows_ax.axis("off"); tows_ax.set_title("TOWS",color=NAVY,fontweight="bold")
    for i,key in enumerate(("SO","WO","ST","WT")):
        tows_ax.text(.01,.91-i*.23,f"{key}  "+textwrap.fill(strategy["tows"][key][0]["strategy"],40),transform=tows_ax.transAxes,va="top",fontsize=8,color=[GREEN,BLUE,ORANGE,RED][i])
    bcg=strategy["bcg"]; unit=bcg["units"][0]; relative=unit["focal_share_pct"]/unit["largest_competitor_share_pct"]
    bcg_ax=axes[0,1]; bcg_ax.scatter(relative,unit["market_growth_pct"],s=360,color=TEAL,edgecolor=NAVY)
    bcg_ax.axhline(bcg["growth_midpoint_pct"],color=ORANGE,ls="--"); bcg_ax.axvline(1,color=GRAY,ls="--"); bcg_ax.set_xscale("log"); bcg_ax.set(xlim=(.5,2),ylim=(0,12),xlabel="Relative share (log)",ylabel="Growth (%)"); bcg_ax.set_title("BCG · FPL regulated service",color=NAVY,fontweight="bold",fontsize=10); bcg_ax.grid(alpha=.2); bcg_ax.text(relative,unit["market_growth_pct"]+.45,"maintain; validate selective investment",ha="center",fontsize=8)
    for x,y,label in ((.53,11.4,"Question Marks"),(1.06,11.4,"Stars"),(.53,.4,"Dogs"),(1.06,.4,"Cash Cows")): bcg_ax.text(x,y,label,fontsize=8,color=GRAY)
    paths_ax=axes[1,1]; paths_ax.axis("off"); paths_ax.set_title("Build / Buy / Partner / Ignore",color=NAVY,fontweight="bold",fontsize=10)
    for i,item in enumerate(strategy["path_comparison"]):
        detail=(f"{item['path']} — {textwrap.shorten(item['basis'],58,placeholder='…')} "
                f"Cost: {textwrap.shorten(item['cost'],42,placeholder='…')}. "
                f"Success: {textwrap.shorten(', '.join(item['success_conditions']),60,placeholder='…')}.")
        paths_ax.text(.01,.94-i*.24,textwrap.fill(detail,56),transform=paths_ax.transAxes,va="top",fontsize=8,color=[BLUE,ORANGE,GREEN,RED][i])
    opportunity_ax=axes[0,2]; opportunity_ax.set(xlim=(.5,5.5),ylim=(.5,5.5),xlabel="Ability to win",ylabel="Attractiveness",xticks=range(1,6),yticks=range(1,6)); opportunity_ax.grid(alpha=.2); opportunity_ax.set_title("Opportunity matrix",color=NAVY,fontweight="bold")
    opportunity_ax.axvline(3.5,color=GRAY,ls="--"); opportunity_ax.axhline(3.5,color=GRAY,ls="--")
    for x,y,label in ((.65,5.1,"Build Capabilities"),(3.65,5.1,"Pursue with Validation"),(.65,.65,"Ignore or Monitor"),(3.65,.65,"Selective Investment")): opportunity_ax.text(x,y,label,fontsize=8,color=GRAY)
    for item in strategy["opportunity_matrix"]["cells"]:
        opportunity_ax.scatter(item["ability_to_win"],item["attractiveness"],s=160,color=TEAL,edgecolor=NAVY)
        opportunity_ax.text(item["ability_to_win"]+.07,item["attractiveness"]+.07,item["id"],fontsize=8,fontweight="bold")
    priority_ax=axes[1,2]; priority_ax.set(xlim=(.5,5.5),ylim=(.5,5.5),xlabel="Effort / investment",ylabel="Impact / value",xticks=range(1,6),yticks=range(1,6)); priority_ax.grid(alpha=.2); priority_ax.set_title("Recommendation priority",color=NAVY,fontweight="bold")
    for item in strategy["priority_matrix"]:
        priority_ax.scatter(item["effort_1_5"],item["impact_1_5"],s=150,color=ORANGE,edgecolor=NAVY)
        priority_ax.text(item["effort_1_5"]+.06,item["impact_1_5"]+.06,item["opportunity_id"],fontsize=8,fontweight="bold")
    priority_ax.axvline(3.5,color=GRAY,ls="--"); priority_ax.axhline(3.5,color=GRAY,ls="--")
    quadrants=strategy["impact_effort_matrix"]["quadrants"]
    for x,y,key,ha,va in ((.03,.96,"high_impact_low_effort","left","top"),(.97,.96,"high_impact_high_effort","right","top"),(.03,.03,"low_impact_low_effort","left","bottom"),(.97,.03,"low_impact_high_effort","right","bottom")): priority_ax.text(x,y,quadrants[key].title(),transform=priority_ax.transAxes,fontsize=8,color=GRAY,ha=ha,va=va)
    labels=sorted({x["label"] for x in strategy["opportunity_matrix"]["cells"]})
    fig.text(.06,.09,"Opportunity labels: "+" · ".join(labels),fontsize=8,color=NAVY)
    fig.text(.06,.067,"Priorities remain blocked where core evidence is missing.",fontsize=8,color=RED)
    fig.tight_layout(rect=(.04,.14,.98,.89))
    sources=source_ids_from(strategy)
    finish(fig,output,sources,"Opportunity scores are evidence judgments, not investment approval; value bubbles are not drawn because compatible values are unavailable.")
    return meta("strategy",output,"Figure 11. SWOT and opportunity-positioning synthesis for the bounded FPL decision.","### Strategy visual synthesis",sources,["growth percent","relative share","attractiveness 1–5","ability to win 1–5","impact 1–5","effort 1–5","Selective Investment","Build Capabilities"])


def figure_financials(source: dict, calc: dict, output: Path) -> dict:
    scenarios=calc["financial_analysis"]["scenarios"]
    fig,axes=plt.subplots(1,2,figsize=(14,9),dpi=300)
    fig.suptitle("Financials",x=.06,y=.95,ha="left",fontsize=18,fontweight="bold",color=NAVY)
    years=[x["year"] for x in scenarios["base"]["projection"]]; x=np.arange(len(years)); width=.24
    ax2=axes[0].twinx()
    for i,(name,color) in enumerate((("conservative",GRAY),("base",BLUE),("optimistic",TEAL))):
        proj=scenarios[name]["projection"]
        axes[0].bar(x+(i-1)*width,[p["revenue_usd_m"]/1000 for p in proj],width,label=name.title(),color=color)
        ax2.plot(x,[p["growth_pct"] for p in proj],marker="o",lw=1,color=color,alpha=.8)
    axes[0].set_xticks(x,years); axes[0].set_ylabel("Revenue (USD billions)"); ax2.set_ylabel("Annual growth (%)"); axes[0].legend(fontsize=8); axes[0].set_title("Revenue bars + growth lines",color=NAVY,fontweight="bold")
    axes[0].text(.98,.96,"Lines → right axis",transform=axes[0].transAxes,ha="right",va="top",fontsize=8,color=GRAY,bbox={"facecolor":"white","edgecolor":"none","pad":2})
    labels=[]; revenue=[]; ebitda=[]; roi=[]; shares=[]
    for name in ("conservative","base","optimistic"):
        s=scenarios[name]["y5_summary"]; labels.append(name.title()); revenue.append(s["revenue_usd_m"]/1000); ebitda.append(s["ebitda_usd_m"]/1000); roi.append(s["roi_pct"]); shares.append(s["served_share_pct"])
    xx=np.arange(3); axes[1].bar(xx-.18,revenue,.36,label="Y5 revenue",color=BLUE); axes[1].bar(xx+.18,ebitda,.36,label="Y5 EBITDA",color=TEAL)
    axes[1].set_xticks(xx,labels); axes[1].set_ylabel("USD billions"); axes[1].legend(loc="upper left",fontsize=8); axes[1].set_title("Year-5 scenario outcomes",color=NAVY,fontweight="bold")
    for i,(r,s) in enumerate(zip(roi,shares)): axes[1].text(i,max(revenue[i],ebitda[i])+.35,f"share {s:.0f}%\nROI {r:.1f}%",ha="center",fontsize=8,color=RED)
    scenario_lines=[]
    for name in ("conservative","base","optimistic"):
        assumptions=scenarios[name]["assumptions"]
        status=scenarios[name]["projection"][0]["status"]
        scenario_lines.append(f"{name.title()} [{status}]: adds {assumptions['gross_additions_pct']}%, exits {assumptions['account_exits_pct']}%, price {assumptions['price_growth_pct']}%, end share {assumptions['end_served_share_pct']}%, capex factor {assumptions['capital_cost_factor']}")
    counterfactual=scenarios["base"]["cash_flow_bridge"][0]["counterfactual_free_cash_flow_usd_m"]
    fig.text(.06,.105,textwrap.fill(" | ".join(scenario_lines)+f". Counterfactual FCF: ${counterfactual:,.4f}m/year.",175),fontsize=8,color="#263238")
    fig.tight_layout(rect=(.04,.18,.98,.89))
    sources=source_ids_from(source["financial_analysis"])
    finish(fig,output,sources,"Bars use the driver-based projection; ROI includes initial investment and remains negative in all scenarios.")
    return meta("financials",output,"Figure 12. Five-year revenue, growth, EBITDA, served share and ROI across three scenarios.",": Table 16. Three-Scenario Analysis",sources,["nominal USD millions","annual growth percent","Y5 revenue","Y5 EBITDA","share","ROI","capital-cost factor"])


def meta(group: str, output: Path, caption: str, location: str, sources: list[str], units: list[str]) -> dict:
    return {"group":group,"file":output.name,"caption":caption,"manuscript_location":location,"source_ids":sources,"units":units,"verification":"requires-independent-assessment"}


def main() -> None:
    parser=argparse.ArgumentParser(description=__doc__); parser.add_argument("--output-dir",type=Path,default=Path(__file__).with_name("figures")); args=parser.parse_args()
    args.output_dir.mkdir(parents=True,exist_ok=True)
    source,calc,_=load_inputs()
    builders=(figure_market_definition,figure_growth,figure_market_scope,figure_regions,figure_drivers,figure_competition,figure_customers,figure_technology,figure_regulation,figure_risk,figure_strategy,figure_financials)
    figures=[]
    for number,builder in enumerate(builders,1): figures.append(builder(source,calc,args.output_dir/f"figure-{number:02d}-{builder.__name__[7:].replace('_','-')}.png"))
    traces=[]
    for number,(builder,item) in enumerate(zip(builders,figures),1):
        claim, supported, related = TRACE_SPECS[item["group"]]
        traces.append({
            "artifact_id":f"fig-{number}",
            "source_data":{"dataset_id":"market-research-fixture","file":"deep-research/examples/market-research-fixture/source-record.json","derived_file":"deep-research/examples/market-research-fixture/calculation-output.json","source_ids":item["source_ids"]},
            "transformation":{"script":"academic-paper/examples/composition-writing-fixture/generate_visuals.py","operation":f"{builder.__name__} renders retained fixture values and status labels"},
            "caption_claim":claim,
            "supported_manuscript_claims":[{"claim":text,"locator":locator} for text,locator in supported],
            "related_manuscript_artifacts":related,
            "limitations":[LIMITATIONS[item["group"]]],
        })
    index={"source_inputs":["deep-research/examples/market-research-fixture/source-record.json","deep-research/examples/market-research-fixture/calculation-output.json","academic-paper/examples/composition-writing-fixture/mixed-manuscript-v3.md"],"figures":figures,"figure_table_trace":traces}
    (args.output_dir/"figure-index.json").write_text(json.dumps(index,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")


if __name__ == "__main__":
    main()
