// plugins/rss-watch/index.ts 测试:纯函数(解析/字节截断/关键词)、装载校验、首拉低噪声、
// 增量去重、过滤命中/未命中、正文上限(UTF-8 字节边界)、推送失败不重复触发、脱敏零泄漏、
// 知识索引可选写入、网页订阅变更检测、onStop。零网络(注入 fetch)。
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup, parseFeed, truncateUtf8, matchKeywords } = await import("./index.ts");

const SECRET = "rss-watch-probe-secret"; // 出站脱敏探针(测试造假凭据)

// ---- 纯函数:truncateUtf8 字节边界 ----
ok(truncateUtf8("hello", 3) === "hel", "truncateUtf8: ASCII 按字节截断");
ok(truncateUtf8("hi", 10) === "hi", "truncateUtf8: 未超限原样返回");
ok(truncateUtf8("héllo", 2) === "h", "truncateUtf8: 切点撕开多字节字符 → 回退到字符边界");
ok(truncateUtf8("hé", 3) === "hé", "truncateUtf8: 恰在字符边界不误伤");
ok(truncateUtf8("ab你好", 5) === "ab你", "truncateUtf8: 三字节字符边界正确");
ok(truncateUtf8("x", 0) === "", "truncateUtf8: 上限 0 → 空串");

// ---- 纯函数:parseFeed RSS 2.0 / Atom / RSS 1.0 / 网页 ----
const rssDoc = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
<item><guid isPermaLink="false">g-1</guid><title>Ampersand &amp; Friends</title><link>https://e.com/a</link>
<description><![CDATA[<p>Body &amp; more</p>]]></description><pubDate>Mon, 16 Dec 2026 08:00:00 GMT</pubDate></item>
<item><title>Second</title><link>https://e.com/b</link><description>plain</description></item>
</channel></rss>`;
{
  const es = parseFeed(rssDoc, "ex");
  ok(es.length === 2, "parseFeed: RSS 2.0 解析出 2 条");
  ok(es[0].key === "g-1", "parseFeed: RSS 以 guid 为去重键");
  ok(es[0].title === "Ampersand & Friends", "parseFeed: 实体解码 + CDATA 去包装");
  ok(es[0].content === "Body & more", "parseFeed: CDATA 内 HTML 去标签再解实体");
  ok(es[1].key === "https://e.com/b", "parseFeed: 无 guid 退 link 为键");
}
{
  const atomDoc = `<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title>
<entry><id>tag:e,2026:1</id><title>Atom One</title><link rel="self" href="https://e.com/self"/><link rel="alternate" href="https://e.com/one"/><summary>hello</summary></entry></feed>`;
  const es = parseFeed(atomDoc, "ex");
  ok(es.length === 1 && es[0].key === "tag:e,2026:1", "parseFeed: Atom 以 id 为去重键");
  ok(es[0].link === "https://e.com/one", "parseFeed: Atom link 取 rel=alternate");
}
{
  const rdf = `<rdf:RDF><item rdf:about="https://e.com/r1"><title>R1</title><link>https://e.com/r1</link><description>d</description></item></rdf:RDF>`;
  const es = parseFeed(rdf, "ex");
  ok(es.length === 1 && es[0].key === "https://e.com/r1", "parseFeed: RSS 1.0 item 退 link 为键");
}
{
  const page = `<!DOCTYPE html><html><head><title>My Page</title></head><body><p>hello world</p></body></html>`;
  const es = parseFeed(page, "ex");
  ok(es.length === 1 && es[0].key.startsWith("page:"), "parseFeed: 网页订阅 → 内容哈希单条(变更键)");
  ok(es[0].title === "My Page" && es[0].content.includes("hello world"), "parseFeed: 网页标题/正文抽取");
  ok(parseFeed(page, "ex")[0].key === es[0].key, "parseFeed: 同页同键(不变不触发)");
}

// ---- 纯函数:matchKeywords ----
{
  const e = { key: "k", title: "Release v2.0 is out", link: "", content: "" };
  ok(matchKeywords(e, ["release"]) === true, "关键词命中(大小写不敏感)→ 入队");
  ok(matchKeywords(e, ["lunch"]) === false, "关键词未命中 → 不入队");
  ok(matchKeywords(e, []) === true, "无关键词 = 不过滤全放行");
  ok(matchKeywords({ ...e, title: "x", content: "包含 发布 说明" }, ["发布"]) === true, "关键词命中正文(CJK)");
}

// ---- setup fail-fast ----
{
  const { api } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let err = "";
  try {
    setup(api, {});
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("feeds 必填"), "缺 feeds → 明确抛错");
}
{
  const { api } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let err = "";
  try {
    setup(api, { feeds: [{ url: "ftp://bad.example.com/rss" }] });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("仅允许 http(s)"), "非 http(s) 订阅源 → 装载即拒");
}
{
  // 私有订阅(整串含令牌)省略 url 且 RSS_FEED_URL 未供给 → 装载即拒(带 cospi env set 指引)
  const { api } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let err = "";
  try {
    setup(api, { feeds: [{ name: "private-feed" }] });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("RSS_FEED_URL") && err.includes("cospi env set"), "缺 url 且 RSS_FEED_URL 未供给 → 装载即拒(可行动提示)");
}

const feedUrl = "https://news.example.com/rss.xml";
const mkFeed = (items) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${items
    .map(([g, t, d]) => `<item><guid>${g}</guid><title>${t}</title><link>https://news.example.com/${g}</link><description>${d}</description></item>`)
    .join("")}</channel></rss>`;

// ---- 首拉低噪声 + 增量去重 + 过滤命中/未命中 ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let body = mkFeed([["a1", "Release v2.0", "ship it"], ["a2", "Lunch menu", "pizza"]]);
  const { fetch: fakeFetch, calls: fetchCalls } = mockFetch(() => res(200, body));
  setup(api, { feeds: [{ url: feedUrl, name: "news", keywords: ["release"] }], interval_s: 60, fetch: fakeFetch });
  const tick = calls.every[0].job;

  ok(calls.every[0].seconds === 60, "api.every 按 interval_s 注册");

  await tick();
  ok(calls.trigger.length === 0, "首拉只记账不推送(低噪声,存量不算新闻)");

  await tick();
  ok(calls.trigger.length === 0, "同内容重拉零触发(增量去重)");

  body = mkFeed([["a1", "Release v2.0", "ship it"], ["a2", "Lunch menu", "pizza"], ["a3", "Release v3.0", "next"]]);
  await tick();
  ok(calls.trigger.length === 1, "新条目且命中关键词 → 恰好 1 次触发");
  const t = calls.trigger[0];
  ok(t.kind === "rss.item" && t.source === "news" && !!t.key, "触发带 kind/source/key");
  ok(!t.key.includes("news.example.com"), "触发 key 纯哈希(零明文 URL)");
  ok(t.text.includes("Release v3.0") && !t.text.includes("Lunch menu"), "命中条目入队,未命中不入队");

  await tick();
  ok(calls.trigger.length === 1, "重放同批 → 不重复触发(key 幂等)");

  body = mkFeed([
    ["a1", "Release v2.0", "ship it"],
    ["a2", "Lunch menu", "pizza"],
    ["a3", "Release v3.0", "next"],
    ["a4", "Lunch menu 2", "more pizza"],
  ]);
  await tick();
  ok(calls.trigger.length === 1, "新条目未命中关键词 → 不入队");
  await tick();
  ok(calls.trigger.length === 1, "未命中条目已记账,不重复评估");

  ok(fetchCalls.every((c) => c.url === feedUrl), "来源白名单=只拉配置的 feeds");
  ok(fetchCalls[0].signal instanceof AbortSignal, "拉取带 AbortSignal 超时");
}

// ---- 无关键词 = 全放行 + GUID 去重 ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let body = mkFeed([["b1", "One", "x"]]);
  const { fetch: fakeFetch } = mockFetch(() => res(200, body));
  setup(api, { feeds: [{ url: feedUrl, name: "n" }], fetch: fakeFetch });
  const tick = calls.every[0].job;
  await tick();
  body = mkFeed([["b1", "One", "x"], ["b2", "Two", "y"], ["b3", "Three", "z"]]);
  await tick();
  ok(calls.trigger.length === 2, "无关键词 → 全部新条目入队");
  await tick();
  ok(calls.trigger.length === 2, "GUID 去重:重拉零新触发");
  ok(calls.trigger.every((t) => t.kind === "rss.item"), "触发 kind 恒为 rss.item");
}

// ---- 正文上限:抓取体积按 UTF-8 字节截断 ----
{
  const item1 = `<item><guid>c1</guid><title>First item title</title><link>https://news.example.com/c1</link><description>aaa</description></item>`;
  const item2 = `<item><guid>c2</guid><title>Second 你好 title</title><link>https://news.example.com/c2</link><description>bbb</description></item>`;
  const head = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>`;
  const big = `${head}${item1}${item2}</channel></rss>`;
  const cut = Buffer.byteLength(head + item1, "utf8");

  ok(truncateUtf8(big, cut) === head + item1, "正文上限:超限截断在字节边界,完整条目保留");

  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  const { fetch: fakeFetch } = mockFetch(() => res(200, big));
  setup(api, { feeds: [{ url: feedUrl, name: "n" }], max_bytes: cut, fetch: fakeFetch });
  const tick = calls.every[0].job;
  await tick(); // 首拉:截断视图只有 c1 入账
  await tick(); // c2 在截断线外 → 永远看不见
  ok(calls.trigger.length === 0, "正文上限:超出 max_bytes 的部分不解析不触发");

  // 对照:上限放宽、同样先拉 item1 再放全量 → c2 正常入队(截断确为限因)
  const { api: api2, calls: calls2 } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let body2 = head + item1;
  const { fetch: fakeFetch2 } = mockFetch(() => res(200, body2));
  setup(api2, { feeds: [{ url: feedUrl, name: "n" }], max_bytes: Buffer.byteLength(big, "utf8"), fetch: fakeFetch2 });
  const tick2 = calls2.every[0].job;
  await tick2();
  body2 = big;
  await tick2();
  ok(calls2.trigger.length === 1, "对照:上限放宽 → 第二条正常入队(截断确为限因)");
}

// ---- 推送失败不重复触发(入队幂等与通知重试分离) ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let body = mkFeed([["d1", "Release news", "x"]]);
  const { fetch: fakeFetch } = mockFetch(() => res(200, body));
  let submitAttempts = 0;
  const realSubmit = api.submit;
  api.submit = (input) => {
    submitAttempts++;
    if (submitAttempts === 1) throw new Error("channel down");
    return realSubmit(input);
  };
  setup(api, {
    feeds: [{ url: feedUrl, name: "news", keywords: ["release"] }],
    notify: { channel: "feishu", target: "oc_1", alias: "bot" },
    fetch: fakeFetch,
  });
  const tick = calls.every[0].job;
  await tick(); // 首拉入账
  body = mkFeed([["d1", "Release news", "x"], ["d2", "Release hotfix", "y"]]);
  await tick(); // d2 命中 → 触发 1 次,推送失败入 pending
  ok(calls.trigger.length === 1, "推送失败后触发计数仍为 1");
  ok(submitAttempts === 1, "推送已尝试且失败");
  ok(calls.submit.length === 0, "失败的推送不记成功回执");

  await tick(); // 下轮:只重试通知
  ok(submitAttempts === 2, "下轮重试通知(重试分离)");
  ok(calls.trigger.length === 1, "重试通知绝不重复触发");
  ok(calls.submit.length === 1, "重试成功拿到回执");
  ok(calls.submit[0].channel === "feishu:oc_1" && calls.submit[0].alias === "bot", "频道约定 <adapter>:<target> + alias");

  await tick();
  ok(submitAttempts === 2 && calls.trigger.length === 1, "通知成功后清空 pending(不再重发)");
}

// ---- 脱敏:出站/落盘外发零明文凭据 ----
{
  const { api, calls } = makeApi({ secrets: [SECRET], env: { RSS_FEED_URL: `https://news.example.com/rss.xml?token=${SECRET}` } });
  let body = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
<item><guid>sec-0</guid><title>plain boot item</title><link>https://news.example.com/0</link><description>ok</description></item>
</channel></rss>`;
  const { fetch: fakeFetch } = mockFetch(() => res(200, body));
  setup(api, {
    feeds: [{ name: "news" }], // 私有订阅:URL 整串(含令牌)经 RSS_FEED_URL 供给,凭据不进 config
    knowledge: { repo: "feeds" },
    notify: { channel: "feishu", target: "oc_1" },
    fetch: fakeFetch,
  });
  const tick = calls.every[0].job;
  await tick(); // 首拉入账
  body = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
<item><guid>sec-0</guid><title>plain boot item</title><link>https://news.example.com/0</link><description>ok</description></item>
<item><guid>sec-1</guid><title>Token ${SECRET} leaked</title><link>https://news.example.com/a?token=${SECRET}</link>
<description>password is ${SECRET}</description></item></channel></rss>`;
  await tick(); // sec-1 新条目 → 触发 + 知识索引 + 通知

  ok(calls.trigger.length === 1, "脱敏样本:新条目恰好触发一次");
  const allOut = [
    calls.trigger[0]?.text ?? "",
    calls.trigger[0]?.key ?? "",
    calls.trigger[0]?.source ?? "",
    ...calls.submit.map((s) => s.text),
    ...calls.knowledge.upserts.map((u) => `${u.title}\n${u.body}\n${u.path}`),
    ...calls.logs,
  ].join("\n");
  ok(!allOut.includes(SECRET), "触发/通知/知识索引/日志零明文凭据");
  ok((calls.trigger[0]?.text ?? "").includes("[REDACTED]"), "出站文本经 api.redact 替换为 [REDACTED]");
  ok(!calls.trigger[0].key.includes("news.example.com"), "触发 key 不含明文 URL");
  ok(calls.submit.length === 1 && calls.submit[0].text.length > 0, "通知经回执链推送");

  const up = calls.knowledge.upserts[0];
  ok(!!up && up.repo === "feeds" && up.source === "rss-watch", "knowledge:repo/source 形状正确");
  ok(!up.path.includes("token") && !up.path.includes(SECRET), "knowledge:path 去 query(零凭据)");
  ok(calls.redacted.length >= 2, "触发/知识索引文本均过 api.redact");
}

// ---- 知识索引可选:未配置 knowledge → 零 upsert ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  const { fetch: fakeFetch } = mockFetch(() => res(200, mkFeed([["k1", "Anything", "x"]])));
  setup(api, { feeds: [{ url: feedUrl, name: "n" }], fetch: fakeFetch });
  const tick = calls.every[0].job;
  await tick();
  await tick();
  ok(calls.knowledge.upserts.length === 0, "未配置 knowledge → 不写知识索引");
  ok(calls.submit.length === 0, "未配置 notify → 不推送");
}

// ---- 网页订阅:内容变更才触发 ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  let page = "<html><head><title>Watched</title></head><body>version one</body></html>";
  const { fetch: fakeFetch } = mockFetch(() => res(200, page));
  setup(api, { feeds: [{ url: "https://page.example.com/status", name: "status-page" }], fetch: fakeFetch });
  const tick = calls.every[0].job;
  await tick();
  await tick();
  ok(calls.trigger.length === 0, "网页订阅:首拉入账,内容不变零触发");
  page = "<html><head><title>Watched</title></head><body>version two</body></html>";
  await tick();
  ok(calls.trigger.length === 1 && calls.trigger[0].source === "status-page", "网页订阅:内容变更 → 触发一次");
  await tick();
  ok(calls.trigger.length === 1, "网页订阅:同内容不重复触发");
}

// ---- onStop:停机后任务不再跑 ----
{
  const { api, calls } = makeApi({ env: { RSS_FEED_URL: undefined } });
  const { fetch: fakeFetch, calls: fetchCalls } = mockFetch(() => res(200, mkFeed([["z1", "T", "d"]])));
  setup(api, { feeds: [{ url: feedUrl, name: "n" }], fetch: fakeFetch });
  for (const fn of calls.stops) fn();
  await calls.every[0].job();
  ok(fetchCalls.length === 0, "onStop 后 tick 直接返回(零拉取)");
}

finish();
