// Some content providers, including mp.weixin.qq.com, advertise HTTP/2 but
// terminate large article streams incorrectly. Chromium reports ERR_FAILED
// before the BrowserView can display the otherwise valid response.
export function configureContentBrowserNetwork(app) {
  app.commandLine.appendSwitch("disable-http2");
}
