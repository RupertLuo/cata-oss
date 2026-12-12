import type { WechatContentResource } from "../../../local-backend/selected-channel/wechat";

const SAFE_IMAGE_DATA_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+=*$/;
const OFFLINE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";

export interface LocalArticleDocument {
  srcDoc: string;
}

export function materializeLocalArticle(content: WechatContentResource): LocalArticleDocument {
  const parsed = new DOMParser().parseFromString(content.html, "text/html");
  for (const image of parsed.querySelectorAll("img")) {
    image.removeAttribute("srcset");
    image.removeAttribute("data-src");
    const source = image.getAttribute("src");
    if (!source || !SAFE_IMAGE_DATA_URL.test(source)) image.removeAttribute("src");
  }
  for (const anchor of parsed.querySelectorAll("a[href]")) {
    if (!anchor.getAttribute("href")?.startsWith("#")) anchor.removeAttribute("href");
  }
  for (const existing of parsed.head.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]')) {
    existing.remove();
  }
  const policy = parsed.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = OFFLINE_CSP;
  parsed.head.prepend(policy);
  return { srcDoc: `<!doctype html>${parsed.documentElement.outerHTML}` };
}
