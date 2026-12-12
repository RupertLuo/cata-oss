use catalyst_selected_channel::followed_companies::FollowedCompaniesService;
use catalyst_selected_channel::rss::RssService;
use catalyst_selected_channel::wechat::WechatService;

#[test]
fn selected_channel_services_keep_tab_namespaces() {
    fn assert_send_sync<T: Send + Sync>() {}

    assert_send_sync::<WechatService>();
    assert_send_sync::<RssService>();
    assert_send_sync::<FollowedCompaniesService>();
}
