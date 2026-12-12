// Synthetic UI fixture; no Runtime, account, remote request or business database.
import { createRoot } from "react-dom/client";
import { FinancingPage } from "../../../src/features/financing/FinancingPage";
import { financingRecord, financingPage } from "../../../src/features/financing/financing.test-fixtures";
import { SelectedChannelPage } from "../../../src/features/selected-channel/SelectedChannelPage";
import "../../../src/features/selected-channel/selected-channel.css";
import "../../../src/features/selected-channel/selected-channel-titlebar.css";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
for (const element of [document.documentElement, document.body, document.getElementById("root")!]) {
  Object.assign(element.style, { minWidth: "0", height: "100%", margin: "0" });
}
Object.assign(document.getElementById("root")!.style, { display: "flex", flexDirection: "column" });
const items = Array.from({ length: 20 }, (_, i) => ({ ...financingRecord, id: i.toString(16).padStart(64, "0"), company: ["示例半导体", "示例智算", "示例机器人", "示例能源"][i % 4] + (i > 3 ? ` ${i}` : ""), round: ["B轮", "A+轮", "战略融资", "C轮"][i % 4], amount: i % 3 ? "300000000" : "数亿元", date: `2026-09-${String(20 - i).padStart(2, "0")}` }));
createRoot(document.getElementById("root")!).render(<SelectedChannelPage activeTab="financing" onTabChange={() => {}} tabs={[{ id: "home", label: "为你推荐" }, { id: "market", label: "看盘" }, { id: "financing", label: "融资事件" }, { id: "favorites", label: "已收藏" }, { id: "library", label: "Readlist" }]}><FinancingPage active readOnly={false} query={async query => financingPage(query.companyId ? items.slice(0, 3) : items)} onResearch={async () => {}} /></SelectedChannelPage>);
