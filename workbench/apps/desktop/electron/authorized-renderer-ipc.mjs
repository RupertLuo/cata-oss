export function createAuthorizedRendererIpc({ ipcMain, authorize }) {
  return {
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => {
        authorize(event);
        return handler(event, ...args);
      });
    },
  };
}
