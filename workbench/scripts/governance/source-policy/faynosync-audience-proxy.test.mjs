import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const configUrl = new URL(
  "../../../deploy/faynosync/nginx/updates-api.wisetokenai.com.conf",
  import.meta.url,
);

test("the Fayno API host exposes only an exact, rate-limited audience proxy", async () => {
  const config = await readFile(configUrl, "utf8");
  assert.match(config, /limit_req_zone[^;]+zone=desktop_update_audience:/u);
  assert.match(config, /location = \/catalyst\/desktop-update-audience\s*\{/u);
  assert.match(
    config,
    /proxy_pass https:\/\/easybacktest\.cn\/public\/desktop-update-audience;/u,
  );
  assert.match(config, /proxy_ssl_verify on;/u);
  assert.match(config, /proxy_ssl_verify_depth 3;/u);
  assert.match(config, /proxy_ssl_server_name on;/u);
  assert.match(config, /proxy_ssl_name easybacktest\.cn;/u);
  assert.match(config, /proxy_ssl_trusted_certificate \/etc\/ssl\/certs\/ca-certificates\.crt;/u);
  assert.match(config, /limit_req zone=desktop_update_audience /u);
  assert.doesNotMatch(config, /location (?:\^~ )?\/catalyst\//u);
  assert.match(config, /location \/\s*\{[\s\S]*proxy_pass http:\/\/127\.0\.0\.1:19000;/u);
});
