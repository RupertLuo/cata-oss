// Isolated UI fixture. Does not start Core/Runtime or read customer data.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { UserGuide } from "../../../src/features/user-guide/UserGuide";
import { guideTopics } from "../../../src/features/user-guide/guide-topics";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";

for (const element of [document.documentElement, document.body, document.getElementById("root")!]) element.style.minWidth = "0";
function Fixture() {
  const [destination, setDestination] = useState("");
  return <UserGuide accountId="layout-fixture" welcome disabled={false} destinations={{ ...Object.fromEntries(guideTopics.map(topic => [topic.destination, () => setDestination(topic.destination)])), rss: () => setDestination("rss"), followedCompanies: () => setDestination("followedCompanies"), integrations: () => setDestination("integrations") }}>
    {(welcome, open) => <main>{welcome}<button data-user-guide-trigger style={{ margin: 24 }} onClick={() => open()}>使用指引</button><p role="status">{destination}</p></main>}
  </UserGuide>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
