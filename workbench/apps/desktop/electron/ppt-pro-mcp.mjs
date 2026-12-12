// Managed chat-to-PPT bridge. Identity comes from native MCP metadata, never tool arguments.
export const PPT_PRO_TOOLS = [
  {
    name: "list_templates",
    description:
      "List current account PPT Pro templates and readiness. Use exact IDs only; smart design is also available.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "prepare_template",
    description: "Prepare the selected ready template Frame Pack in this conversation's workspace. Reuses the same validated snapshot on repeated calls. Returns its relative manifest path and workspaceDirectory; create the Skill project inside that directory to reuse the host input manifest. Does not create a task or generate a deck; execute catalyst-ppt-pro Skill in this conversation using this path.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["templateId"],
      properties: { templateId: { type: "string", minLength: 1, maxLength: 80, pattern: "^[A-Za-z0-9-]+$" } },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

// Validate the finite schema vocabulary declared above before crossing the host boundary.
// This is parameter feedback; native metadata and Local Backend still own authorization.
function schemaProblem(value, schema, location = "arguments") {
  if (schema.oneOf) return schema.oneOf.some((variant) => schemaProblem(value, variant, location) === null)
    ? null : `${location} must match a declared page or template variant`;
  if (Object.hasOwn(schema, "const") && value !== schema.const) return `${location} has an invalid type tag`;
  if (schema.enum && !schema.enum.includes(value)) return `${location} must use a declared enum value`;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${location} must be an object`;
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${location}.${key} is required`;
    if (Object.keys(value).some((key) => !Object.hasOwn(schema.properties, key))) return `${location} has an unknown field`;
    for (const [key, entry] of Object.entries(value)) {
      const problem = schemaProblem(entry, schema.properties[key], `${location}.${key}`);
      if (problem) return problem;
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? Infinity)) return `${location} has an invalid item count`;
    if (schema.uniqueItems && new Set(value).size !== value.length) return `${location} must not contain duplicates`;
    for (const entry of value) { const problem = schemaProblem(entry, schema.items, `${location}[]`); if (problem) return problem; }
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return `${location} has an invalid string length`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${location} has an invalid format`;
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) return `${location} is outside the allowed integer range`;
  }
  return null;
}

function validateArguments(args, tool) {
  let problem = schemaProblem(args, tool.inputSchema);
  if (problem) throw new Error(`Invalid PPT Pro arguments: ${problem}. Parameters were not accepted; no operation was started. Correct the parameters using the declared schema.`);
}
export async function handlePptProMcpRequest(
  request,
  { url, token, fetchImpl = fetch },
) {
  if (request.method === "initialize")
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "cata-ppt-pro", version: "1.0.0" },
    };
  if (request.method === "ping") return {};
  if (request.method === "tools/list") return { tools: PPT_PRO_TOOLS };
  const { name, arguments: args = {}, _meta: meta } = request.params ?? {};
  const tool = PPT_PRO_TOOLS.find((tool) => tool.name === name);
  if (request.method !== "tools/call" || !tool)
    throw new Error("Unknown PPT Pro operation.");
  if (
    ![meta?.threadId, meta?.turnId, meta?.itemId].every(
      (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(id),
    )
  )
    throw new Error("Native thread and item metadata are required.");
  validateArguments(args, tool);
  const endpoint = new URL("/v1/ppt-pro/chat", url);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password
  )
    throw new Error("PPT Pro host must be loopback.");
  const body = JSON.stringify({
    threadId: meta.threadId, turnId: meta.turnId, itemId: meta.itemId,
    operation: { action: name === "list_templates" ? "listTemplates" : "prepareTemplate", ...args },
  });
  if (Buffer.byteLength(body) > 64 * 1024) throw new Error("Invalid PPT Pro arguments: request exceeds 64 KiB. Parameters were not accepted; no deck was started. Shorten the context before retrying.");
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body,
    signal: AbortSignal.timeout(120_000),
    redirect: "error",
  });
  const result = await response.json();
  if (!response.ok || !Array.isArray(result.content))
    throw new Error(
      "Template transport unavailable. Retry the same template selection; preparation reuses a validated workspace snapshot.",
    );
  return result;
}
export async function dispatchPptPro(requestDesktop, body) {
  const response = await requestDesktop({
    method: "POST",
    path: "/v1/desktop/ppt-pro/chat",
    headers: [["content-type", "application/json"]],
    body: Buffer.from(JSON.stringify(body)).toString("base64"),
  });
  if (!response || !Number.isInteger(response.status))
    throw new Error("PPT Pro service unavailable.");
  if (response.status < 200 || response.status >= 300) {
    let code = "ppt_pro_unavailable";
    try {
      const error = JSON.parse(
        Buffer.from(response.body, "base64").toString("utf8"),
      );
      if (/^[a-z_]{1,80}$/.test(error.code)) code = error.code;
    } catch {
      /* no private diagnostics in tool output */
    }
    const message = "Template assets could not be prepared. Check the selected template and account state. This operation does not start a PPT task.";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${code}: ${message}`,
        },
      ],
    };
  }
  const text = Buffer.from(response.body, "base64").toString("utf8");
  if (Buffer.byteLength(text) > 1024 * 1024)
    throw new Error("PPT Pro response too large.");
  return { content: [{ type: "text", text }] };
}
