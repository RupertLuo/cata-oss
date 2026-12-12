export function VerificationBanner({ onOpen }: { onOpen(): void }) {
  return (
    <aside className="followed-companies-verification-banner" role="status">
      <span>企查查页面需要处理，企业更新已暂停。</span>
      <button className="primary-button" onClick={onOpen} type="button">
        打开企查查处理
      </button>
    </aside>
  );
}
