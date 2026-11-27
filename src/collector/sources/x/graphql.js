// X web GraphQL 常量：公开 bearer、queryId 候选、features 开关、从网页 JS 包里提取 queryId 的正则。
// 改编自 @steipete/bird v0.8.0（Peter Steinberger，MIT License，见同目录 LICENSE），
// 经 last30days skill 的 vendor/bird-search 子集复制；只保留只读的搜索 / 用户时间线部分。
//
// 维护提示：X 会不定期轮换 queryId、增减 features。queryId 失效（404 / GRAPHQL_VALIDATION_FAILED）时
// x.js 会用登录 Cookie 抓 x.com 网页 JS 包重新提取；也可以在 config sources.x.queryIds 里手填
// （浏览器 DevTools → Network 里 /i/api/graphql/<queryId>/SearchTimeline 那一段）。

/** x.com 网页版公开的 bearer（所有网页用户共用，不是机密）。 */
export const BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export const API_BASE = 'https://x.com/i/api/graphql';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 已知可用过的 queryId（新 → 旧），逐个尝试。 */
export const QUERY_ID_CANDIDATES = {
  SearchTimeline: ['6AAys3t42mosm_yTI_QENg', 'M1jEez78PEfVfbQLvlWMvQ', '5h0kNbk3ii97rmfY6CdgAA', 'Tp1sewRU1AsZpBWhqCZicQ'],
  UserTweets: ['Wms1GvIiHXAPBaCr9KblaA', 'E3opETHurmVJflFsUBVuUQ', 'V7H0Ap3_Hh2FyS75OCDO3Q'],
  UserByScreenName: ['xmU6X_CKVnQ5lSrCbAmJsg', '1VOOyvKkiI3FMmkeDNxM9A', '32pL5BWe9WKeSK1MoPvFQQ', 'G3KGOASz96M-Qu0nwmGXNg'],
};

export const OPERATIONS = Object.keys(QUERY_ID_CANDIDATES);

const TWEET_FEATURES_BASE = {
  rweb_video_screen_enabled: true,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: true,
  rweb_tipjar_consumption_enabled: true,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_exclude_directive_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  premium_content_api_read_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: false,
  responsive_web_grok_annotations_enabled: false,
  responsive_web_jetfuel_frame: true,
  post_ctas_fetch_enabled: true,
  responsive_web_grok_share_attachment_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_analysis_button_from_backend: true,
  creator_subscriptions_quote_tweet_preview_enabled: false,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  rweb_video_timestamps_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  articles_preview_enabled: true,
  responsive_web_enhance_cards_enabled: false,
};

export const SEARCH_FEATURES = { ...TWEET_FEATURES_BASE };

export const USER_TWEETS_FEATURES = {
  ...TWEET_FEATURES_BASE,
  rweb_video_screen_enabled: false,
  responsive_web_profile_redirect_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_grok_show_grok_translated_post: true,
};

export const USER_FEATURES = {
  hidden_profile_subscriptions_enabled: true,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: true,
  verified_phone_label_enabled: false,
  subscriptions_verification_info_is_identity_verified_enabled: true,
  subscriptions_verification_info_verified_since_enabled: true,
  highlights_tweets_tab_ui_enabled: true,
  responsive_web_twitter_article_notes_tab_enabled: true,
  subscriptions_feature_can_gift_premium: true,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true,
};

const OPERATION_PATTERNS = [
  { re: /queryId\s*:\s*["']([\w-]+)["']\s*,\s*operationName\s*:\s*["'](\w+)["']/g, op: 2, id: 1 },
  { re: /operationName\s*:\s*["'](\w+)["']\s*,\s*queryId\s*:\s*["']([\w-]+)["']/g, op: 1, id: 2 },
  { re: /operationName\s*[:=]\s*["'](\w+)["'](?:.{0,4000}?)queryId\s*[:=]\s*["']([\w-]+)["']/gs, op: 1, id: 2 },
  { re: /queryId\s*[:=]\s*["']([\w-]+)["'](?:.{0,4000}?)operationName\s*[:=]\s*["'](\w+)["']/gs, op: 2, id: 1 },
];

/**
 * 从一段网页 JS 里提取 queryId（只填 found 里还没有的）。
 * @param {string} js
 * @param {Set<string>} targets
 * @param {Record<string, string>} found
 */
export function extractQueryIds(js, targets, found) {
  for (const p of OPERATION_PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of js.matchAll(p.re)) {
      const op = m[p.op];
      if (targets.has(op) && !found[op]) found[op] = m[p.id];
    }
  }
  return found;
}

/** 网页 / JS 包里引用的其它 JS 文件（绝对地址 + 相对 chunk）。 */
export function findScriptUrls(text, baseUrl) {
  const out = new Set();
  for (const m of text.matchAll(/https:\/\/abs\.twimg\.com\/[\w./-]+\.js/g)) out.add(m[0]);
  if (baseUrl) {
    for (const m of text.matchAll(/["'(]((?:\.{1,2}\/)?(?:[\w-]+\/)*[\w.-]+\.js)["')]/g)) {
      try {
        const u = new URL(m[1], baseUrl);
        if (u.hostname === 'abs.twimg.com') out.add(u.href);
      } catch {}
    }
  }
  return [...out];
}
