const PROVIDER_DATASETS: &str = include_str!("market_data_datasets.txt");

const DATASET_ALIASES: &[(&str, &str)] = &[
    ("hk_trade_calendar", "hk_tradecal"),
    ("hk_financial_indicators", "hk_fina_indicator"),
    ("us_trade_calendar", "us_tradecal"),
    ("us_financial_indicators", "us_fina_indicator"),
    ("trade_calendar", "trade_cal"),
    ("stock_daily", "daily"),
    ("stock_daily_metrics", "daily_basic"),
    ("financial_indicators", "fina_indicator"),
    ("stock_factors", "stk_factor_pro"),
    ("research_reports", "research_report"),
    ("research_forecasts", "report_rc"),
    ("announcements", "anns_d"),
];

pub(crate) fn resolve_api_name(dataset: &str) -> Option<&'static str> {
    DATASET_ALIASES
        .iter()
        .find_map(|(alias, endpoint)| (*alias == dataset).then_some(*endpoint))
        .or_else(|| {
            PROVIDER_DATASETS
                .lines()
                .map(str::trim)
                .find(|endpoint| *endpoint == dataset)
        })
}
