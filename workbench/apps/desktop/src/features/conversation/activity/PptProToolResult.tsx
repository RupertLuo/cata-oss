import { FileSliders, LoaderCircle, CircleAlert, Check } from "lucide-react";

const labels: Record<string, string> = {
  cancelling: "正在停止生成",
  preparing: "正在准备演示文稿",
  inProgress: "PPT Pro 正在生成",
  completed: "演示文稿已生成",
  completedWithoutDeck: "任务结束，尚未交付演示文稿",
  failed: "生成未完成",
  interrupted: "生成已取消",
  startUncertain: "正在核对生成任务，请勿重复创建",
};
// This is an optional presentation of the managed tool's version-one result. Unknown output
// continues through the generic tool detail view; text can never authorize files or actions.
export function renderPptProToolResult(output: string) {
  let result: { status: string; artifacts?: { name: string }[] };
  try {
    const value: unknown = JSON.parse(output);
    if (
      !value ||
      typeof value !== "object" ||
      !("status" in value) ||
      typeof value.status !== "string" ||
      !labels[value.status]
    )
      return null;
    result = value as typeof result;
  } catch {
    return null;
  }
  const running =
    result.status === "inProgress" || result.status === "preparing";
  const done = result.status === "completed";
  const files = Array.isArray(result.artifacts)
    ? result.artifacts.filter((file) => file && typeof file.name === "string")
    : [];
  return (
    <section className="ppt-chat-result" aria-label="演示文稿生成状态">
      <div className="ppt-chat-result__status">
        {running ? (
          <LoaderCircle size={15} />
        ) : done ? (
          <Check size={15} />
        ) : (
          <CircleAlert size={15} />
        )}
        <span>{labels[result.status]}</span>
      </div>
      {files.map((file, index) => (
        <div className="ppt-chat-result__file" key={index}>
          <FileSliders size={15} />
          <span>{file.name}</span>
        </div>
      ))}
      {running ? <p>完成后，文件会出现在当前对话中。</p> : null}
    </section>
  );
}
